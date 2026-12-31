import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  getCustomerCampaignSessionState,
  issueServerReward,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
} from '../src/lib/bridge/transactions';
import { loadMerchantDashboardAnalytics } from '../src/lib/bridge/analytics-ledger';
import {
  campaignRewardInputSchema,
  createCampaignReportDraft,
  createGuidedCampaign,
  duplicateCampaignAsDraft,
  transitionCampaignLifecycle,
} from '../src/lib/bridge/operator-service';
import { parseJsonRequestBody } from '../src/lib/bridge/api-validation';
import {
  buildSignInUrlWithRedirect,
  sanitizeBridgeSignInRedirectUrl,
} from '../src/lib/bridge/auth-redirect';
import {
  BridgeDateRangeValidationError,
  hasObviouslyInvertedDateRange,
  isValidStrictIsoDateOrTimestamp,
  resolveBridgeDateRangeBoundaries,
} from '../src/lib/bridge/calendar';
import { evaluateCustomerClaimAvailability } from '../src/lib/bridge/cooldown';
import { hashBridgeToken } from '../src/lib/bridge/codes';
import { resolveMerchantRecentScope } from '../src/lib/bridge/client-safety';
import { computeCampaignFinancialSummary } from '../src/lib/bridge/financials';
import { generateDeterministicCampaignAssessment } from '../src/lib/bridge/intelligence';
import { renderMerchantReportHtml, type StoredBridgeCampaignReport } from '../src/lib/bridge/report-pdf';

const REPO_ROOT = path.resolve(__dirname, '..');

async function createAuditedPglite(): Promise<{
  db: PGlite;
  adapter: BridgeTransactionAdapter;
}> {
  const db = new PGlite();
  const migrationFiles = [
    '0004_bridge_production_foundation.sql',
    '0005_bridge_phase3c_issuance_redemption.sql',
    '0006_bridge_phase3d_operations_bi.sql',
  ];
  for (const mf of migrationFiles) {
    const full = path.join(REPO_ROOT, 'drizzle', mf);
    if (fs.existsSync(full)) {
      await db.exec(fs.readFileSync(full, 'utf8'));
    }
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

test('AUD-001: /play SSR routes enforce l.is_active = true so deactivated locations 404 and do not hijack primary routing', async () => {
  const campaignPageSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/play/[merchant]/[campaign]/page.tsx'),
    'utf8'
  );
  const primaryPageSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/play/[merchant]/page.tsx'),
    'utf8'
  );
  assert.match(campaignPageSrc, /AND\s+l\.is_active\s*=\s*true/);
  assert.match(primaryPageSrc, /AND\s+l\.is_active\s*=\s*true/);

  const { db, adapter } = await createAuditedPglite();
  try {
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud1-shop', 'AUD1 Shop', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active')
         RETURNING id`
      )
    ).rows[0];
    const locDead = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Closed Annex', '1 Dead St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', false)
         RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const locLive = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Open Main', '2 Open St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true)
         RETURNING id`,
        [m.id]
      )
    ).rows[0];

    const campDead = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, is_primary_for_merchant, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'dead-camp', 'Dead Camp', 'guaranteed-offer', 'active', true, 'America/Kentucky/Louisville', '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 50000)
         RETURNING id`,
        [m.id, locDead.id]
      )
    ).rows[0];
    const campLive = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, is_primary_for_merchant, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'live-camp', 'Live Camp', 'guaranteed-offer', 'active', false, 'America/Kentucky/Louisville', '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 50000)
         RETURNING id`,
        [m.id, locLive.id]
      )
    ).rows[0];

    for (const cid of [campDead.id, campLive.id]) {
      await db.query(
        `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds)
         VALUES ($1, $2, 'Offer', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 86400)`,
        [cid, m.id]
      );
      await db.query(
        `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, badge_label, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, distribution_weight, max_inventory, terms_json, is_active)
         VALUES ($1, $2, 'AD', '$10 Off', 'Sub', '$10 OFF', true, 1000, 1000, 0, 5000, 100, 10, '["Terms"]'::jsonb, true)`,
        [cid, m.id]
      );
    }

    // 1. Direct campaign SSR predicate returns 0 rows for deactivated location
    const directRes = await db.query<{ slug: string }>(
      `SELECT c.slug
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
         JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
        WHERE m.slug = $1
          AND c.slug = $2
          AND c.status IN ('active', 'paused', 'ended')
          AND m.status = 'active'
          AND l.is_active = true
        LIMIT 1`,
      ['aud1-shop', 'dead-camp']
    );
    assert.equal(directRes.rows.length, 0);

    // 2. Primary /play/[merchant] SSR predicate skips deactivated is_primary_for_merchant location & selects active location
    const primaryRes = await db.query<{ slug: string }>(
      `SELECT c.slug
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
         JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
        WHERE m.slug = $1
          AND c.status IN ('active', 'paused', 'ended')
          AND m.status = 'active'
          AND l.is_active = true
        ORDER BY c.is_primary_for_merchant DESC, (c.status = 'active') DESC, c.created_at DESC
        LIMIT 1`,
      ['aud1-shop']
    );
    assert.equal(primaryRes.rows[0]?.slug, 'live-camp');

    // 3. Session & claim APIs agree with SSR (404 / campaign_not_found for dead-camp, found for live-camp)
    const now = new Date('2026-06-15T16:00:00Z');
    const deadSess = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'aud1-shop',
      campaignSlug: 'dead-camp',
      sessionTokenHash: null,
      now,
    });
    assert.equal(deadSess.found, false);

    const deadClaim = await issueServerReward(adapter, {
      merchantSlug: 'aud1-shop',
      campaignSlug: 'dead-camp',
      sessionTokenHash: hashBridgeToken('aud1-sess-1'),
      now,
    });
    assert.equal(deadClaim.ok, false);
    if (!deadClaim.ok) assert.equal(deadClaim.reason, 'campaign_not_found');

    const liveSess = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'aud1-shop',
      campaignSlug: 'live-camp',
      sessionTokenHash: null,
      now,
    });
    assert.equal(liveSess.found, true);
  } finally {
    await db.close();
  }
});

