import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import { authorizeBridgeOperation, type BridgeAuthPrincipal } from '../src/lib/bridge/auth';
import { computeCampaignFinancialSummary } from '../src/lib/bridge/financials';
import { generateDeterministicCampaignAssessment } from '../src/lib/bridge/intelligence';
import { renderMerchantReportHtml } from '../src/lib/bridge/report-pdf';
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

test('Phase 3F.9.5 Rounding Precision: $65/$10/$499 campaign retains full precision before final rounding (1,204.73%, not 1,204.74%) identically across Financials, BI, and HTML Report', () => {
  const fin = computeCampaignFinancialSummary({
    transactions: [
      {
        id: 'tx-65-1',
        subtotalCents: 6500,
        discountCents: 1000,
        netPaidCents: 5500,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 2,
        customerType: 'new',
        linkedPriorVisitTxId: null,
      },
    ],
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
    },
  });

  // Exact math: 50900 / 0.65 = 78307.692307... cents ($783.08 displayed)
  // Exact break-even share: (78307.692307... / 6500) * 100 = 1204.733727...% -> 1204.73%
  assert.equal(fin.activeModel.totalCampaignCostCents, 50900);
  assert.equal(fin.activeModel.breakEvenIncrementalRevenueCents, 78308);
  assert.equal(fin.activeModel.breakEvenIncrementalityPercent, 1204.73);
  assert.equal(fin.scenarios.scenarioA.breakEvenIncrementalityPercent, 1204.73);
  assert.equal(fin.scenarios.scenarioB.breakEvenIncrementalityPercent, 1204.73);
  assert.equal(fin.scenarios.scenarioC.breakEvenIncrementalityPercent, 1204.73);

  const bi = generateDeterministicCampaignAssessment(
    {
      campaignName: 'Precision Test Offer',
      merchantName: 'Riverview Test Lounge',
      campaignStatus: 'active',
      businessObjective: 'increase_slow_period_traffic',
      viewsCount: null,
      uniqueParticipants: 1,
      rewardsIssued: 1,
      rewardsRedeemed: 1,
      rewardsExpired: 0,
      rewardsCancelled: 0,
      outstandingEligibleRewards: 0,
      remainingIssuanceCapacity: 19,
      maxRemainingExposureCents: 19000,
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
      },
    },
    new Date('2026-12-29T18:00:00.000Z')
  );

  const biText = bi.commercialAssumptionsAndEstimates.map((i) => i.detail).join('\n');
  assert.ok(biText.includes('1204.73%'));
  assert.ok(!biText.includes('1204.74%'));

  const html = renderMerchantReportHtml({
    id: 'rep-round-1',
    merchantId: '11111111-1111-4111-8111-111111111111',
    campaignId: '22222222-2222-4222-8222-222222222222',
    versionNumber: 1,
    status: 'approved',
    reportingPeriodStartIso: '2026-12-01T00:00:00.000Z',
    reportingPeriodEndIso: '2026-12-29T23:59:59.000Z',
    isFictionalTestData: true,
    createdByName: 'BaraTrust Demo Review Team (Fictional Sample)',
    approvedByName: 'BaraTrust Demo Review Team (Fictional Sample)',
    approvedAtIso: '2026-12-29T18:00:00.000Z',
    createdAtIso: '2026-12-29T18:00:00.000Z',
    updatedAtIso: '2026-12-29T18:00:00.000Z',
    frozenSnapshot: {
      generatedAtIso: '2026-12-29T18:00:00.000Z',
      merchant: {
        id: '11111111-1111-4111-8111-111111111111',
        slug: 'riverview-test',
        businessName: 'Riverview Test Lounge',
        industryLabel: 'Hospitality',
        tagline: 'Test',
        primaryColor: '#143B2E',
        accentColor: '#D97706',
        status: 'active',
      },
      scope: {
        mode: 'single_campaign',
        campaignId: '22222222-2222-4222-8222-222222222222',
        campaignName: 'Precision Test Offer',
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
        uniqueParticipantsLimitationNote: 'Estimated',
        rewardsIssued: 1,
        rewardsRedeemed: 1,
        rewardsReversed: 0,
        rewardsExpired: 0,
        rewardsCancelled: 0,
        outstandingEligibleRewards: 0,
        redemptionRatePercent: 100,
        completedVisitRatePercent: 100,
      },
      financials: fin,
      inventory: {
        configuredTotalCap: 20,
        campaignIssuanceCap: 20,
        totalIssued: 1,
        totalRedeemed: 1,
        totalExpired: 0,
        totalCancelled: 0,
        totalOutstandingEligible: 0,
        remainingIssuanceCapacity: 19,
        maxPromotionalExposureCents: 20000,
        committedExposureCents: 1000,
        outstandingPotentialLiabilityCents: 0,
        maxRemainingExposureCents: 19000,
        budgetWarningThresholdBps: 8000,
        budgetUtilizationPercent: 5,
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
        identityLimitationNote: 'Anonymous',
      },
      weekStartConvention: 'ISO-8601 Monday–Sunday',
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
  });

  assert.ok(html.includes('1204.73%'));
  assert.ok(!html.includes('1204.74%'));
});

