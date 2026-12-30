import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type {
  BridgeSqlRunner,
  BridgeTransactionAdapter,
} from '../src/db/bridge-pool';
import { authorizeBridgeOperation, type BridgeAuthPrincipal } from '../src/lib/bridge/auth';
import { buildSignInUrlWithRedirect } from '../src/lib/bridge/auth-redirect';
import {
  isBridgeSyntheticPreviewsEnabled,
  isWithinLocalBusinessWindow,
} from '../src/lib/bridge/campaign-config';
import { resolveMerchantRecentScope } from '../src/lib/bridge/client-safety';
import {
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
} from '../src/lib/bridge/transactions';
import { loadMerchantDashboardAnalytics } from '../src/lib/bridge/analytics-ledger';
import {
  createCampaignReportDraft,
  createGuidedCampaign,
  createMerchantWithLocation,
  logOperatorDeliveryTime,
  updateCampaignNotesAndPulseContext,
  updateDraftReportCommentary,
} from '../src/lib/bridge/operator-service';
import { createSignedGuestSessionToken } from '../src/lib/bridge/codes';

const MIGRATION_0004 = fs.readFileSync(
  path.join(process.cwd(), 'drizzle/0004_bridge_production_foundation.sql'),
  'utf8'
);
const MIGRATION_0005 = fs.readFileSync(
  path.join(process.cwd(), 'drizzle/0005_bridge_phase3c_issuance_redemption.sql'),
  'utf8'
);
const MIGRATION_0006 = fs.readFileSync(
  path.join(process.cwd(), 'drizzle/0006_bridge_phase3d_operations_bi.sql'),
  'utf8'
);

async function createPgliteAdapter(): Promise<{
  db: PGlite;
  adapter: BridgeTransactionAdapter;
}> {
  const db = new PGlite();
  await db.exec(MIGRATION_0004);
  await db.exec(MIGRATION_0005);
  await db.exec(MIGRATION_0006);

  const adapter: BridgeTransactionAdapter = {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      return db.transaction(async (pgTx) => {
        const runner: BridgeSqlRunner = {
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await pgTx.query<R>(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        };
        return fn(runner);
      });
    },
  };
  return { db, adapter };
}