test('AUD-002: Active campaign before startsAtIso reports campaign_not_started instead of falsely claiming Promotional Window Ended', async () => {
  const futureStart = '2026-07-01T14:00:00.000Z';
  const futureEnd = '2026-08-01T03:59:59.000Z';
  const beforeStartNow = new Date('2026-06-30T23:00:00.000Z');
  const afterEndNow = new Date('2026-08-02T12:00:00.000Z');

  const eligibleCooldown = {
    canClaimNew: true,
    reason: 'eligible' as const,
    nextEligibleAtIso: null,
    remainingCooldownSeconds: 0,
    friendlyMessage: 'Ready to claim your reward.',
  };

  const preStartAvail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso: futureStart,
    endsAtIso: futureEnd,
    now: beforeStartNow,
    inventoryExhausted: false,
    cooldown: eligibleCooldown,
  });
  assert.equal(preStartAvail.canClaim, false);
  assert.equal(preStartAvail.status, 'campaign_not_started');
  assert.equal(preStartAvail.headline, 'Promotion Starts Soon');
  assert.equal(preStartAvail.nextEligibleAtIso, futureStart);
  assert.ok(preStartAvail.remainingCooldownSeconds > 0);

  const postEndAvail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso: futureStart,
    endsAtIso: futureEnd,
    now: afterEndNow,
    inventoryExhausted: false,
    cooldown: eligibleCooldown,
  });
  assert.equal(postEndAvail.canClaim, false);
  assert.equal(postEndAvail.status, 'campaign_ended');
  assert.equal(postEndAvail.headline, 'Promotional Window Ended');

  // Also verify via PGlite getCustomerCampaignSessionState
  const { db, adapter } = await createAuditedPglite();
  try {
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud2-shop', 'AUD2 Shop', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active')
         RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Main', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true)
         RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'future-launch', 'Future Launch', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', $3::timestamptz, $4::timestamptz, 50000)
         RETURNING id`,
        [m.id, l.id, futureStart, futureEnd]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds)
       VALUES ($1, $2, 'Offer', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 86400)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, badge_label, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, distribution_weight, max_inventory, terms_json, is_active)
       VALUES ($1, $2, 'A2', '$10 Off', 'Sub', '$10 OFF', true, 1000, 1000, 0, 5000, 100, 10, '["Terms"]'::jsonb, true)`,
      [c.id, m.id]
    );

    const sessBefore = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'aud2-shop',
      campaignSlug: 'future-launch',
      sessionTokenHash: null,
      now: beforeStartNow,
    });
    assert.equal(sessBefore.found, true);
    if (sessBefore.found) {
      assert.equal(sessBefore.claimAvailability.status, 'campaign_not_started');
      assert.equal(sessBefore.claimAvailability.canClaim, false);
    }
  } finally {
    await db.close();
  }
});

test('AUD-003: resolveMerchantRecentScope rejects malformed merchantId with 400 and allows legitimate multi-merchant owners', () => {
  const m1 = '11111111-1111-4111-8111-111111111111';
  const m2 = '22222222-2222-4222-8222-222222222222';
  const m3 = '33333333-3333-4333-8333-333333333333';

  // Malformed UUID returns 400 instead of silently falling back to activeMerchantId
  const badUuid = resolveMerchantRecentScope({
    isBaratrustAdmin: false,
    activeMerchantId: m1,
    authorizedMerchantIds: [m1, m2],
    requestedMerchantIdRaw: 'not-a-valid-uuid',
  });
  assert.deepEqual(badUuid, { ok: false, status: 400, error: 'Invalid merchantId format.' });

  // Multi-merchant owner can query their second assigned merchant
  const validSecond = resolveMerchantRecentScope({
    isBaratrustAdmin: false,
    activeMerchantId: m1,
    authorizedMerchantIds: [m1, m2],
    requestedMerchantIdRaw: m2,
  });
  assert.deepEqual(validSecond, { ok: true, targetMerchantId: m2 });

  // Unassigned third merchant remains strictly 403
  const unauthorized = resolveMerchantRecentScope({
    isBaratrustAdmin: false,
    activeMerchantId: m1,
    authorizedMerchantIds: [m1, m2],
    requestedMerchantIdRaw: m3,
  });
  assert.deepEqual(unauthorized, {
    ok: false,
    status: 403,
    error: 'Cross-merchant access is forbidden.',
  });

  // Confirm recent route passes authorizedMerchantIds
  const recentRouteSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/api/bridge/merchant/recent/route.ts'),
    'utf8'
  );
  assert.match(recentRouteSrc, /authorizedMerchantIds:/);
});

test('AUD-004: MerchantRedeemClient guards against stale out-of-order lookups and aligns subtotal>=discount check with server', () => {
  const redeemSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/bridge/MerchantRedeemClient.tsx'),
    'utf8'
  );
  assert.match(redeemSrc, /const lookupSeqRef = useRef\(0\)/);
  assert.match(redeemSrc, /const lookupSeq = \+\+lookupSeqRef\.current/);
  assert.match(redeemSrc, /lookupSeq !== lookupSeqRef\.current/);
  assert.match(redeemSrc, /handleNextCustomer[\s\S]*lookupSeqRef\.current \+= 1/);
  assert.match(redeemSrc, /rewardDiscountCents > subtotalCents/);
});