test('Phase 3F.9.5 Location Isolation (DB behavioral): Location-restricted staff cannot access another location of the same merchant across dashboards, reports, lookup/redemption, reversals, campaigns, and staff management, while merchant-wide owners & operators retain full access', async () => {
  const { db, adapter } = await setupPglite();
  try {
    const adminId = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_op_3f95', 'op3f95@baratrust.com', 'Todd Operator', true)
         RETURNING id`
      )
    ).rows[0].id;

    // Create synthetic 2-location merchant (Location A = Northside, Location B = Southside)
    const m = await createMerchantWithLocation(adapter, adminId, {
      slug: 'multi-loc-bistro-3f95',
      businessName: 'Multi-Loc Bistro',
      industryLabel: 'Restaurant',
      tagline: 'Two Neighborhoods',
      logoUrl: '',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: '',
      initialLocation: {
        name: 'Northside (Loc A)',
        addressLine: '100 North Ave',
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
        addressLine: '200 South Ave',
        city: 'Louisville',
        state: 'KY',
        postalCode: '40208',
        businessTimezone: 'America/Kentucky/Louisville',
      })
    ).id;

    const makeCamp = async (locId: string, slug: string, name: string, prefix: string) =>
      createGuidedCampaign(adapter, adminId, {
        merchantId: m.merchantId,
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
        subheadline: 'Test',
        ctaLabel: 'Claim',
        termsSummary: 'Terms',
        rewardExpiryDays: 7,
        participationPolicy: 'rolling_24h',
        cooldownSeconds: 86400,
        allowMultipleOutstanding: false,
        campaignIssuanceCap: 10,
        maxPromotionalExposureCents: 10000,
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
            minSpendCents: 5000,
            distributionWeight: 100,
            maxInventory: 10,
            terms: ['Min $50'],
          },
        ],
        activateImmediately: true,
      });

    const campA = await makeCamp(locA, 'northside-offer', 'Northside Campaign', 'NR');
    const campB = await makeCamp(locB, 'southside-offer', 'Southside Campaign', 'SO');

    const now = new Date('2026-06-15T18:00:00.000Z');
    // Issue & redeem 1 reward at Loc A ($60 gross / $50 net) and 1 reward at Loc B ($80 gross / $70 net)
    const issA = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    const issB = await issueServerReward(adapter, {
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
    assert.ok(issA.ok && issB.ok && issB2.ok);
    if (!issA.ok || !issB.ok || !issB2.ok) return;

    const txA = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: issA.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'loc-a-tx-1',
      subtotalCents: 6000,
      now,
    });
    const txB = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locB,
      campaignId: campB.campaignId,
      issuedRewardId: issB.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'loc-b-tx-1',
      subtotalCents: 8000,
      now,
    });
    assert.ok(txA.ok && txB.ok);
    if (!txA.ok || !txB.ok) return;

    // Create & approve Report A (Loc A) and Report B (Loc B)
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

    // Staff members: Owner Wide (null), Manager Loc A (locA), Owner Loc A (locA), Staff Loc A (locA), Staff Loc B (locB)
    const ownerWideMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'owner-wide@multiloc.example',
      displayName: 'Wide Owner',
      role: 'merchant_owner',
      locationId: null,
    });
    const mgrLocAMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'mgr-a@multiloc.example',
      displayName: 'Northside Manager',
      role: 'merchant_manager',
      locationId: locA,
    });
    const staffLocAMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'staff-a@multiloc.example',
      displayName: 'Northside Cashier',
      role: 'merchant_employee',
      locationId: locA,
    });
    const staffLocBMem = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: m.merchantId,
      action: 'upsert_member',
      email: 'staff-b@multiloc.example',
      displayName: 'Southside Cashier',
      role: 'merchant_employee',
      locationId: locB,
    });

    // Verify DB UNIQUE (merchant_id, user_id) constraint is enforced
    await assert.rejects(
      () =>
        db.query(
          `INSERT INTO bridge_staff_memberships (merchant_id, location_id, user_id, role, is_active)
           VALUES ($1, $2, $3, 'merchant_employee', true)`,
          [m.merchantId, locB, mgrLocAMem.userId]
        ),
      /unique|duplicate/i
    );

    const mgrLocAPrincipal: BridgeAuthPrincipal = {
      clerkUserId: 'clerk_mgr_a',
      email: 'mgr-a@multiloc.example',
      displayName: 'Northside Manager',
      isBaratrustAdmin: false,
      memberships: [
        {
          id: mgrLocAMem.membershipId,
          merchantId: m.merchantId,
          locationId: locA,
          userId: mgrLocAMem.userId!,
          role: 'merchant_manager',
          isActive: true,
          revokedAt: null,
        },
      ],
    };

    const ownerWidePrincipal: BridgeAuthPrincipal = {
      clerkUserId: 'clerk_owner_wide',
      email: 'owner-wide@multiloc.example',
      displayName: 'Wide Owner',
      isBaratrustAdmin: false,
      memberships: [
        {
          id: ownerWideMem.membershipId,
          merchantId: m.merchantId,
          locationId: null,
          userId: ownerWideMem.userId!,
          role: 'merchant_owner',
          isActive: true,
          revokedAt: null,
        },
      ],
    };

    // 1. Omitted locationId NEVER grants merchant-wide access to location-restricted manager
    const mgrAuthOmitted = authorizeBridgeOperation({
      principal: mgrLocAPrincipal,
      permission: 'report:view_financials',
      targetMerchantId: m.merchantId,
    });
    assert.equal(mgrAuthOmitted.allowed, true);
    if (!mgrAuthOmitted.allowed) return;
    assert.equal(mgrAuthOmitted.scopedLocationId, locA);

    // Explicit Loc B request is denied 403
    const mgrAuthLocB = authorizeBridgeOperation({
      principal: mgrLocAPrincipal,
      permission: 'report:view_financials',
      targetMerchantId: m.merchantId,
      targetLocationId: locB,
    });
    assert.equal(mgrAuthLocB.allowed, false);
    if (!mgrAuthLocB.allowed) {
      assert.equal(mgrAuthLocB.httpStatus, 403);
      assert.equal(mgrAuthLocB.reason, 'cross_location_denied');
    }

    // Merchant-wide owner receives scopedLocationId === null and sees BOTH locations
    const ownerAuthOmitted = authorizeBridgeOperation({
      principal: ownerWidePrincipal,
      permission: 'report:view_financials',
      targetMerchantId: m.merchantId,
    });
    assert.equal(ownerAuthOmitted.allowed, true);
    if (!ownerAuthOmitted.allowed) return;
    assert.equal(ownerAuthOmitted.scopedLocationId, null);

    // 2. Dashboard, financials, inventory & exposure strictly scoped to Loc A vs merchant-wide
    const dashLocA = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: mgrAuthOmitted.scopedLocationId,
      now,
    });
    assert.ok(dashLocA);
    assert.equal(dashLocA.availableCampaigns.length, 1);
    assert.equal(dashLocA.availableCampaigns[0].id, campA.campaignId);
    assert.equal(dashLocA.financials.recorded.preDiscountSubtotalCents, 6000);
    assert.equal(dashLocA.financials.recorded.actualNetPaidCents, 5000);
    assert.equal(dashLocA.financials.activeModel.assumptions.campaignFeeCents, 49900);
    assert.equal(dashLocA.inventory.totalIssued, 1);

    const campBScopeCheck = await checkCampaignLocationScope(adapter, {
      merchantId: m.merchantId,
      campaignId: campB.campaignId,
      scopedLocationId: mgrAuthOmitted.scopedLocationId,
    });
    assert.equal(campBScopeCheck, 'forbidden_location');

    const dashWide = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: ownerAuthOmitted.scopedLocationId,
      now,
    });
    assert.ok(dashWide);
    assert.equal(dashWide.availableCampaigns.length, 2);
    assert.equal(dashWide.financials.recorded.preDiscountSubtotalCents, 14000); // $60 + $80
    assert.equal(dashWide.financials.recorded.actualNetPaidCents, 12000); // $50 + $70
    assert.equal(dashWide.financials.activeModel.assumptions.campaignFeeCents, 99800); // 2 x $499

    // 3. Reports list & PDF/HTML report authorization strictly isolate Loc B from Loc A manager
    const reportsLocA = await listCampaignReportsForMerchant(adapter, m.merchantId, {
      locationId: mgrAuthOmitted.scopedLocationId,
      includeDrafts: false,
    });
    assert.equal(reportsLocA.length, 1);
    assert.equal(reportsLocA[0].id, repA.id);

    const loadedRepB = await loadStoredCampaignReport(adapter, repB.id, null);
    assert.ok(loadedRepB);
    assert.equal(loadedRepB.campaignLocationId, locB);
    const mgrPdfRepB = authorizeBridgeOperation({
      principal: mgrLocAPrincipal,
      permission: 'report:view_financials',
      targetMerchantId: loadedRepB.merchantId,
      targetLocationId: loadedRepB.campaignLocationId ?? undefined,
    });
    assert.equal(mgrPdfRepB.allowed, false);
    if (!mgrPdfRepB.allowed) {
      assert.equal(mgrPdfRepB.httpStatus, 403);
      assert.equal(mgrPdfRepB.reason, 'cross_location_denied');
    }
    const ownerPdfRepB = authorizeBridgeOperation({
      principal: ownerWidePrincipal,
      permission: 'report:view_financials',
      targetMerchantId: loadedRepB.merchantId,
      targetLocationId: loadedRepB.campaignLocationId ?? undefined,
    });
    assert.equal(ownerPdfRepB.allowed, true);

    // 4. Lookup, redemption & recent history isolate Loc B from Loc A staff
    const lookupBAsLocA = await lookupRewardForMerchant(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      parsedInput: { kind: 'manual_code', manualCode: issB2.reward.manualCode },
      now,
    });
    assert.equal(lookupBAsLocA.canRedeem, false);
    assert.equal(lookupBAsLocA.statusCode, 'wrong_location');

    const redeemBAsLocA = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campB.campaignId,
      issuedRewardId: issB2.reward.issuedRewardId,
      redeemedByUserId: mgrLocAMem.userId!,
      idempotencyKey: 'cross-loc-redeem-attempt-1',
      subtotalCents: 6000,
      now,
    });
    assert.equal(redeemBAsLocA.ok, false);
    if (!redeemBAsLocA.ok) {
      assert.equal(redeemBAsLocA.reason, 'wrong_location');
    }

    const recentLocA = await listRecentMerchantRedemptions(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
    });
    assert.equal(recentLocA.length, 1);
    assert.equal(recentLocA[0].transactionId, txA.transactionId);

    // 5. Voids & refunds block cross-location reversal while permitting own-location reversal
    await assert.rejects(
      () =>
        recordTransactionReversal(adapter, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          transactionId: txB.transactionId,
          reversalType: 'void_recoverable',
          reason: 'Unauthorized cross-location void',
          actorUserId: mgrLocAMem.userId!,
          actorRole: 'merchant_manager',
          idempotencyKey: 'cross-loc-void-1',
        }),
      BridgeAuthorizationError
    );
    const txBStatusAfter = (
      await db.query<{ status: string }>(`SELECT status FROM bridge_transactions WHERE id = $1`, [
        txB.transactionId,
      ])
    ).rows[0].status;
    assert.equal(txBStatusAfter, 'completed');

    // Own-location reversal succeeds
    const revA = await recordTransactionReversal(adapter, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      transactionId: txA.transactionId,
      reversalType: 'void_recoverable',
      reason: 'Legitimate Loc A void',
      actorUserId: mgrLocAMem.userId!,
      actorRole: 'merchant_manager',
      idempotencyKey: 'own-loc-void-1',
    });
    assert.equal(revA.newStatus, 'voided');

    // 6. Campaign pause/resume blocks Loc B while permitting Loc A
    await assert.rejects(
      () =>
        transitionCampaignLifecycle(adapter, mgrLocAMem.userId!, {
          campaignId: campB.campaignId,
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'pause',
        }),
      BridgeAuthorizationError
    );
    const pausedA = await transitionCampaignLifecycle(adapter, mgrLocAMem.userId!, {
      campaignId: campA.campaignId,
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'pause',
    });
    assert.equal(pausedA.status, 'paused');

    // 7. Staff management blocks location-restricted account from modifying Loc B or escalating to merchant_owner
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, mgrLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'revoke_member',
          membershipId: staffLocBMem.membershipId,
        }),
      BridgeAuthorizationError
    );
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, mgrLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'new-locb@multiloc.example',
          displayName: 'Unauthorized Loc B Staff',
          role: 'merchant_employee',
          locationId: locB,
        }),
      BridgeAuthorizationError
    );
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, mgrLocAMem.userId!, {
          merchantId: m.merchantId,
          scopedLocationId: locA,
          action: 'upsert_member',
          email: 'owner-wide@multiloc.example',
          displayName: 'Overwrite Wide Owner',
          role: 'merchant_employee',
          locationId: locA,
        }),
      BridgeAuthorizationError
    );
    // Legitimate own-location staff revoke succeeds
    const revokedA = await manageMerchantStaffAccess(adapter, ownerWideMem.userId!, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      action: 'revoke_member',
      membershipId: staffLocAMem.membershipId,
    });
    assert.equal(revokedA.isActive, false);
  } finally {
    await db.close();
  }
});