test('Pass 2 Fix #2: authorizeBridgeOperation supports multi-location and multi-role staff without denying valid secondary memberships', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const locA = '22222222-2222-4222-8222-222222222222';
  const locB = '33333333-3333-4333-8333-333333333333';
  const locC = '44444444-4444-4444-8444-444444444444';

  const principal: BridgeAuthPrincipal = {
    clerkUserId: 'clerk_multi_1',
    email: 'staff@example.com',
    displayName: 'Multi-Location Manager',
    isBaratrustAdmin: false,
    memberships: [
      {
        id: 'mem-1',
        userId: 'user-multi-1',
        merchantId,
        locationId: locA,
        role: 'merchant_employee',
        isActive: true,
        revokedAt: null,
      },
      {
        id: 'mem-2',
        userId: 'user-multi-1',
        merchantId,
        locationId: locB,
        role: 'merchant_manager',
        isActive: true,
        revokedAt: null,
      },
    ],
  };

  // Secondary location must succeed for cashier verification
  const locBRedeem = authorizeBridgeOperation({
    principal,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId: merchantId,
    targetLocationId: locB,
  });
  assert.equal(locBRedeem.allowed, true);
  if (locBRedeem.allowed) {
    assert.equal(locBRedeem.effectiveRole, 'merchant_manager');
    assert.equal(locBRedeem.scopedLocationId, locB);
  }

  // Elevated permission on second membership must succeed even though employee membership is listed first
  const reportsAuth = authorizeBridgeOperation({
    principal,
    permission: 'report:view_financials',
    targetMerchantId: merchantId,
  });
  assert.equal(reportsAuth.allowed, true);
  if (reportsAuth.allowed) {
    assert.equal(reportsAuth.effectiveRole, 'merchant_manager');
  }

  // Unassigned third location must still be denied 403
  const locCDenied = authorizeBridgeOperation({
    principal,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId: merchantId,
    targetLocationId: locC,
  });
  assert.equal(locCDenied.allowed, false);
  if (!locCDenied.allowed) {
    assert.equal(locCDenied.httpStatus, 403);
    assert.equal(locCDenied.reason, 'cross_location_denied');
  }

  // Multi-merchant owner: owns Merchant A (locA) and Merchant B (locB), must access both but NOT Merchant C
  const merchantB = '55555555-5555-4555-8555-555555555555';
  const merchantC = '66666666-6666-4666-8666-666666666666';
  const multiMerchantPrincipal: BridgeAuthPrincipal = {
    clerkUserId: 'clerk_multi_merchant_1',
    email: 'owner@example.com',
    displayName: 'Multi-Merchant Owner',
    isBaratrustAdmin: false,
    memberships: [
      {
        id: 'mem-a',
        userId: 'user-owner-1',
        merchantId,
        locationId: locA,
        role: 'merchant_owner',
        isActive: true,
        revokedAt: null,
      },
      {
        id: 'mem-b',
        userId: 'user-owner-1',
        merchantId: merchantB,
        locationId: locB,
        role: 'merchant_owner',
        isActive: true,
        revokedAt: null,
      },
    ],
  };

  // Accessing Merchant B without leaking Merchant A's locA succeeds and scopes to locB
  const merchBAuth = authorizeBridgeOperation({
    principal: multiMerchantPrincipal,
    permission: 'report:view_financials',
    targetMerchantId: merchantB,
  });
  assert.equal(merchBAuth.allowed, true);
  if (merchBAuth.allowed) {
    assert.equal(merchBAuth.scopedMerchantId, merchantB);
    assert.equal(merchBAuth.scopedLocationId, locB);
  }

  // Cross-merchant access to unassigned Merchant C still strictly denied 403
  const merchCDenied = authorizeBridgeOperation({
    principal: multiMerchantPrincipal,
    permission: 'report:view_financials',
    targetMerchantId: merchantC,
  });
  assert.equal(merchCDenied.allowed, false);
  if (!merchCDenied.allowed) {
    assert.equal(merchCDenied.httpStatus, 403);
    assert.equal(merchCDenied.reason, 'cross_merchant_denied');
  }
});

test('Pass 2 Fixes #3, #4, #5 & #20: Redirect backslash guard, 11:59 PM all-day window, BRIDGE_RUNTIME_ENV prod guard, and strict UUID check', () => {
  // Backslash open redirect rejected
  assert.equal(
    buildSignInUrlWithRedirect('/\\evil.example'),
    '/sign-in?redirect_url=%2Fmerchant%2Fredeem'
  );

  // 11:59 PM (minuteOfDay 1439) inside all-day window (0..1439) is allowed
  const lateNightUtc = new Date('2026-07-08T03:59:30.000Z'); // 11:59:30 PM EDT on Tue Jul 7
  assert.equal(
    isWithinLocalBusinessWindow({
      now: lateNightUtc,
      businessTimezone: 'America/Kentucky/Louisville',
      eligibleWeekdays: [2],
      windowStartMinute: 0,
      windowEndMinute: 1439,
    }).eligible,
    true
  );

  // Standard 9:00 PM cutoff (1260) still rejects 9:00 PM exactly
  const ninePmUtc = new Date('2026-07-08T01:00:00.000Z'); // 9:00:00 PM EDT on Tue Jul 7
  assert.equal(
    isWithinLocalBusinessWindow({
      now: ninePmUtc,
      businessTimezone: 'America/Kentucky/Louisville',
      eligibleWeekdays: [2],
      windowStartMinute: 1020,
      windowEndMinute: 1260,
    }).eligible,
    false
  );

  // BRIDGE_RUNTIME_ENV=production disables synthetic previews even if VERCEL_ENV is unset
  assert.equal(
    isBridgeSyntheticPreviewsEnabled({
      BRIDGE_RUNTIME_ENV: 'production',
      BRIDGE_ENABLE_SYNTHETIC_PREVIEWS: 'true',
    } as unknown as NodeJS.ProcessEnv),
    false
  );

  // Strict UUID validation rejects 36 hyphens
  const badRecent = resolveMerchantRecentScope({
    isBaratrustAdmin: true,
    activeMerchantId: null,
    requestedMerchantIdRaw: '------------------------------------',
  });
  assert.equal(badRecent.ok, false);
});