test('AUD-005: Report HTML Page 2 expense table reconciles to exact active totalCampaignCostCents when physical fulfillment override is active', () => {
  const fin = computeCampaignFinancialSummary({
    transactions: [
      {
        id: 'tx-1',
        subtotalCents: 6500,
        discountCents: 1000,
        netPaidCents: 5500,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 2,
        customerType: 'new',
      },
      {
        id: 'tx-2',
        subtotalCents: 6500,
        discountCents: 1000,
        netPaidCents: 5500,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 2,
        customerType: 'new',
      },
    ],
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      overridePhysicalFulfillmentCostCents: 5000, // $50.00 what-if override vs $0.00 recorded
    },
  });
  // Total = $20.00 discounts + $50.00 override fulfillment + $499.00 fee = $569.00
  assert.equal(fin.activeModel.totalCampaignCostCents, 56900);

  const bi = generateDeterministicCampaignAssessment({
    campaignName: 'Override Audit Campaign',
    merchantName: 'Audit Merchant',
    campaignStatus: 'active',
    businessObjective: 'increase_slow_period_traffic',
    viewsCount: null,
    uniqueParticipants: 1,
    rewardsIssued: 2,
    rewardsRedeemed: 2,
    rewardsExpired: 0,
    rewardsCancelled: 0,
    outstandingEligibleRewards: 0,
    remainingIssuanceCapacity: 10,
    maxRemainingExposureCents: 10000,
    budgetWarningReached: false,
    financials: fin,
    rewards: [],
    timingBuckets: [],
    loyalty: {
      loyaltyMode: 'none',
      invitations: 0,
      accepted: 0,
      declined: 0,
      existingMembers: 0,
      eligibleNonMembers: 0,
      eligibleEnrollmentRatePercent: null,
      overallInvitationConversionPercent: null,
      conversionRatePercent: null,
      verifiedLinkedRepeatTrackingAvailable: false,
      sameBrowserRepeatRedemptionsCount: 1,
      sameBrowserRepeatRevenueCents: 5500,
      sameBrowserRepeatSessionsCount: 1,
    },
  });

  const report: StoredBridgeCampaignReport = {
    id: '00000000-0000-4000-8000-000000000099',
    merchantId: '00000000-0000-4000-8000-000000000001',
    campaignId: '00000000-0000-4000-8000-000000000002',
    versionNumber: 1,
    status: 'approved',
    reportingPeriodStartIso: '2026-06-01T00:00:00.000Z',
    reportingPeriodEndIso: '2026-06-30T23:59:59.000Z',
    isFictionalTestData: true,
    createdByName: 'Synthetic Test Reviewer',
    approvedByName: 'Synthetic Test Reviewer',
    approvedAtIso: '2026-06-30T23:59:59.000Z',
    approvalKind: 'synthetic_test',
    humanReviewConfirmed: true,
    createdAtIso: '2026-06-30T23:59:59.000Z',
    updatedAtIso: '2026-06-30T23:59:59.000Z',
    frozenSnapshot: {
      generatedAtIso: '2026-06-30T23:59:59.000Z',
      merchant: {
        id: '00000000-0000-4000-8000-000000000001',
        slug: 'audit-merchant',
        businessName: 'Audit Merchant',
        industryLabel: 'Dining',
        tagline: 'QA',
        primaryColor: '#143B2E',
        accentColor: '#D97706',
        status: 'active',
      },
      scope: {
        mode: 'single_campaign',
        campaignId: '00000000-0000-4000-8000-000000000002',
        campaignName: 'Override Audit Campaign',
        campaignStatus: 'active',
        businessObjective: 'increase_slow_period_traffic',
        businessTimezone: 'America/Kentucky/Louisville',
        dateFromIso: null,
        dateToIso: null,
        datasetScope: 'all',
        existingRewardPolicyOnStop: 'honor_issued_valid',
      },
      availableCampaigns: [],
      funnel: {
        campaignViews: 0,
        campaignViewsAvailable: false,
        uniqueParticipants: 1,
        uniqueParticipantsLimitationNote: 'Estimated.',
        rewardsIssued: 2,
        rewardsRedeemed: 2,
        rewardsReversed: 0,
        rewardsExpired: 0,
        rewardsCancelled: 0,
        outstandingEligibleRewards: 0,
        redemptionRatePercent: 100,
        completedVisitRatePercent: 100,
      },
      financials: fin,
      inventory: {
        configuredTotalCap: 12,
        campaignIssuanceCap: 12,
        totalIssued: 2,
        totalRedeemed: 2,
        totalExpired: 0,
        totalCancelled: 0,
        totalOutstandingEligible: 0,
        remainingIssuanceCapacity: 10,
        maxPromotionalExposureCents: 12000,
        committedExposureCents: 2000,
        outstandingPotentialLiabilityCents: 0,
        maxRemainingExposureCents: 10000,
        budgetWarningThresholdBps: 8000,
        budgetUtilizationPercent: 16.7,
        budgetWarningReached: false,
        inventoryExhausted: false,
        existingRewardPolicyOnStop: 'honor_issued_valid',
        rewards: [],
      },
      loyalty: {
        loyaltyMode: 'none',
        invitations: 0,
        accepted: 0,
        declined: 0,
        existingMembers: 0,
        eligibleNonMembers: 0,
        eligibleEnrollmentRatePercent: null,
        overallInvitationConversionPercent: null,
        conversionRatePercent: null,
        firstTimeVisitorsEnrolled: 0,
        returningVisitorsCount: 0,
        confirmedSubsequentVisitsCount: 0,
        confirmedSubsequentVisitsRevenueCents: 0,
        verifiedLinkedRepeatTrackingAvailable: false,
        sameBrowserRepeatRedemptionsCount: 1,
        sameBrowserRepeatRevenueCents: 5500,
        sameBrowserRepeatSessionsCount: 1,
        identityLimitationNote: 'Anonymous.',
      },
      weekStartConvention: 'ISO-8601 Monday-start (Monday–Sunday in merchant local IANA timezone)',
      dailyPerformance: [],
      weeklyPerformance: [],
      timingBuckets: [],
      recentTransactions: [],
      intelligence: bi,
      pulseContext: {},
    },
    biAssessment: bi,
    operatorCommentary: {
      executiveSummaryNote: '',
      customRecommendationsNote: '',
      merchantQuestionsNote: '',
      limitationsDisclosure: '',
    },
  };

  const html = renderMerchantReportHtml(report);
  assert.ok(html.includes('Reward Fulfillment Cost (What-If Override · Recorded: $0.00)'));
  assert.ok(html.includes('>$50.00</td>'));
  assert.ok(html.includes('<strong>$569.00</strong>'));
  assert.ok(html.includes('$50.00 fulfillment cost override'));
});

