import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import { authorizeBridgeOperation, type BridgeAuthPrincipal } from '../src/lib/bridge/auth';
import {
  checkCampaignLocationScope,
  loadMerchantDashboardAnalytics,
} from '../src/lib/bridge/analytics-ledger';
import {
  approveCampaignReport,
  createCampaignReportDraft,
  createGuidedCampaign,
  createMerchantLocation,
  createMerchantWithLocation,
  listCampaignReportsForMerchant,
  loadStoredCampaignReport,
  manageMerchantStaffAccess,
  transitionCampaignLifecycle,
} from '../src/lib/bridge/operator-service';
import {
  BridgeAuthorizationError,
  issueServerReward,
  listRecentMerchantRedemptions,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
} from '../src/lib/bridge/transactions';
import { createSignedGuestSessionToken } from '../src/lib/bridge/codes';

async function setupPglite(): Promise<{ db: PGlite; adapter: BridgeTransactionAdapter }> {
  const db = new PGlite();
  const root = process.cwd();
  for (const mig of [
    'drizzle/0004_bridge_production_foundation.sql',
    'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
    'drizzle/0006_bridge_phase3d_operations_bi.sql',
  ]) {
    await db.exec(fs.readFileSync(path.join(root, mig), 'utf8'));
  }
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

test('Phase 3F.9.6 Location-Restricted Merchant Owner (DB behavioral): Location A owner has full authorized access to Location A and is strictly denied Location B and privilege-escalation operations across every permission-matrix domain', async () => {
  const { db, adapter } = await setupPglite();
  try {
    const adminId = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_op_3f96', 'op3f96@baratrust.com', 'Todd Operator', true)
         RETURNING id`
      )
    ).rows[0].id;

    // Two-location synthetic merchant (Location A = Northside, Location B = Southside)
    const m = await createMerchantWithLocation(adapter, adminId, {
      slug: 'restricted-owner-bistro-3f96',
      businessName: 'Restricted Owner Bistro',
      industryLabel: 'Hospitality',
      tagline: 'Two-Location Verification Merchant',
      logoUrl: '',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: '',
      initialLocation: {
        name: 'Northside (Loc A)',
        addressLine: '101 North Ave',
        city: 'Louisville',
        state: 'KY',
        postalCode: '40202',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });
    const locA = m.locationId;
    const locB = (
      await createMerchantLocation(adapter, adminId, {
        merchantId: m.merchantId,
        name: 'Southside (Loc B)',
        addressLine: '202 South Ave',
        city: 'Louisville',
        state: 'KY',
        postalCode: '40208',
        businessTimezone: 'America/Kentucky/Louisville',
      })
    ).id;

    // Second unrelated merchant to confirm cross-merchant denial remains 404/403
    const otherM = await createMerchantWithLocation(adapter, adminId, {
      slug: 'other-merchant-3f96',
      businessName: 'Other Merchant Cafe',
      industryLabel: 'Cafe',
      tagline: 'Separate Merchant',
      logoUrl: '',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: '',
      initialLocation: {
        name: 'Other Main',
        addressLine: '303 Other St',
        city: 'Louisville',
        state: 'KY',
        postalCode: '40204',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });

    const makeCamp = async (
      merchantId: string,
      locId: string,
      slug: string,
      name: string,
      prefix: string
    ) =>
      createGuidedCampaign(adapter, adminId, {
        merchantId,
        locationId: locId,
        slug,
        name,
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
        headline: `${name} Offer`,
        subheadline: 'Test Offer',
        ctaLabel: 'Claim',
        termsSummary: 'Min $55',
        rewardExpiryDays: 7,
        participationPolicy: 'rolling_24h',
        cooldownSeconds: 86400,
        allowMultipleOutstanding: false,
        campaignIssuanceCap: 20,
        maxPromotionalExposureCents: 20000,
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
            codePrefix: prefix,
            title: `${name} $10 Off`,
            subtitle: 'Test',
            badgeLabel: 'Offer',
            isPriceDiscount: true,
            retailValueCents: 1000,
            discountCents: 1000,
            physicalCogsCents: 0,
            minSpendCents: 5500,
            distributionWeight: 100,
            maxInventory: 20,
            terms: ['Min $55'],
          },
        ],
        activateImmediately: true,
      });

    const campA = await makeCamp(m.merchantId, locA, 'northside-3f96', 'Northside Offer', 'NA');
    const campB = await makeCamp(m.merchantId, locB, 'southside-3f96', 'Southside Offer', 'SB');
    const campOther = await makeCamp(
      otherM.merchantId,
      otherM.locationId,
      'other-offer-3f96',
      'Other Merchant Offer',
      'OM'
    );

    const now = new Date('2026-06-15T18:00:00.000Z');
    const issA1 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    const issA2 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    const issA3 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    const issB1 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campB.slug,
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    const issB2 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campB.slug,
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    assert.ok(issA1.ok && issA2.ok && issA3.ok && issB1.ok && issB2.ok);
    if (!issA1.ok || !issA2.ok || !issA3.ok || !issB1.ok || !issB2.ok) return;

    const txA1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: issA1.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: '3f96-tx-a1',
      subtotalCents: 6500,
      now,
    });
    const txA2 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: issA2.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: '3f96-tx-a2',
      subtotalCents: 6500,
      now,
    });
    const txB1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locB,
      campaignId: campB.campaignId,
      issuedRewardId: issB1.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: '3f96-tx-b1',
      subtotalCents: 8500,
      now,
    });
    assert.ok(txA1.ok && txA2.ok && txB1.ok);
    if (!txA1.ok || !txA2.ok || !txB1.ok) return;

    // Approved reports for Camp A (Loc A), Camp B (Loc B), and Other Merchant
    const draftA = await createCampaignReportDraft(adapter, adminId, {
      merchantId: m.merchantId,
      campaignId: campA.campaignId,
      isFictionalTestData: true,
      now,
    });
    const repA = await approveCampaignReport(adapter, adminId, draftA.id, {
      confirmHumanReview: true,
      confirmedReportId: draftA.id,
      approvedAt: now,
    });
    const draftB = await createCampaignReportDraft(adapter, adminId, {
      merchantId: m.merchantId,
      campaignId: campB.campaignId,
      isFictionalTestData: true,
      now,
    });
    const repB = await approveCampaignReport(adapter, adminId, draftB.id, {
      confirmHumanReview: true,
      confirmedReportId: draftB.id,
      approvedAt: now,
    });
    const draftOther = await createCampaignReportDraft(adapter, adminId, {
      merchantId: otherM.merchantId,
      campaignId: campOther.campaignId,
      isFictionalTestData: true,
      now,
    });
    const repOther = await approveCampaignReport(adapter, adminId, draftOther.id, {
      confirmHumanReview: true,
      confirmedReportId: draftOther.id,
      approvedAt: now,
    });

    // Staff records: merchant-wide owner, Location A-restricted merchant_owner, Loc A cashier, Loc B cashier
    const ownerWideMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'owner-wide@bistro3f96.example',
      displayName: 'Merchant-Wide Owner',
      role: 'merchant_owner',
      locationId: null,
    });
    const ownerLocAMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'owner-loc-a@bistro3f96.example',
      displayName: 'Northside Restricted Owner',
      role: 'merchant_owner',
      locationId: locA,
    });
    const staffLocAMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'cashier-a@bistro3f96.example',
      displayName: 'Northside Cashier',
      role: 'merchant_employee',
      locationId: locA,
    });
    const staffLocBMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'cashier-b@bistro3f96.example',
      displayName: 'Southside Cashier',
      role: 'merchant_employee',
      locationId: locB,
    });

    const ownerLocAPrincipal: BridgeAuthPrincipal = {
      clerkUserId: 'clerk_owner_loc_a_3f96',
      email: 'owner-loc-a@bistro3f96.example',
      displayName: 'Northside Restricted Owner',
      isBaratrustAdmin: false,
      memberships: [
        {
          id: ownerLocAMem.membershipId,
          merchantId: m.merchantId,
          locationId: locA,
          userId: ownerLocAMem.userId!,
          role: 'merchant_owner',
          isActive: true,
          revokedAt: null,
        },
      ],
    };

    // 1. Authorization engine: omitted locationId stays strictly scoped to locA across ALL owner permissions
    for (const permission of [
      'campaign:pause_own',
      'campaign:view_own',
      'staff:manage_own',
      'report:view_financials',
      'redemption:verify_and_redeem',
      'transaction:record',
      'transaction:reverse',
    ] as const) {
      const omitted = authorizeBridgeOperation({
        principal: ownerLocAPrincipal,
        permission,
        targetMerchantId: m.merchantId,
      });
      assert.equal(omitted.allowed, true, `${permission} omitted location should be allowed`);
      if (omitted.allowed) {
        assert.equal(omitted.scopedLocationId, locA, `${permission} must stay scoped to locA`);
        assert.equal(omitted.effectiveRole, 'merchant_owner');
      }

      const explicitA = authorizeBridgeOperation({
        principal: ownerLocAPrincipal,
        permission,
        targetMerchantId: m.merchantId,
        targetLocationId: locA,
      });
      assert.equal(explicitA.allowed, true, `${permission} explicit locA should be allowed`);

      const explicitB = authorizeBridgeOperation({
        principal: ownerLocAPrincipal,
        permission,
        targetMerchantId: m.merchantId,
        targetLocationId: locB,
      });
      assert.equal(explicitB.allowed, false, `${permission} explicit locB must be denied`);
      if (!explicitB.allowed) {
        assert.equal(explicitB.httpStatus, 403);
        assert.equal(explicitB.reason, 'cross_location_denied');
      }

      const otherMerchantAttempt = authorizeBridgeOperation({
        principal: ownerLocAPrincipal,
        permission,
        targetMerchantId: otherM.merchantId,
      });
      assert.equal(otherMerchantAttempt.allowed, false);
      if (!otherMerchantAttempt.allowed) {
        assert.equal(otherMerchantAttempt.httpStatus, 403);
      }
    }

    // 2. Dashboard, financials, inventory & campaign scope
    const dashAuth = authorizeBridgeOperation({
      principal: ownerLocAPrincipal,
      permission: 'report:view_financials',
      targetMerchantId: m.merchantId,
    });
    assert.ok(dashAuth.allowed);
    if (!dashAuth.allowed) return;

    const dashA = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: dashAuth.scopedLocationId,
      now,
    });
    assert.ok(dashA);
    assert.equal(dashA.availableCampaigns.length, 1);
    assert.equal(dashA.availableCampaigns[0].id, campA.campaignId);
    assert.equal(dashA.financials.recorded.preDiscountSubtotalCents, 13000); // 2 x $65 (Loc B $85 excluded)
    assert.equal(dashA.financials.recorded.actualNetPaidCents, 11000); // 2 x $55
    assert.equal(dashA.financials.activeModel.assumptions.campaignFeeCents, 49900); // single Loc A fee
    assert.equal(dashA.inventory.totalIssued, 3); // issA1, issA2, issA3 only (Loc B excluded)

    assert.equal(
      await checkCampaignLocationScope(adapter, {
        merchantId: m.merchantId,
        campaignId: campA.campaignId,
        scopedLocationId: dashAuth.scopedLocationId,
      }),
      'allowed'
    );
    assert.equal(
      await checkCampaignLocationScope(adapter, {
        merchantId: m.merchantId,
        campaignId: campB.campaignId,
        scopedLocationId: dashAuth.scopedLocationId,
      }),
      'forbidden_location'
    );

    // 3. Reports list + PDF/HTML report authorization
    const repList = await listCampaignReportsForMerchant(adapter, m.merchantId, {
      locationId: dashAuth.scopedLocationId,
      includeDrafts: false,
    });
    assert.equal(repList.length, 1);
    assert.equal(repList[0].id, repA.id);

    const loadedA = await loadStoredCampaignReport(adapter, repA.id, null);
    assert.ok(loadedA);
    assert.equal(
      authorizeBridgeOperation({
        principal: ownerLocAPrincipal,
        permission: 'report:view_financials',
        targetMerchantId: loadedA.merchantId,
        targetLocationId: loadedA.campaignLocationId ?? undefined,
      }).allowed,
      true
    );

    const loadedB = await loadStoredCampaignReport(adapter, repB.id, null);
    assert.ok(loadedB);
    const repBAuth = authorizeBridgeOperation({
      principal: ownerLocAPrincipal,
      permission: 'report:view_financials',
      targetMerchantId: loadedB.merchantId,
      targetLocationId: loadedB.campaignLocationId ?? undefined,
    });
    assert.equal(repBAuth.allowed, false);
    if (!repBAuth.allowed) {
      assert.equal(repBAuth.httpStatus, 403);
      assert.equal(repBAuth.reason, 'cross_location_denied');
    }

    const loadedOtherScoped = await loadStoredCampaignReport(adapter, repOther.id, m.merchantId);
    assert.equal(loadedOtherScoped, null);

    // 4. Lookup & Redemption: Loc A allowed; Loc B rejected with wrong_location and zero DB mutation
    const lookupA = await lookupRewardForMerchant(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      parsedInput: { kind: 'manual_code', manualCode: issA3.reward.manualCode },
      now,
    });
    assert.equal(lookupA.canRedeem, true);
    assert.equal(lookupA.statusCode, 'valid_and_eligible');

    const redeemA = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: issA3.reward.issuedRewardId,
      redeemedByUserId: ownerLocAMem.userId!,
      idempotencyKey: '3f96-owner-loc-a-redeem',
      subtotalCents: 6500,
      now,
    });
    assert.equal(redeemA.ok, true);

    const lookupB = await lookupRewardForMerchant(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      parsedInput: { kind: 'manual_code', manualCode: issB2.reward.manualCode },
      now,
    });
    assert.equal(lookupB.canRedeem, false);
    assert.equal(lookupB.statusCode, 'wrong_location');

    const redeemB = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campB.campaignId,
      issuedRewardId: issB2.reward.issuedRewardId,
      redeemedByUserId: ownerLocAMem.userId!,
      idempotencyKey: '3f96-owner-loc-b-redeem-denied',
      subtotalCents: 6500,
      now,
    });
    assert.equal(redeemB.ok, false);
    if (!redeemB.ok) {
      assert.equal(redeemB.reason, 'wrong_location');
    }
    const issB2Status = (
      await db.query<{ status: string }>(`SELECT status FROM bridge_issued_rewards WHERE id = $1`, [
        issB2.reward.issuedRewardId,
      ])
    ).rows[0].status;
    assert.equal(issB2Status, 'issued');

    // 5. Recent transaction history returns ONLY Loc A transactions
    const recentA = await listRecentMerchantRedemptions(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
    });
    assert.equal(recentA.length, 3);
    assert.equal(
      recentA.some((r) => r.transactionId === txB1.transactionId),
      false
    );

    // 6. Voids & Refunds: Loc A void + refund succeed; Loc B void + refund denied (BridgeAuthorizationError)
    const voidA = await recordTransactionReversal(adapter, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      transactionId: txA1.transactionId,
      reversalType: 'void_recoverable',
      reason: 'Loc A restricted owner void',
      actorUserId: ownerLocAMem.userId!,
      actorRole: 'merchant_owner',
      idempotencyKey: '3f96-void-a1',
    });
    assert.equal(voidA.newStatus, 'voided');

    const refundA = await recordTransactionReversal(adapter, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      transactionId: txA2.transactionId,
      reversalType: 'refund_cogs_incurred',
      reason: 'Loc A restricted owner refund',
      actorUserId: ownerLocAMem.userId!,
      actorRole: 'merchant_owner',
      idempotencyKey: '3f96-refund-a2',
    });
    assert.equal(refundA.newStatus, 'refunded');

    await assert.rejects(
      () =>
        recordTransactionReversal(adapter, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          transactionId: txB1.transactionId,
          reversalType: 'void_recoverable',
          reason: 'Denied Loc B void',
          actorUserId: ownerLocAMem.userId!,
          actorRole: 'merchant_owner',
          idempotencyKey: '3f96-void-b1-denied',
        }),
      BridgeAuthorizationError
    );
    await assert.rejects(
      () =>
        recordTransactionReversal(adapter, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          transactionId: txB1.transactionId,
          reversalType: 'refund_cogs_incurred',
          reason: 'Denied Loc B refund',
          actorUserId: ownerLocAMem.userId!,
          actorRole: 'merchant_owner',
          idempotencyKey: '3f96-refund-b1-denied',
        }),
      BridgeAuthorizationError
    );
    const txB1Status = (
      await db.query<{ status: string }>(`SELECT status FROM bridge_transactions WHERE id = $1`, [
        txB1.transactionId,
      ])
    ).rows[0].status;
    assert.equal(txB1Status, 'completed');

    // 7. Campaign controls: pause/resume Camp A allowed; pause Camp B denied
    const pauseA = await transitionCampaignLifecycle(adapter, ownerLocAMem.userId!, {
      campaignId: campA.campaignId,
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'pause',
    });
    assert.equal(pauseA.status, 'paused');
    const resumeA = await transitionCampaignLifecycle(adapter, ownerLocAMem.userId!, {
      campaignId: campA.campaignId,
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'resume',
    });
    assert.equal(resumeA.status, 'active');

    await assert.rejects(
      () =>
        transitionCampaignLifecycle(adapter, ownerLocAMem.userId!, {
          campaignId: campB.campaignId,
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'pause',
        }),
      BridgeAuthorizationError
    );
    const campBStatus = (
      await db.query<{ status: string }>(`SELECT status FROM bridge_campaigns WHERE id = $1`, [
        campB.campaignId,
      ])
    ).rows[0].status;
    assert.equal(campBStatus, 'active');

    // 8. Staff management: Loc A non-owner upsert/revoke/reactivate allowed;
    // Loc B, locationId: null, merchant_owner escalation, and modifying wide owner denied
    const addedEmpA = await manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'upsert_member',
      email: 'new-emp-a@bistro3f96.example',
      displayName: 'New Loc A Cashier',
      role: 'merchant_employee',
      locationId: locA,
    });
    assert.equal(addedEmpA.role, 'merchant_employee');

    const addedMgrA = await manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'upsert_member',
      email: 'new-mgr-a@bistro3f96.example',
      displayName: 'New Loc A Manager',
      role: 'merchant_manager',
      locationId: locA,
    });
    assert.equal(addedMgrA.role, 'merchant_manager');

    const revokedLocA = await manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'revoke_member',
      membershipId: staffLocAMem.membershipId,
    });
    assert.equal(revokedLocA.isActive, false);

    const reactivatedLocA = await manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'reactivate_member',
      membershipId: staffLocAMem.membershipId,
    });
    assert.equal(reactivatedLocA.isActive, true);

    // Denied: add staff at Loc B
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'illegal-b@bistro3f96.example',
          displayName: 'Illegal Loc B Cashier',
          role: 'merchant_employee',
          locationId: locB,
        }),
      BridgeAuthorizationError
    );

    // Denied: omit locationId / null (merchant-wide scope)
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'illegal-wide@bistro3f96.example',
          displayName: 'Illegal Wide Cashier',
          role: 'merchant_employee',
          locationId: null,
        }),
      BridgeAuthorizationError
    );

    // Denied: privilege escalation to merchant_owner (with null or locA)
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'escalate-owner@bistro3f96.example',
          displayName: 'Illegal Owner Escalation',
          role: 'merchant_owner',
          locationId: locA,
        }),
      BridgeAuthorizationError
    );
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'escalate-wide-owner@bistro3f96.example',
          displayName: 'Illegal Wide Owner Escalation',
          role: 'merchant_owner',
          locationId: null,
        }),
      BridgeAuthorizationError
    );

    // Denied: revoke Loc B staff or merchant-wide owner
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'revoke_member',
          membershipId: staffLocBMem.membershipId,
        }),
      BridgeAuthorizationError
    );
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'revoke_member',
          membershipId: ownerWideMem.membershipId,
        }),
      BridgeAuthorizationError
    );

    // Denied: overwrite existing Loc B staff or merchant-wide owner by email
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'owner-wide@bistro3f96.example',
          displayName: 'Attempted Wide Owner Hijack',
          role: 'merchant_employee',
          locationId: locA,
        }),
      BridgeAuthorizationError
    );
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, ownerLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'cashier-b@bistro3f96.example',
          displayName: 'Attempted Loc B Hijack',
          role: 'merchant_employee',
          locationId: locA,
        }),
      BridgeAuthorizationError
    );

    // Confirm Loc B staff and Merchant-Wide owner remained active and unaltered
    const preservedStaff = await db.query<{ id: string; is_active: boolean; role: string; location_id: string | null }>(
      `SELECT id, is_active, role, location_id
         FROM bridge_staff_memberships
        WHERE id IN ($1, $2)`,
      [staffLocBMem.membershipId, ownerWideMem.membershipId]
    );
    assert.equal(preservedStaff.rows.length, 2);
    for (const row of preservedStaff.rows) {
      assert.equal(row.is_active, true);
    }
    const wideRow = preservedStaff.rows.find((r) => r.id === ownerWideMem.membershipId);
    assert.equal(wideRow?.role, 'merchant_owner');
    assert.equal(wideRow?.location_id, null);
  } finally {
    await db.close();
  }
});

test('Phase 3F.9.6 LOC-08 Regression: Redeem page sample code prefix query is scoped by activeLocationId for location-restricted staff', () => {
  const redeemPageSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/merchant/redeem/page.tsx'),
    'utf8'
  );
  assert.ok(
    redeemPageSrc.includes('($2::uuid IS NULL OR c.location_id = $2::uuid)'),
    'sample_code_prefix query must filter by activeLocationId'
  );
  assert.ok(
    redeemPageSrc.includes('[staffSession.activeMerchantId, staffSession.activeLocationId]'),
    'sample_code_prefix query must pass staffSession.activeLocationId'
  );
});