test('Pass 2 Fixes #6, #7, #8, #9 & #14 (DB behavioral): Inactive merchant/location block, operator service cross-tenant/commentary guards, and date-filtered inventory cap', async () => {
  const { db, adapter } = await createPgliteAdapter();
  try {
    const adminRes = await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('clerk_admin_p2', 'admin-p2@baratrust.com', 'Todd Admin', true)
       RETURNING id`
    );
    const adminId = adminRes.rows[0].id;

    const m1 = await createMerchantWithLocation(adapter, adminId, {
      slug: 'merchant-alpha-p2',
      businessName: 'Alpha Goods',
      industryLabel: 'Retail',
      tagline: 'Local',
      logoUrl: '',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: '',
      initialLocation: {
        name: 'Alpha Main',
        addressLine: '100 Main St',
        city: 'Louisville',
        state: 'KY',
        postalCode: '40202',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });

    const m2 = await createMerchantWithLocation(adapter, adminId, {
      slug: 'merchant-beta-p2',
      businessName: 'Beta Cafe',
      industryLabel: 'Cafe',
      tagline: 'Local',
      logoUrl: '',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: '',
      initialLocation: {
        name: 'Beta Main',
        addressLine: '200 Main St',
        city: 'Louisville',
        state: 'KY',
        postalCode: '40202',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });

    // Cross-tenant locationId rejected by createGuidedCampaign
    await assert.rejects(
      () =>
        createGuidedCampaign(adapter, adminId, {
          merchantId: m1.merchantId,
          locationId: m2.locationId,
          slug: 'bad-cross-tenant',
          name: 'Cross Tenant Test',
          description: '',
          businessObjective: 'increase_slow_period_traffic',
          experienceTemplate: 'guaranteed-offer',
          allowRandomizedLive: false,
          loyaltyMode: 'none',
          businessTimezone: 'America/Kentucky/Louisville',
          startsAtIso: '2026-06-01T04:00:00.000Z',
          endsAtIso: '2026-07-01T03:59:59.000Z',
          eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6],
          windowStartMinute: 0,
          windowEndMinute: 1439,
          headline: '$10 Off',
          subheadline: 'Test',
          ctaLabel: 'Claim',
          termsSummary: 'Terms',
          rewardExpiryDays: 7,
          participationPolicy: 'rolling_24h',
          cooldownSeconds: 86400,
          allowMultipleOutstanding: false,
          campaignIssuanceCap: 1,
          maxPromotionalExposureCents: 1000,
          budgetWarningThresholdBps: 8000,
          existingRewardPolicyOnStop: 'honor_issued_valid',
          serviceFeeCents: 49900,
          additionalMerchantExpensesCents: 0,
          defaultIncrementalityBps: 6000,
          defaultMarginBps: 6500,
          internalNotes: '',
          pulseContext: {},
          rewards: [
            {
              codePrefix: 'AL',
              title: '$10 Off $50+',
              subtitle: 'Test',
              badgeLabel: 'Offer',
              isPriceDiscount: true,
              retailValueCents: 1000,
              discountCents: 1000,
              physicalCogsCents: 0,
              minSpendCents: 5000,
              distributionWeight: 100,
              maxInventory: 1,
              terms: ['Min $50'],
            },
          ],
          activateImmediately: true,
        }),
      /Selected location does not belong to this merchant/
    );

    // Randomized mystery-lantern with activateImmediately=true & allowRandomizedLive=false rejected
    await assert.rejects(
      () =>
        createGuidedCampaign(adapter, adminId, {
          merchantId: m1.merchantId,
          locationId: m1.locationId,
          slug: 'bad-randomized-live',
          name: 'Randomized Live Blocked',
          description: '',
          businessObjective: 'increase_slow_period_traffic',
          experienceTemplate: 'mystery-lantern',
          allowRandomizedLive: false,
          loyaltyMode: 'none',
          businessTimezone: 'America/Kentucky/Louisville',
          startsAtIso: '2026-06-01T04:00:00.000Z',
          endsAtIso: '2026-07-01T03:59:59.000Z',
          eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6],
          windowStartMinute: 0,
          windowEndMinute: 1439,
          headline: 'Mystery',
          subheadline: 'Test',
          ctaLabel: 'Claim',
          termsSummary: 'Terms',
          rewardExpiryDays: 7,
          participationPolicy: 'rolling_24h',
          cooldownSeconds: 86400,
          allowMultipleOutstanding: false,
          campaignIssuanceCap: 1,
          maxPromotionalExposureCents: 1000,
          budgetWarningThresholdBps: 8000,
          existingRewardPolicyOnStop: 'honor_issued_valid',
          serviceFeeCents: 49900,
          additionalMerchantExpensesCents: 0,
          defaultIncrementalityBps: 6000,
          defaultMarginBps: 6500,
          internalNotes: '',
          pulseContext: {},
          rewards: [
            {
              codePrefix: 'AL',
              title: '$10 Off $50+',
              subtitle: 'Test',
              badgeLabel: 'Offer',
              isPriceDiscount: true,
              retailValueCents: 1000,
              discountCents: 1000,
              physicalCogsCents: 0,
              minSpendCents: 5000,
              distributionWeight: 100,
              maxInventory: 1,
              terms: ['Min $50'],
            },
          ],
          activateImmediately: true,
        }),
      /allowRandomizedLive/
    );

    // Valid campaign with cap=1
    const camp = await createGuidedCampaign(adapter, adminId, {
      merchantId: m1.merchantId,
      locationId: m1.locationId,
      slug: 'alpha-live-offer',
      name: 'Alpha Live Offer',
      description: '',
      businessObjective: 'increase_slow_period_traffic',
      experienceTemplate: 'guaranteed-offer',
      allowRandomizedLive: false,
      loyaltyMode: 'none',
      businessTimezone: 'America/Kentucky/Louisville',
      startsAtIso: '2026-06-01T04:00:00.000Z',
      endsAtIso: '2026-07-01T03:59:59.000Z',
      eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6],
      windowStartMinute: 0,
      windowEndMinute: 1439,
      headline: '$10 Off $50+',
      subheadline: 'Test',
      ctaLabel: 'Claim',
      termsSummary: 'Terms',
      rewardExpiryDays: 7,
      participationPolicy: 'rolling_24h',
      cooldownSeconds: 86400,
      allowMultipleOutstanding: false,
      campaignIssuanceCap: 1,
      maxPromotionalExposureCents: 1000,
      budgetWarningThresholdBps: 8000,
      existingRewardPolicyOnStop: 'honor_issued_valid',
      serviceFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      defaultIncrementalityBps: 6000,
      defaultMarginBps: 6500,
      internalNotes: '',
      pulseContext: {},
      rewards: [
        {
          codePrefix: 'AL',
          title: '$10 Off $50+',
          subtitle: 'Test',
          badgeLabel: 'Offer',
          isPriceDiscount: true,
          retailValueCents: 1000,
          discountCents: 1000,
          physicalCogsCents: 0,
          minSpendCents: 5000,
          distributionWeight: 100,
          maxInventory: 1,
          terms: ['Min $50'],
        },
      ],
      activateImmediately: true,
    });

    // Issue the 1 permitted reward on Jun 10
    const issueNow = new Date('2026-06-10T16:00:00.000Z');
    const guest = createSignedGuestSessionToken({ now: issueNow });
    const issued = await issueServerReward(adapter, {
      merchantSlug: m1.slug,
      campaignSlug: camp.slug,
      sessionTokenHash: guest.sessionTokenHash,
      now: issueNow,
    });
    assert.equal(issued.ok, true);
    if (!issued.ok) return;

    // Date-filtered dashboard for Jun 15..Jun 20 (0 issued in window) still sees cap exhausted!
    const filteredDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m1.merchantId,
      campaignId: camp.campaignId,
      dateFromIso: '2026-06-15T00:00:00.000Z',
      dateToIso: '2026-06-20T23:59:59.000Z',
      now: new Date('2026-06-21T16:00:00.000Z'),
    });
    assert.ok(filteredDash);
    assert.equal(filteredDash.inventory.remainingIssuanceCapacity, 0);
    assert.equal(filteredDash.inventory.inventoryExhausted, true);

    // Non-fictional draft commentary strips spoofed approval fields & reviewerDisplayName
    const draft = await createCampaignReportDraft(adapter, adminId, {
      merchantId: m1.merchantId,
      campaignId: camp.campaignId,
      isFictionalTestData: false,
      operatorCommentary: {
        executiveSummaryNote: 'Draft note',
        reviewerDisplayName: 'Spoofed Name',
      },
      now: issueNow,
    });
    assert.equal(draft.operatorCommentary.reviewerDisplayName, undefined);

    const edited = await updateDraftReportCommentary(adapter, adminId, {
      reportId: draft.id,
      operatorCommentary: {
        executiveSummaryNote: 'Updated note',
        humanReviewConfirmed: true,
        approvalKind: 'human_verified',
        authenticatedReviewerName: 'Spoofed Admin',
        reviewerDisplayName: 'Spoofed Reviewer',
      },
    });
    assert.equal(edited.operatorCommentary.executiveSummaryNote, 'Updated note');
    assert.equal(edited.operatorCommentary.humanReviewConfirmed, undefined);
    assert.equal(edited.operatorCommentary.approvalKind, undefined);
    assert.equal(edited.operatorCommentary.authenticatedReviewerName, undefined);
    assert.equal(edited.operatorCommentary.reviewerDisplayName, undefined);

    // updateCampaignNotesAndPulseContext rejects negative expenses; logOperatorDeliveryTime validates category & tenant
    await assert.rejects(
      () =>
        updateCampaignNotesAndPulseContext(adapter, adminId, {
          campaignId: camp.campaignId,
          additionalMerchantExpensesCents: -100,
        }),
      /non-negative integer/
    );
    await assert.rejects(
      () =>
        logOperatorDeliveryTime(adapter, adminId, {
          merchantId: m2.merchantId,
          campaignId: camp.campaignId,
          activityCategory: 'configuration',
          minutesSpent: 15,
        }),
      /Campaign not found for this merchant/
    );
    await assert.rejects(
      () =>
        logOperatorDeliveryTime(adapter, adminId, {
          merchantId: m1.merchantId,
          campaignId: camp.campaignId,
          activityCategory: 'bogus_category' as 'configuration',
          minutesSpent: 15,
        }),
      /Invalid delivery activity category/
    );

    // Deactivating merchant blocks lookup & redemption fail-closed even for operators
    await db.query(`UPDATE bridge_merchants SET status = 'suspended' WHERE id = $1`, [
      m1.merchantId,
    ]);
    const lookupSuspended = await lookupRewardForMerchant(adapter, {
      merchantId: m1.merchantId,
      locationId: null,
      parsedInput: { kind: 'manual_code', manualCode: issued.reward.manualCode },
      now: new Date('2026-06-11T16:00:00.000Z'),
    });
    assert.equal(lookupSuspended.canRedeem, false);
    assert.equal(lookupSuspended.statusCode, 'campaign_inactive');

    const redeemSuspended = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m1.merchantId,
      locationId: m1.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: issued.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'redeem-suspended-merchant-check-1',
      subtotalCents: 6000,
      now: new Date('2026-06-11T16:00:00.000Z'),
    });
    assert.equal(redeemSuspended.ok, false);
    if (!redeemSuspended.ok) {
      assert.equal(redeemSuspended.reason, 'campaign_inactive');
    }

    // Re-activate merchant, deactivate location -> blocks lookup, redemption, AND new campaign creation fail-closed
    await db.query(`UPDATE bridge_merchants SET status = 'active' WHERE id = $1`, [m1.merchantId]);
    await db.query(`UPDATE bridge_locations SET is_active = false WHERE id = $1`, [m1.locationId]);
    const lookupInactiveLoc = await lookupRewardForMerchant(adapter, {
      merchantId: m1.merchantId,
      locationId: null,
      parsedInput: { kind: 'manual_code', manualCode: issued.reward.manualCode },
      now: new Date('2026-06-11T16:00:00.000Z'),
    });
    assert.equal(lookupInactiveLoc.canRedeem, false);
    assert.equal(lookupInactiveLoc.statusCode, 'campaign_inactive');

    const redeemInactiveLoc = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m1.merchantId,
      locationId: m1.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: issued.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'redeem-inactive-location-check-1',
      subtotalCents: 6000,
      now: new Date('2026-06-11T16:00:00.000Z'),
    });
    assert.equal(redeemInactiveLoc.ok, false);
    if (!redeemInactiveLoc.ok) {
      assert.equal(redeemInactiveLoc.reason, 'campaign_inactive');
    }

    await assert.rejects(
      () =>
        createGuidedCampaign(adapter, adminId, {
          merchantId: m1.merchantId,
          locationId: m1.locationId,
          slug: 'inactive-location-camp',
          name: 'Inactive Location Blocked',
          description: '',
          businessObjective: 'increase_slow_period_traffic',
          experienceTemplate: 'guaranteed-offer',
          allowRandomizedLive: false,
          loyaltyMode: 'none',
          businessTimezone: 'America/Kentucky/Louisville',
          startsAtIso: '2026-06-01T04:00:00.000Z',
          endsAtIso: '2026-07-01T03:59:59.000Z',
          eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6],
          windowStartMinute: 0,
          windowEndMinute: 1439,
          headline: '$10 Off',
          subheadline: 'Test',
          ctaLabel: 'Claim',
          termsSummary: 'Terms',
          rewardExpiryDays: 7,
          participationPolicy: 'rolling_24h',
          cooldownSeconds: 86400,
          allowMultipleOutstanding: false,
          campaignIssuanceCap: 1,
          maxPromotionalExposureCents: 1000,
          budgetWarningThresholdBps: 8000,
          existingRewardPolicyOnStop: 'honor_issued_valid',
          serviceFeeCents: 49900,
          additionalMerchantExpensesCents: 0,
          defaultIncrementalityBps: 6000,
          defaultMarginBps: 6500,
          internalNotes: '',
          pulseContext: {},
          rewards: [
            {
              codePrefix: 'AL',
              title: '$10 Off $50+',
              subtitle: 'Test',
              badgeLabel: 'Offer',
              isPriceDiscount: true,
              retailValueCents: 1000,
              discountCents: 1000,
              physicalCogsCents: 0,
              minSpendCents: 5000,
              distributionWeight: 100,
              maxInventory: 1,
              terms: ['Min $50'],
            },
          ],
          activateImmediately: false,
        }),
      /inactive merchant location/
    );

    // Re-activating location restores legitimate redemption AND duplicate attempt is strictly blocked
    await db.query(`UPDATE bridge_locations SET is_active = true WHERE id = $1`, [m1.locationId]);
    const redeemOk = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m1.merchantId,
      locationId: m1.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: issued.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'redeem-restored-active-1',
      subtotalCents: 6000,
      now: new Date('2026-06-11T16:00:00.000Z'),
    });
    assert.equal(redeemOk.ok, true);
    const redeemDup = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m1.merchantId,
      locationId: m1.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: issued.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'redeem-restored-active-dup-2',
      subtotalCents: 6000,
      now: new Date('2026-06-11T16:01:00.000Z'),
    });
    assert.equal(redeemDup.ok, false);
    if (!redeemDup.ok) {
      assert.equal(redeemDup.reason, 'already_redeemed');
    }
  } finally {
    await db.close();
  }
});

test('Pass 2 Fix #1 & API guards (contract checks): Staging TEST_ENV bypass blocked and date/location scoping enforced', () => {
  const root = process.cwd();
  const mwSrc = fs.readFileSync(path.join(root, 'src/middleware.ts'), 'utf8');
  assert.ok(mwSrc.includes('!isProdRuntime &&') && mwSrc.includes('!isStagingOrPreview &&'));

  const dashRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/merchant/dashboard/route.ts'),
    'utf8'
  );
  assert.ok(dashRouteSrc.includes('Invalid dateFrom timestamp format.'));
  assert.ok(dashRouteSrc.includes('Invalid dateTo timestamp format.'));
  assert.ok(dashRouteSrc.includes('requestedMerchantId === session.activeMerchantId'));

  const opReportRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/operator/reports/route.ts'),
    'utf8'
  );
  assert.ok(opReportRouteSrc.includes('Invalid reportingPeriodStartIso timestamp format.'));
  assert.ok(opReportRouteSrc.includes('Invalid reportingPeriodEndIso timestamp format.'));

  const pdfRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/reports/[reportId]/pdf/route.ts'),
    'utf8'
  );
  assert.ok(pdfRouteSrc.includes('m.isActive && m.merchantId === report.merchantId'));
  assert.ok(pdfRouteSrc.includes('targetLocationId: report.campaignLocationId ?? undefined'));

  const pulseRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/merchant/pulse-export/route.ts'),
    'utf8'
  );
  assert.ok(pulseRouteSrc.includes('BRIDGE_MERCHANT_PULSE_EXPORT_ERROR'));

  const staffRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/merchant/staff/route.ts'),
    'utf8'
  );
  assert.ok(staffRouteSrc.includes('BRIDGE_MERCHANT_STAFF_GET_ERROR'));

  const redeemPageSrc = fs.readFileSync(
    path.join(root, 'src/app/merchant/redeem/page.tsx'),
    'utf8'
  );
  assert.ok(redeemPageSrc.includes('try {\n      currentSimulatedClockIso = decodeURIComponent(') || redeemPageSrc.includes('try {\r\n      currentSimulatedClockIso = decodeURIComponent('));

  const soundSrc = fs.readFileSync(path.join(root, 'src/lib/bridge/sound-engine.ts'), 'utf8');
  assert.ok(soundSrc.includes('sharedAudioContext.resume().catch(() => {})'));

  const redeemClientSrc = fs.readFileSync(
    path.join(root, 'src/components/bridge/MerchantRedeemClient.tsx'),
    'utf8'
  );
  assert.ok(redeemClientSrc.includes('Math.min(50, Math.max(1, parsed))'));
  assert.ok(redeemClientSrc.includes('if (lookingUp) return;'));

  const opClientSrc = fs.readFileSync(
    path.join(root, 'src/components/bridge/OperatorConsoleClient.tsx'),
    'utf8'
  );
  assert.ok(opClientSrc.includes('Please enter valid non-negative numeric values'));
  assert.ok(opClientSrc.includes('Connection error while creating campaign.'));
});