test('AUD-006 (DB behavioral): Date-filtered dashboard resolves YYYY-MM-DD in merchant local timezone, counts active returning sessions, and never counts later-voided passes as active redeemed', async () => {
  const { db, adapter } = await createAuditedPglite();
  try {
    const u = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_aud6_op', 'aud6-op@baratrust.com', 'Audit Op', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud6-lounge', 'AUD6 Lounge', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Main Bay', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'aud6-camp', 'AUD6 Camp', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-12-01T00:00:00Z', '2027-01-31T23:59:59Z', 50000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds)
       VALUES ($1, $2, '$10 Off', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 86400)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, badge_label, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, distribution_weight, max_inventory, terms_json, is_active)
       VALUES ($1, $2, 'A6', '$10 Off $55+', 'Sub', '$10 OFF', true, 1000, 1000, 0, 5500, 100, 50, '["Terms"]'::jsonb, true)`,
      [c.id, m.id]
    );

    // Returning session created Dec 24 (17:38 EST = 22:38 UTC), Pass #1 redeemed Dec 28 (17:41 EST = 22:41 UTC)
    const returningHash = hashBridgeToken('aud6-returning-sess');
    const p1 = await issueServerReward(adapter, {
      merchantSlug: 'aud6-lounge',
      campaignSlug: 'aud6-camp',
      sessionTokenHash: returningHash,
      now: new Date('2026-12-24T22:38:00.000Z'),
    });
    assert.equal(p1.ok, true);
    if (!p1.ok) return;
    await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.id,
      locationId: l.id,
      campaignId: c.id,
      issuedRewardId: p1.reward.issuedRewardId,
      redeemedByUserId: u.id,
      idempotencyKey: 'aud6-tx1',
      subtotalCents: 6500,
      now: new Date('2026-12-28T22:41:00.000Z'),
    });

    // Pass #2 issued Dec 29 00:20 EST (05:20 UTC), redeemed Dec 29 11:26 PM EST (Dec 30 04:26 UTC!)
    const p2 = await issueServerReward(adapter, {
      merchantSlug: 'aud6-lounge',
      campaignSlug: 'aud6-camp',
      sessionTokenHash: returningHash,
      now: new Date('2026-12-29T05:20:00.000Z'),
    });
    assert.equal(p2.ok, true);
    if (!p2.ok) return;
    await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.id,
      locationId: l.id,
      campaignId: c.id,
      issuedRewardId: p2.reward.issuedRewardId,
      redeemedByUserId: u.id,
      idempotencyKey: 'aud6-tx2',
      subtotalCents: 6500,
      now: new Date('2026-12-30T04:26:55.000Z'),
    });

    // Pass #3 (distinct session) issued Dec 24, redeemed & VOIDED on Dec 28!
    const voidHash = hashBridgeToken('aud6-void-sess');
    const p3 = await issueServerReward(adapter, {
      merchantSlug: 'aud6-lounge',
      campaignSlug: 'aud6-camp',
      sessionTokenHash: voidHash,
      now: new Date('2026-12-24T18:00:00.000Z'),
    });
    assert.equal(p3.ok, true);
    if (!p3.ok) return;
    const red3 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.id,
      locationId: l.id,
      campaignId: c.id,
      issuedRewardId: p3.reward.issuedRewardId,
      redeemedByUserId: u.id,
      idempotencyKey: 'aud6-tx3',
      subtotalCents: 6500,
      now: new Date('2026-12-28T20:00:00.000Z'),
    });
    assert.equal(red3.ok, true);
    if (!red3.ok) return;
    await recordTransactionReversal(adapter, {
      merchantId: m.id,
      transactionId: red3.transactionId,
      reversalType: 'void_recoverable',
      reason: 'Void test',
      actorUserId: u.id,
      actorRole: 'baratrust_admin',
      idempotencyKey: 'aud6-void3',
    });

    // Check 6A & 6B: Filter to local calendar date '2026-12-29'..'2026-12-29' (Louisville EST!)
    // MUST include Pass #2 redeemed at Dec 29 11:26 PM EST (Dec 30 04:26 UTC), count 1 active returning session,
    // and count 1 Same-Browser Repeat Redemption ($55.00)!
    const dec29Dash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.id,
      campaignId: c.id,
      dateFromIso: '2026-12-29',
      dateToIso: '2026-12-29',
      now: new Date('2026-12-30T15:00:00.000Z'),
    });
    assert.ok(dec29Dash);
    assert.equal(dec29Dash.financials.recorded.completedTransactionCount, 1);
    assert.equal(dec29Dash.financials.recorded.actualNetPaidCents, 5500);
    assert.equal(dec29Dash.funnel.uniqueParticipants, 1);
    assert.equal(dec29Dash.loyalty.sameBrowserRepeatRedemptionsCount, 1);
    assert.equal(dec29Dash.loyalty.sameBrowserRepeatRevenueCents, 5500);

    // Check 6C: Filter to '2026-12-24'..'2026-12-25' (when Pass #3 was issued, BEFORE it was voided on Dec 28)
    // Pass #3 MUST be classified under rewardsReversed=1, NEVER active rewardsRedeemed!
    const dec24Dash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.id,
      campaignId: c.id,
      dateFromIso: '2026-12-24',
      dateToIso: '2026-12-25',
      now: new Date('2026-12-30T15:00:00.000Z'),
    });
    assert.ok(dec24Dash);
    assert.equal(dec24Dash.funnel.rewardsIssued, 2); // Pass #1 + Pass #3
    assert.equal(dec24Dash.funnel.rewardsReversed, 1); // Pass #3 (voided)
    assert.equal(dec24Dash.funnel.rewardsRedeemed, 1); // Only Pass #1 (completed), NOT voided Pass #3
  } finally {
    await db.close();
  }
});

test('AUD-007 (DB behavioral): transitionCampaignLifecycle blocks activating unapproved mystery-lantern or inactive merchant/location campaigns, duplicateCampaignAsDraft validates name/status, and report draft rejects inverted period', async () => {
  const { db, adapter } = await createAuditedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_aud7_admin', 'aud7-admin@baratrust.com', 'Todd Admin', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud7-shop', 'AUD7 Shop', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Main', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const mlDraft = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, allow_randomized_live, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'ml-draft', 'Mystery Draft', 'mystery-lantern', 'draft', false, 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-08-01T00:00:00Z', 50000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds)
       VALUES ($1, $2, 'Offer', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 86400)`,
      [mlDraft.id, m.id]
    );

    // 1. Activating a draft mystery-lantern without allow_randomized_live MUST fail
    await assert.rejects(
      () =>
        transitionCampaignLifecycle(adapter, admin.id, {
          campaignId: mlDraft.id,
          action: 'approve_and_activate',
        }),
      /Randomized mystery-lantern campaigns cannot be activated/
    );

    // 2. Empty duplicate campaign name MUST fail
    await assert.rejects(
      () => duplicateCampaignAsDraft(adapter, admin.id, mlDraft.id, 'valid-slug-copy', '   '),
      /between 2 and 120 characters/
    );

    // 3. Inverted reporting period MUST fail
    await assert.rejects(
      () =>
        createCampaignReportDraft(adapter, admin.id, {
          merchantId: m.id,
          campaignId: mlDraft.id,
          reportingPeriodStartIso: '2026-07-15T00:00:00.000Z',
          reportingPeriodEndIso: '2026-07-01T00:00:00.000Z',
        }),
      /Reporting period end date cannot be earlier than start date/
    );

    // 4. Activating a guaranteed-offer campaign on a deactivated location MUST fail
    const goDraft = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, allow_randomized_live, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'go-draft', 'GO Draft', 'guaranteed-offer', 'draft', false, 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-08-01T00:00:00Z', 50000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    await db.query(`UPDATE bridge_locations SET is_active = false WHERE id = $1`, [l.id]);
    await assert.rejects(
      () =>
        transitionCampaignLifecycle(adapter, admin.id, {
          campaignId: goDraft.id,
          action: 'approve_and_activate',
        }),
      /inactive location/
    );
    await assert.rejects(
      () => duplicateCampaignAsDraft(adapter, admin.id, goDraft.id, 'go-copy', 'Valid Copy Name'),
      /inactive location/
    );
  } finally {
    await db.close();
  }
});

test('AUD-008: parseJsonRequestBody enforces bounded payload size (413) and auth-redirect strips control-character injection attempts', async () => {
  const hugePayload = JSON.stringify({ data: 'x'.repeat(70 * 1024) });
  const oversizedReq = new Request('http://127.0.0.1/api/bridge/operator/merchants', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: hugePayload,
  });
  const oversizedRes = await parseJsonRequestBody(oversizedReq);
  assert.deepEqual(oversizedRes, {
    ok: false,
    status: 413,
    error: 'Request payload is too large.',
  });

  const validReq = new Request('http://127.0.0.1/api/bridge/operator/merchants', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: true }),
  });
  const validRes = await parseJsonRequestBody(validReq);
  assert.equal(validRes.ok, true);

  // Control characters (CR/LF/TAB/NUL) in redirect_url are rejected back to safe fallback
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/\t/evil.example', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/merchant/redeem\r\nSet-Cookie:a=b', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    buildSignInUrlWithRedirect('/merchant/redeem\nLocation: https://evil.example'),
    '/sign-in?redirect_url=%2Fmerchant%2Fredeem'
  );
});

test('AUD-009 (DB + schema + UI safeguard): Complimentary physical rewards reject non-zero discountCents, inactive merchants cannot create campaigns, and wizard enforces explicit exposure cap without silent override', async () => {
  // 1. Schema rejects complimentary physical-item reward with stale discountCents > 0 (prevents double-counting)
  const badPhysical = campaignRewardInputSchema.safeParse({
    codePrefix: 'BT',
    title: 'Complimentary Appetizer',
    subtitle: 'House wings',
    badgeLabel: 'Free Item',
    isPriceDiscount: false,
    retailValueCents: 1200,
    discountCents: 600,
    physicalCogsCents: 350,
    minSpendCents: 2500,
    distributionWeight: 100,
    maxInventory: 50,
    terms: ['Minimum $25 purchase'],
  });
  assert.equal(badPhysical.success, false);
  if (!badPhysical.success) {
    assert.match(badPhysical.error.issues[0]?.message ?? '', /discountCents = 0/i);
  }

  // Valid physical item (discountCents = 0, physicalCogsCents = 350) passes cleanly
  const goodPhysical = campaignRewardInputSchema.safeParse({
    codePrefix: 'BT',
    title: 'Complimentary Appetizer',
    subtitle: 'House wings',
    badgeLabel: 'Free Item',
    isPriceDiscount: false,
    retailValueCents: 1200,
    discountCents: 0,
    physicalCogsCents: 350,
    minSpendCents: 2500,
    distributionWeight: 100,
    maxInventory: 50,
    terms: ['Minimum $25 purchase'],
  });
  assert.equal(goodPhysical.success, true);

  // 2. DB behavioral: createGuidedCampaign rejects an archived/suspended merchant even if its location is still active
  const { db, adapter } = await createAuditedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_aud9_admin', 'aud9@baratrust.com', 'Admin 9', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud9-archived', 'AUD9 Archived', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'archived') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Active Loc', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];

    await assert.rejects(
      () =>
        createGuidedCampaign(adapter, admin.id, {
          merchantId: m.id,
          locationId: l.id,
          slug: 'aud9-should-fail',
          name: 'AUD9 Archived Campaign',
          description: '',
          businessObjective: 'increase_slow_period_traffic',
          experienceTemplate: 'guaranteed-offer',
          allowRandomizedLive: false,
          loyaltyMode: 'none',
          businessTimezone: 'America/Kentucky/Louisville',
          startsAtIso: '2026-06-01T04:00:00.000Z',
          endsAtIso: '2026-07-01T03:59:59.000Z',
          eligibleWeekdays: [2, 3, 4],
          windowStartMinute: 660,
          windowEndMinute: 1200,
          headline: 'Test Offer',
          subheadline: 'Test',
          ctaLabel: 'Claim',
          termsSummary: 'Terms',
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
              codePrefix: 'A9',
              title: '$5 Off',
              subtitle: 'Sub',
              badgeLabel: 'Offer',
              isPriceDiscount: true,
              retailValueCents: 500,
              discountCents: 500,
              physicalCogsCents: 0,
              minSpendCents: 2500,
              distributionWeight: 100,
              maxInventory: 20,
              terms: ['Min $25'],
            },
          ],
          activateImmediately: true,
        }),
      /inactive merchant/i
    );
  } finally {
    await db.close();
  }

  // 3. UI safeguard check: OperatorConsoleClient zeroes inactive reward metric and blocks under-budget exposure instead of silently raising it
  const opClientSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'components', 'bridge', 'OperatorConsoleClient.tsx'),
    'utf8'
  );
  assert.ok(
    opClientSrc.includes('const discountCents = wRewardIsDiscount ? Math.round(parsedDiscount * 100) : 0;')
  );
  assert.ok(
    opClientSrc.includes('const cogsCents = wRewardIsDiscount ? 0 : Math.round(parsedCogs * 100);')
  );
  assert.ok(opClientSrc.includes('if (enteredMaxExpCents < requiredMaxExpCents)'));
  assert.ok(!opClientSrc.includes('const maxExpCents = Math.max('));
});

test('AUD-010 (Strict calendar & timestamp validation): Rejects rollover timestamps (2026-02-31T00:00:00Z), invalid leap days, bad offsets, and inverted ranges while preserving valid leap years, offsets, local boundaries, and DST transitions', async () => {
  // 1. Invalid calendar dates & rollover timestamps (all rejected, never silently normalized to March)
  for (const invalid of [
    '2026-02-31',
    '2026-02-31T00:00:00Z',
    '2026-02-31T23:59:59.999Z',
    '2026-02-31T12:00:00-05:00',
    '2026-02-29',
    '2026-02-29T00:00:00Z',
    '2026-02-29T12:30:00-05:00',
    '2100-02-29',
    '2100-02-29T00:00:00Z',
    '2026-04-31',
    '2026-04-31T10:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-05-05T24:00:00Z',
    '2026-05-05T12:60:00Z',
    '2026-05-05T12:00:60Z',
    '2026-05-05T12:00:00+25:00',
    '2026-05-05T12:00:00+14:30',
    '2026-05-05T12:00:00-15:00',
    '2026-05-05T12:00:00', // missing explicit Z or offset
    'not-a-date',
    '',
  ]) {
    assert.equal(
      isValidStrictIsoDateOrTimestamp(invalid),
      false,
      `Expected invalid date/timestamp to be rejected: ${invalid}`
    );
  }

  // 2. Valid bare dates, valid leap years, UTC timestamps, fractional seconds, and timezone offsets
  for (const valid of [
    '2024-02-29',
    '2024-02-29T12:00:00Z',
    '2028-02-29',
    '2028-02-29T23:59:59.999-05:00',
    '2000-02-29',
    '2000-02-29T00:00:00+00:00',
    '2026-12-29',
    '2026-12-29T00:00:00Z',
    '2026-12-29T23:59:59.999Z',
    '2026-06-15T18:30:00-04:00',
    '2026-01-15T18:30:00-05:00',
    '2026-05-05T09:15:00+05:30',
    '2026-05-05T09:15:00+14:00',
    '2026-05-05T09:15:00-12:00',
  ]) {
    assert.equal(
      isValidStrictIsoDateOrTimestamp(valid),
      true,
      `Expected valid date/timestamp to be accepted: ${valid}`
    );
  }

  // 3. DST spring-forward (2026-03-08: 23-hour day in America/Kentucky/Louisville)
  const springForward = resolveBridgeDateRangeBoundaries({
    dateFromRaw: '2026-03-08',
    dateToRaw: '2026-03-08',
    timeZone: 'America/Kentucky/Louisville',
  });
  assert.equal(springForward.dateFromIso, '2026-03-08T05:00:00.000Z'); // 00:00:00 EST (-05:00)
  assert.equal(springForward.dateToIso, '2026-03-09T03:59:59.999Z');   // 23:59:59.999 EDT (-04:00)
  assert.equal(
    Date.parse(springForward.dateToIso!) - Date.parse(springForward.dateFromIso!) + 1,
    23 * 60 * 60 * 1000
  );

  // 4. DST fall-back (2026-11-01: 25-hour day in America/Kentucky/Louisville)
  const fallBack = resolveBridgeDateRangeBoundaries({
    dateFromRaw: '2026-11-01',
    dateToRaw: '2026-11-01',
    timeZone: 'America/Kentucky/Louisville',
  });
  assert.equal(fallBack.dateFromIso, '2026-11-01T04:00:00.000Z'); // 00:00:00 EDT (-04:00)
  assert.equal(fallBack.dateToIso, '2026-11-02T04:59:59.999Z');   // 23:59:59.999 EST (-05:00)
  assert.equal(
    Date.parse(fallBack.dateToIso!) - Date.parse(fallBack.dateFromIso!) + 1,
    25 * 60 * 60 * 1000
  );

  // 5. Inverted date ranges (bare YYYY-MM-DD, full ISO timestamps, and mixed bare+timestamp in local TZ)
  assert.equal(hasObviouslyInvertedDateRange('2026-12-30', '2026-12-29'), true);
  assert.equal(hasObviouslyInvertedDateRange('2026-12-29', '2026-12-29'), false);
  assert.equal(
    hasObviouslyInvertedDateRange('2026-12-30T00:00:00Z', '2026-12-29T23:59:59Z'),
    true
  );
  // Same instant in different offsets is NOT inverted: 2026-12-29T19:00:00-05:00 === 2026-12-30T00:00:00Z
  assert.equal(
    hasObviouslyInvertedDateRange('2026-12-29T19:00:00-05:00', '2026-12-30T00:00:00Z'),
    false
  );
  assert.throws(
    () =>
      resolveBridgeDateRangeBoundaries({
        dateFromRaw: '2026-12-30',
        dateToRaw: '2026-12-29',
        timeZone: 'America/Kentucky/Louisville',
      }),
    BridgeDateRangeValidationError
  );
  // Mixed: dateFrom='2026-12-29' (starts 05:00Z) and dateTo='2026-12-29T04:00:00Z' (before 05:00Z) -> inverted!
  assert.throws(
    () =>
      resolveBridgeDateRangeBoundaries({
        dateFromRaw: '2026-12-29',
        dateToRaw: '2026-12-29T04:00:00Z',
        timeZone: 'America/Kentucky/Louisville',
      }),
    BridgeDateRangeValidationError
  );
  // Rollover timestamp inside resolveBridgeDateRangeBoundaries throws BridgeDateRangeValidationError
  assert.throws(
    () =>
      resolveBridgeDateRangeBoundaries({
        dateFromRaw: '2026-02-31T00:00:00Z',
        dateToRaw: null,
        timeZone: 'America/Kentucky/Louisville',
      }),
    BridgeDateRangeValidationError
  );

  // 6. DB behavioral: loadMerchantDashboardAnalytics rejects invalid rollover timestamp and inverted range
  const { db, adapter } = await createAuditedPglite();
  try {
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud10-m', 'AUD10 Merchant', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Main', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
       VALUES ($1, $2, 'aud10-c', 'AUD10 Camp', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z', 50000)`,
      [m.id, l.id]
    );

    await assert.rejects(
      () =>
        loadMerchantDashboardAnalytics(adapter, {
          merchantId: m.id,
          dateFromIso: '2026-02-31T00:00:00Z',
        }),
      BridgeDateRangeValidationError
    );
    await assert.rejects(
      () =>
        loadMerchantDashboardAnalytics(adapter, {
          merchantId: m.id,
          dateFromIso: '2026-12-30',
          dateToIso: '2026-12-29',
        }),
      BridgeDateRangeValidationError
    );
    // Valid leap-year timestamp succeeds cleanly
    const leapOk = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.id,
      dateFromIso: '2024-02-29T00:00:00-05:00',
      dateToIso: '2028-02-29T23:59:59-05:00',
    });
    assert.ok(leapOk !== null);
  } finally {
    await db.close();
  }
});

test('AUD-011 (Merchant report customer-count accuracy): Riverview 3-redemption fixture and weak-redemption BI never equate anonymous reward claims to distinct customers', async () => {
  const { db, adapter } = await createAuditedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_aud11_op', 'aud11@baratrust.com', 'Audit 11 Op', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud11-riverview', 'Riverview Links & Sim Lounge', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Main Bay Floor', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'aud11-rv-camp', 'Riverview 3-Visit Parity', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-12-01T05:00:00Z', '2027-01-31T04:59:59Z', 150000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds)
       VALUES ($1, $2, '$10 Off $55+', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 86400)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, badge_label, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, distribution_weight, max_inventory, terms_json, is_active)
       VALUES ($1, $2, 'RV', '$10 Off $55+ Simulator Bay & Lounge Visit', 'Sub', '$10 OFF', true, 1000, 1000, 0, 5500, 100, 150, '["Min $55"]'::jsonb, true)`,
      [c.id, m.id]
    );

    // 1 anonymous browser session -> 3 claimed rewards -> 3 completed $65/$10/$55 redemptions -> 2 same-browser repeats
    const sessHash = hashBridgeToken('aud11-rv-single-session');
    const times = [
      { iss: '2026-12-24T22:38:00.000Z', red: '2026-12-28T22:41:00.000Z', key: 'aud11-tx1' },
      { iss: '2026-12-29T05:20:00.000Z', red: '2026-12-30T04:26:55.000Z', key: 'aud11-tx2' },
      { iss: '2026-12-30T20:00:00.000Z', red: '2026-12-30T21:00:00.000Z', key: 'aud11-tx3' },
    ];
    for (const t of times) {
      const iss = await issueServerReward(adapter, {
        merchantSlug: 'aud11-riverview',
        campaignSlug: 'aud11-rv-camp',
        sessionTokenHash: sessHash,
        now: new Date(t.iss),
      });
      assert.equal(iss.ok, true);
      if (!iss.ok) return;
      const red = await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId: m.id,
        locationId: l.id,
        campaignId: c.id,
        issuedRewardId: iss.reward.issuedRewardId,
        redeemedByUserId: admin.id,
        idempotencyKey: t.key,
        subtotalCents: 6500,
        now: new Date(t.red),
      });
      assert.equal(red.ok, true);
    }

    const draft = await createCampaignReportDraft(adapter, admin.id, {
      merchantId: m.id,
      campaignId: c.id,
      isFictionalTestData: true,
      now: new Date('2026-12-31T15:00:00.000Z'),
    });
    const html = renderMerchantReportHtml(draft);

    // Must NEVER claim "3 customers claimed" when only 1 anonymous session generated 3 claims
    assert.ok(!/customers?\s+claimed/i.test(draft.biAssessment.mostImportantFinding));
    assert.ok(!/customers?\s+claimed/i.test(html));
    assert.ok(
      draft.biAssessment.mostImportantFinding.includes(
        '3 rewards were claimed across 1 anonymous browser session, with 3 completed redemptions in store so far, including 2 same-browser repeat redemptions'
      )
    );
    assert.ok(
      html.includes(
        '3 rewards were claimed across 1 anonymous browser session, with 3 completed redemptions in store so far, including 2 same-browser repeat redemptions'
      )
    );

    // Also verify high-volume weak-redemption pattern (opp_weak_redemption) does NOT say "100 customers claimed"
    const highVolFin = computeCampaignFinancialSummary({
      transactions: Array.from({ length: 10 }, (_, idx) => ({
        id: `tx-hv-${idx}`,
        status: 'completed' as const,
        subtotalCents: 5000,
        discountCents: 500,
        netPaidCents: 4500,
        physicalCogsCents: 0,
        partySize: 1,
        customerType: 'unknown' as const,
        linkedPriorVisitTxId: null,
        sessionId: `s-${idx % 4}`,
      })),
      reversals: [],
      assumptions: {
        incrementalityBps: 6000,
        contributionMarginBps: 6500,
        campaignFeeCents: 49900,
        additionalMerchantExpensesCents: 0,
      },
    });
    const highVolBi = generateDeterministicCampaignAssessment({
      merchantName: 'High Volume Test',
      campaignName: 'Weak Follow-Through',
      campaignStatus: 'active',
      businessObjective: 'increase_slow_period_traffic',
      viewsCount: 200,
      uniqueParticipants: 40,
      rewardsIssued: 100,
      rewardsRedeemed: 10,
      rewardsExpired: 0,
      rewardsCancelled: 0,
      outstandingEligibleRewards: 90,
      remainingIssuanceCapacity: 50,
      maxRemainingExposureCents: 25000,
      budgetWarningReached: false,
      financials: highVolFin,
      loyalty: {
        loyaltyMode: 'none',
        invitations: 0,
        accepted: 0,
        declined: 0,
        existingMembers: 0,
        eligibleNonMembers: 0,
        eligibleEnrollmentRatePercent: null,
        overallInvitationConversionPercent: null,
        conversionRatePercent: null,
        sameBrowserRepeatRedemptionsCount: 0,
        sameBrowserRepeatRevenueCents: 0,
        verifiedLinkedRepeatTrackingAvailable: false,
      },
      rewards: [],
      timingBuckets: [],
    });
    const weakOpp = highVolBi.potentialOpportunities.find((o) => o.id === 'opp_weak_redemption');
    assert.ok(weakOpp, 'Expected opp_weak_redemption finding');
    assert.ok(!/customers?\s+claimed/i.test(weakOpp.detail));
    assert.ok(
      weakOpp.detail.includes('100 rewards were claimed online (across 40 anonymous browser sessions)')
    );
  } finally {
    await db.close();
  }
});

test('AUD-012 (DB behavioral): createCampaignReportDraft resolves mixed ISO+bare-date and date-only periods in merchant local timezone and rejects genuinely inverted mixed ranges', async () => {
  const { db, adapter } = await createAuditedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_aud12_op', 'aud12@baratrust.com', 'Audit 12 Op', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
         VALUES ('aud12-lounge', 'AUD12 Lounge', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
         VALUES ($1, 'Main', '1 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'aud12-camp', 'AUD12 Mixed Period', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-12-01T05:00:00Z', '2027-01-31T04:59:59Z', 50000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds)
       VALUES ($1, $2, '$10 Off', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 0)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, badge_label, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, distribution_weight, max_inventory, terms_json, is_active)
       VALUES ($1, $2, 'A12', '$10 Off $55+', 'Sub', '$10 OFF', true, 1000, 1000, 0, 5500, 100, 50, '["Min $55"]'::jsonb, true)`,
      [c.id, m.id]
    );

    // Seed 3 distinct visits around Dec 29 EST:
    // Visit 1: Dec 29 10:00 AM EST (15:00Z) -> before 3:00 PM EST mixed start
    // Visit 2: Dec 29 11:26 PM EST (Dec 30 04:26:55Z) -> inside 3:00 PM..11:59:59 PM EST
    // Visit 3: Dec 30 01:00 AM EST (Dec 30 06:00Z) -> after Dec 29 local end
    const visits = [
      { tag: 'v1', iss: '2026-12-29T14:00:00.000Z', red: '2026-12-29T15:00:00.000Z' },
      { tag: 'v2', iss: '2026-12-29T21:00:00.000Z', red: '2026-12-30T04:26:55.000Z' },
      { tag: 'v3', iss: '2026-12-30T05:30:00.000Z', red: '2026-12-30T06:00:00.000Z' },
    ];
    for (const v of visits) {
      const iss = await issueServerReward(adapter, {
        merchantSlug: 'aud12-lounge',
        campaignSlug: 'aud12-camp',
        sessionTokenHash: hashBridgeToken(`aud12-${v.tag}`),
        now: new Date(v.iss),
      });
      assert.equal(iss.ok, true);
      if (!iss.ok) return;
      const red = await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId: m.id,
        locationId: l.id,
        campaignId: c.id,
        issuedRewardId: iss.reward.issuedRewardId,
        redeemedByUserId: admin.id,
        idempotencyKey: `aud12-${v.tag}`,
        subtotalCents: 6500,
        now: new Date(v.red),
      });
      assert.equal(red.ok, true);
    }

    // 1. Valid mixed range: Start 2026-12-29T15:00:00-05:00, End 2026-12-29 (America/Kentucky/Louisville)
    // Must succeed, include strictly Visit 2 (11:26 PM EST), store exact UTC bounds, and render Dec 29, 2026 – Dec 29, 2026
    const mixedDraft = await createCampaignReportDraft(adapter, admin.id, {
      merchantId: m.id,
      campaignId: c.id,
      reportingPeriodStartIso: '2026-12-29T15:00:00-05:00',
      reportingPeriodEndIso: '2026-12-29',
      isFictionalTestData: true,
      now: new Date('2026-12-31T15:00:00.000Z'),
    });
    assert.equal(mixedDraft.reportingPeriodStartIso, '2026-12-29T20:00:00.000Z');
    assert.equal(mixedDraft.reportingPeriodEndIso, '2026-12-30T04:59:59.999Z');
    assert.equal(mixedDraft.frozenSnapshot.financials.recorded.completedTransactionCount, 1);
    assert.equal(mixedDraft.frozenSnapshot.financials.recorded.actualNetPaidCents, 5500);
    const mixedHtml = renderMerchantReportHtml(mixedDraft);
    assert.ok(mixedHtml.includes('Dec 29, 2026 – Dec 29, 2026'));

    // 2. Valid same-day date-only range: Start 2026-12-29, End 2026-12-29
    // Must include Visit 1 (10 AM EST) + Visit 2 (11:26 PM EST), exclude Visit 3 (Dec 30 1 AM EST), and render Dec 29, 2026 – Dec 29, 2026 (NOT Dec 28!)
    const dateOnlyDraft = await createCampaignReportDraft(adapter, admin.id, {
      merchantId: m.id,
      campaignId: c.id,
      reportingPeriodStartIso: '2026-12-29',
      reportingPeriodEndIso: '2026-12-29',
      isFictionalTestData: true,
      now: new Date('2026-12-31T15:00:00.000Z'),
    });
    assert.equal(dateOnlyDraft.reportingPeriodStartIso, '2026-12-29T05:00:00.000Z');
    assert.equal(dateOnlyDraft.reportingPeriodEndIso, '2026-12-30T04:59:59.999Z');
    assert.equal(dateOnlyDraft.frozenSnapshot.financials.recorded.completedTransactionCount, 2);
    assert.equal(dateOnlyDraft.frozenSnapshot.financials.recorded.actualNetPaidCents, 11000);
    const dateOnlyHtml = renderMerchantReportHtml(dateOnlyDraft);
    assert.ok(dateOnlyHtml.includes('Dec 29, 2026 – Dec 29, 2026'));

    // 3. Genuinely inverted mixed ranges (both directions) and inverted date-only range remain rejected
    await assert.rejects(
      () =>
        createCampaignReportDraft(adapter, admin.id, {
          merchantId: m.id,
          campaignId: c.id,
          reportingPeriodStartIso: '2026-12-30T00:00:00-05:00',
          reportingPeriodEndIso: '2026-12-29',
          now: new Date('2026-12-31T15:00:00.000Z'),
        }),
      /Reporting period end date cannot be earlier than start date/
    );
    await assert.rejects(
      () =>
        createCampaignReportDraft(adapter, admin.id, {
          merchantId: m.id,
          campaignId: c.id,
          reportingPeriodStartIso: '2026-12-29',
          reportingPeriodEndIso: '2026-12-29T04:00:00Z',
          now: new Date('2026-12-31T15:00:00.000Z'),
        }),
      /Reporting period end date cannot be earlier than start date/
    );
    await assert.rejects(
      () =>
        createCampaignReportDraft(adapter, admin.id, {
          merchantId: m.id,
          campaignId: c.id,
          reportingPeriodStartIso: '2026-12-30',
          reportingPeriodEndIso: '2026-12-29',
          now: new Date('2026-12-31T15:00:00.000Z'),
        }),
      /Reporting period end date cannot be earlier than start date/
    );
  } finally {
    await db.close();
  }
});
