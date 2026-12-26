import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildBreakEvenCeilingExplanation,
  computeCampaignFinancialSummary,
  formatMoneyCents,
} from '../src/lib/bridge/financials';
import { generateDeterministicCampaignAssessment } from '../src/lib/bridge/intelligence';
import { renderMerchantReportHtml } from '../src/lib/bridge/report-pdf';
import {
  buildManualCodePlaceholder,
  formatPluralCount,
  resolveBridgeRuntimeEnvironment,
} from '../src/lib/bridge/runtime-environment';
import type { MerchantDashboardAnalyticsPayload } from '../src/lib/bridge/analytics-ledger';

function makeMinimalSnapshot(
  financials: ReturnType<typeof computeCampaignFinancialSummary>,
  overrides?: {
    uniqueParticipants?: number;
    rewardsIssued?: number;
    rewardsRedeemed?: number;
    viewsCount?: number;
  }
): MerchantDashboardAnalyticsPayload {
  const completed = financials.recorded.completedTransactionCount;
  const uniqueParticipants = overrides?.uniqueParticipants ?? Math.max(1, completed);
  const rewardsIssued = overrides?.rewardsIssued ?? Math.max(1, completed);
  const rewardsRedeemed = overrides?.rewardsRedeemed ?? completed;
  const viewsCount = overrides?.viewsCount ?? 12;

  const bi = generateDeterministicCampaignAssessment({
    campaignName: 'QA Offer One',
    merchantName: 'Synthetic Bistro',
    campaignStatus: 'active',
    businessObjective: 'increase_slow_period_traffic',
    viewsCount,
    uniqueParticipants,
    rewardsIssued,
    rewardsRedeemed,
    rewardsExpired: 0,
    rewardsCancelled: 0,
    outstandingEligibleRewards: Math.max(0, rewardsIssued - rewardsRedeemed),
    remainingIssuanceCapacity: 18,
    maxRemainingExposureCents: 18000,
    budgetWarningReached: false,
    financials,
    rewards: [
      {
        rewardDefinitionId: 'def-1',
        title: '$10 Off $55+',
        isPriceDiscount: true,
        maxInventory: 20,
        issuedCount: rewardsIssued,
        redeemedCount: rewardsRedeemed,
        remainingInventory: 20 - rewardsIssued,
        actualPhysicalCostCents: 0,
        actualDiscountCents: financials.recorded.customerBillDiscountsCents,
        associatedNetPaidCents: financials.recorded.actualNetPaidCents,
        minSpendCents: 5500,
      },
    ],
    timingBuckets: [
      {
        label: 'Thu 5pm',
        redemptionCount: completed,
        netPaidCents: financials.recorded.actualNetPaidCents,
      },
    ],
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
    minRedemptionsReviewGuideline: 1,
  });

  return {
    generatedAtIso: '2026-12-25T23:00:00.000Z',
    merchant: {
      id: 'm-1',
      slug: 'synthetic-bistro',
      businessName: 'Synthetic Bistro',
      industryLabel: 'Dining',
      tagline: 'Synthetic',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      status: 'active',
    },
    scope: {
      mode: 'merchant_wide',
      campaignId: null,
      campaignName: 'All Campaigns (Merchant-Wide Summary)',
      campaignStatus: 'merchant_summary',
      businessObjective: 'increase_slow_period_traffic',
      businessTimezone: 'America/Kentucky/Louisville',
      dateFromIso: null,
      dateToIso: null,
      datasetScope: 'all',
      existingRewardPolicyOnStop: 'honor_issued_valid',
    },
    availableCampaigns: [
      {
        id: 'c-1',
        slug: 'offer-1',
        name: 'Offer 1',
        status: 'active',
        experienceTemplate: 'guaranteed-offer',
        businessObjective: 'increase_slow_period_traffic',
        startsAtIso: '2026-01-01T00:00:00.000Z',
        endsAtIso: '2027-01-01T00:00:00.000Z',
      },
    ],
    funnel: {
      campaignViews: viewsCount,
      campaignViewsAvailable: true,
      uniqueParticipants,
      uniqueParticipantsLimitationNote: 'Anonymous session estimate.',
      rewardsIssued,
      rewardsRedeemed,
      rewardsReversed: 0,
      rewardsExpired: 0,
      rewardsCancelled: 0,
      outstandingEligibleRewards: Math.max(0, rewardsIssued - rewardsRedeemed),
      redemptionRatePercent:
        rewardsIssued > 0 ? Math.round((rewardsRedeemed / rewardsIssued) * 1000) / 10 : null,
      completedVisitRatePercent:
        rewardsIssued > 0 ? Math.round((completed / rewardsIssued) * 1000) / 10 : null,
    },
    financials,
    inventory: {
      configuredTotalCap: 20,
      campaignIssuanceCap: 20,
      totalIssued: rewardsIssued,
      totalRedeemed: rewardsRedeemed,
      totalExpired: 0,
      totalCancelled: 0,
      totalOutstandingEligible: Math.max(0, rewardsIssued - rewardsRedeemed),
      remainingIssuanceCapacity: 20 - rewardsIssued,
      maxPromotionalExposureCents: 20000,
      committedExposureCents: rewardsIssued * 1000,
      outstandingPotentialLiabilityCents: Math.max(0, rewardsIssued - rewardsRedeemed) * 1000,
      maxRemainingExposureCents: 18000,
      budgetWarningThresholdBps: 8000,
      budgetUtilizationPercent: 10,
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
      identityLimitationNote: 'Anonymous.',
    },
    weekStartConvention: 'ISO-8601 Monday',
    dailyPerformance: [],
    weeklyPerformance: [],
    timingBuckets: [
      {
        label: 'Thu 5pm',
        weekdayIndex: 4,
        hourStart: 17,
        redemptionCount: completed,
        netPaidCents: financials.recorded.actualNetPaidCents,
      },
    ],
    recentTransactions: [],
    intelligence: bi,
    pulseContext: {},
  };
}

test('Phase 3F.5 — Exact $135 pre-discount / $115 net / $998 fee reconciliation eliminates $115 × 65% = $87.75 across Dashboard, BI, and PDF Report', () => {
  const summary = computeCampaignFinancialSummary({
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
        subtotalCents: 7000,
        discountCents: 1000,
        netPaidCents: 6000,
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
      campaignFeeCents: 99800,
      additionalMerchantExpensesCents: 0,
    },
  });

  // Independently calculated expected values
  assert.equal(summary.recorded.preDiscountSubtotalCents, 13500);
  assert.equal(summary.recorded.customerBillDiscountsCents, 2000);
  assert.equal(summary.recorded.actualNetPaidCents, 11500);
  assert.equal(summary.activeModel.totalCampaignCostCents, 101800);
  assert.equal(summary.activeModel.estimatedIncrementalRevenueCents, 8100);
  assert.equal(summary.activeModel.estimatedIncrementalContributionCents, 5265);
  assert.equal(summary.activeModel.estimatedCampaignProfitCents, -96535);
  assert.equal(summary.activeModel.estimatedRoiPercent, -94.83);

  const structural = summary.activeModel.structuralBreakEvenAnalysis!;
  assert.ok(structural);
  assert.equal(structural.modeledContributionAt100PctCents, 8775); // $135.00 × 65% = $87.75
  assert.equal(structural.modeledProfitAt100PctCents, -93025); // $87.75 - $1,018.00 = -$930.25
  assert.equal(structural.additionalQualifyingRevenueNeededAt100PctCents, 143115);
  assert.equal(structural.requiredAvgTransactionAt100PctCents, 78308);
  assert.equal(structural.estimatedVisitsRequiredAt100Pct, 30);

  const ceilingText = buildBreakEvenCeilingExplanation(summary.recorded, summary.activeModel)!;
  assert.ok(
    ceilingText.includes(
      '$135.00 in pre-discount qualifying sales ($115.00 net collected after $20.00 in customer bill discounts)'
    )
  );
  assert.ok(ceilingText.includes('$135.00 × 65% pre-promo margin = $87.75'));
  assert.ok(ceilingText.includes('$1,018.00'));
  assert.ok(ceilingText.includes('-$930.25'));
  assert.ok(!ceilingText.includes('$115.00 × 65%'));

  const snap = makeMinimalSnapshot(summary);
  const biAllText = [
    snap.intelligence.verdictSummary,
    snap.intelligence.mostImportantFinding,
    ...snap.intelligence.commercialAssumptionsAndEstimates.map((i) => i.detail),
  ].join('\n');
  assert.ok(biAllText.includes('$135.00 × 65%'));
  assert.ok(biAllText.includes('$87.75'));
  assert.ok(!biAllText.includes('$115.00 × 65%'));

  const html = renderMerchantReportHtml({
    id: 'rep-1',
    merchantId: snap.merchant.id,
    campaignId: 'c-1',
    versionNumber: 1,
    status: 'approved',
    reportingPeriodStartIso: '2026-12-01T00:00:00.000Z',
    reportingPeriodEndIso: '2026-12-25T23:59:59.000Z',
    isFictionalTestData: true,
    createdByName: 'Todd, BaraTrust',
    approvedAtIso: '2026-12-25T23:00:00.000Z',
    approvedByName: 'Todd, BaraTrust',
    createdAtIso: '2026-12-25T23:00:00.000Z',
    updatedAtIso: '2026-12-25T23:00:00.000Z',
    frozenSnapshot: snap,
    biAssessment: snap.intelligence,
    operatorCommentary: {
      executiveSummaryNote: '',
      customRecommendationsNote: '',
      merchantQuestionsNote: '',
      limitationsDisclosure: '',
    },
  });
  assert.ok(html.includes('$135.00 × 65% pre-promo margin = $87.75'));
  assert.ok(!html.includes('$115.00 × 65%'));
});

test('Phase 3F.5 — Displayed break-even equation inputs always mathematically equal calculated outputs across diverse scenarios', () => {
  const cases = [
    { sub: 13500, disc: 2000, cogs: 0, fee: 49900, marginBps: 6500 },
    { sub: 13500, disc: 2000, cogs: 0, fee: 99800, marginBps: 6500 },
    { sub: 10000, disc: 0, cogs: 400, fee: 49900, marginBps: 5000 },
    { sub: 24000, disc: 4000, cogs: 500, fee: 49900, marginBps: 4000 },
    { sub: 8550, disc: 1500, cogs: 0, fee: 49900, marginBps: 7250 },
  ];

  for (const c of cases) {
    const summary = computeCampaignFinancialSummary({
      transactions: [
        {
          id: 'tx-a',
          subtotalCents: c.sub,
          discountCents: c.disc,
          netPaidCents: c.sub - c.disc,
          physicalCogsCents: c.cogs,
          status: 'completed',
          partySize: 2,
          customerType: 'new',
        },
      ],
      reversals: [],
      assumptions: {
        incrementalityBps: 6000,
        contributionMarginBps: c.marginBps,
        campaignFeeCents: c.fee,
        additionalMerchantExpensesCents: 0,
      },
    });

    const explanation = buildBreakEvenCeilingExplanation(summary.recorded, summary.activeModel)!;
    const m = explanation.match(
      /\$([0-9,]+\.\d{2}) × ([0-9.]+)% pre-promo margin = \$([0-9,]+\.\d{2}) in gross profit contribution minus \$([0-9,]+\.\d{2}) in total promotional and campaign expenses — still a (-\$([0-9,]+\.\d{2})) modeled loss\./
    );
    assert.ok(m, `Explanation did not match exact equation format: ${explanation}`);

    const parseDollars = (s: string) => Math.round(Number(s.replace(/,/g, '')) * 100);
    const shownSalesCents = parseDollars(m![1]);
    const shownMarginPct = Number(m![2]);
    const shownContribCents = parseDollars(m![3]);
    const shownExpensesCents = parseDollars(m![4]);
    const shownLossCents = -parseDollars(m![6]);

    assert.equal(shownSalesCents, c.sub);
    assert.equal(Math.round((shownSalesCents * shownMarginPct) / 100), shownContribCents);
    assert.equal(shownExpensesCents, c.fee + c.disc + c.cogs);
    assert.equal(shownContribCents - shownExpensesCents, shownLossCents);
  }
});

test('Phase 3F.5 — Single-campaign ($499) vs aggregated two-campaign ($998) fee isolation and void/refund accounting', () => {
  const txs = [
    {
      id: 'tx-completed',
      subtotalCents: 6500,
      discountCents: 1000,
      netPaidCents: 5500,
      physicalCogsCents: 200,
      status: 'completed' as const,
      partySize: 2,
      customerType: 'new' as const,
    },
    {
      id: 'tx-voided',
      subtotalCents: 8000,
      discountCents: 1000,
      netPaidCents: 7000,
      physicalCogsCents: 200,
      status: 'voided' as const,
      partySize: 2,
      customerType: 'new' as const,
    },
    {
      id: 'tx-refunded',
      subtotalCents: 7000,
      discountCents: 1000,
      netPaidCents: 6000,
      physicalCogsCents: 300,
      status: 'refunded' as const,
      partySize: 2,
      customerType: 'returning' as const,
    },
  ];
  const revs = [
    {
      transactionId: 'tx-voided',
      reversalType: 'void_recoverable' as const,
      recoveredCogsCents: 200,
      incurredCogsCents: 0,
    },
    {
      transactionId: 'tx-refunded',
      reversalType: 'refund_cogs_incurred' as const,
      recoveredCogsCents: 0,
      incurredCogsCents: 300,
    },
  ];

  const singleCamp = computeCampaignFinancialSummary({
    transactions: txs,
    reversals: revs,
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
    },
  });
  const twoCamps = computeCampaignFinancialSummary({
    transactions: txs,
    reversals: revs,
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 99800,
      additionalMerchantExpensesCents: 0,
    },
  });

  assert.equal(singleCamp.recorded.completedTransactionCount, 1);
  assert.equal(singleCamp.recorded.voidedTransactionCount, 1);
  assert.equal(singleCamp.recorded.refundedTransactionCount, 1);
  assert.equal(singleCamp.recorded.preDiscountSubtotalCents, 6500);
  assert.equal(singleCamp.recorded.customerBillDiscountsCents, 1000);
  assert.equal(singleCamp.recorded.actualNetPaidCents, 5500);
  assert.equal(singleCamp.recorded.recordedPhysicalFulfillmentCostCents, 500);

  assert.equal(singleCamp.activeModel.totalCampaignCostCents, 51400);
  assert.equal(twoCamps.activeModel.totalCampaignCostCents, 101300);
  assert.equal(
    twoCamps.activeModel.totalCampaignCostCents - singleCamp.activeModel.totalCampaignCostCents,
    49900
  );
  assert.equal(
    singleCamp.activeModel.estimatedCampaignProfitCents -
      twoCamps.activeModel.estimatedCampaignProfitCents,
    49900
  );
  assert.equal(formatMoneyCents(singleCamp.activeModel.totalCampaignCostCents), '$514.00');
  assert.equal(formatMoneyCents(twoCamps.activeModel.totalCampaignCostCents), '$1,013.00');
});

test('Phase 3F.5 — Environment labeling differentiates local, staging, and production accurately', () => {
  const localEnv = resolveBridgeRuntimeEnvironment({});
  assert.equal(localEnv.mode, 'local');
  assert.ok(localEnv.dashboardBannerTitle.includes('Local Development'));
  assert.ok(localEnv.operatorBannerTitle.includes('Disposable PostgreSQL'));
  assert.equal(localEnv.showNonProductionDisclosure, true);

  for (const stagingSample of [
    { BRIDGE_RUNTIME_ENV: 'staging' },
    { VERCEL_ENV: 'preview' },
    { VERCEL_GIT_COMMIT_REF: 'staging/bridge-pilot' },
  ]) {
    const stg = resolveBridgeRuntimeEnvironment(stagingSample);
    assert.equal(stg.mode, 'staging');
    const combined = `${stg.dashboardBannerTitle} ${stg.dashboardBannerBody} ${stg.dashboardLoadingLabel} ${stg.operatorBannerTitle} ${stg.operatorBannerBody}`;
    assert.ok(combined.includes('Staging'));
    assert.ok(!/Local Isolated|Local Disposable|local PostgreSQL/i.test(combined));
  }

  for (const prodSample of [
    { VERCEL_ENV: 'production' },
    { BRIDGE_RUNTIME_ENV: 'production' },
    { VERCEL_ENV: 'production', BRIDGE_RUNTIME_ENV: 'staging' },
  ]) {
    const prod = resolveBridgeRuntimeEnvironment(prodSample);
    assert.equal(prod.mode, 'production');
    assert.equal(prod.showNonProductionDisclosure, false);
    const combined = `${prod.dashboardBannerTitle} ${prod.dashboardBannerBody} ${prod.dashboardLoadingLabel} ${prod.operatorBannerTitle} ${prod.operatorBannerBody}`;
    assert.ok(!/Local|Disposable|Fictional|Staging|Synthetic|Phase 3/i.test(combined));
  }
});

test('Phase 3F.5 — Singular/plural count formatting eliminates "1 sessions" and related grammar defects', () => {
  assert.equal(formatPluralCount(0, 'session'), '0 sessions');
  assert.equal(formatPluralCount(1, 'session'), '1 session');
  assert.equal(formatPluralCount(2, 'session'), '2 sessions');
  assert.equal(formatPluralCount(1, 'visit'), '1 visit');
  assert.equal(formatPluralCount(1, 'pass', 'passes'), '1 pass');
  assert.equal(formatPluralCount(2, 'pass', 'passes'), '2 passes');

  const oneSummary = computeCampaignFinancialSummary({
    transactions: [
      {
        id: 'tx-1',
        subtotalCents: 6500,
        discountCents: 1000,
        netPaidCents: 5500,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 1,
        customerType: 'new',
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
  const snap = makeMinimalSnapshot(oneSummary, {
    uniqueParticipants: 1,
    rewardsIssued: 1,
    rewardsRedeemed: 1,
    viewsCount: 1,
  });
  const allBi = [
    snap.intelligence.verdictSummary,
    snap.intelligence.mostImportantFinding,
    ...snap.intelligence.verifiedObservations.map((o) => o.detail),
    ...snap.intelligence.commercialAssumptionsAndEstimates.map((o) => o.detail),
    ...snap.intelligence.potentialOpportunities.map((o) => o.detail),
  ].join('\n');

  assert.ok(!/\b1 (sessions|visits|views|rewards|passes|customers|redemptions|guests)\b/.test(allBi));
  assert.ok(allBi.includes('1 estimated browser session'));
  assert.ok(allBi.includes('1 reward claimed'));
  assert.ok(allBi.includes('1 verified completed visit'));
});

test('Phase 3F.5 — Merchant-appropriate / neutral manual-code placeholders and removal of stale UI strings', () => {
  assert.deepEqual(buildManualCodePlaceholder('RVL'), {
    placeholder: 'RVL-XXXX-XXXX',
    example: 'RVL-7K9M-4P2W',
  });
  assert.deepEqual(buildManualCodePlaceholder(null), {
    placeholder: 'CODE-XXXX-XXXX',
    example: 'CODE-7K9M-4P2W',
  });
  assert.deepEqual(buildManualCodePlaceholder('  qaf-12 '), {
    placeholder: 'QAF12-XXXX-XXXX',
    example: 'QAF12-7K9M-4P2W',
  });

  const redeemSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/components/bridge/MerchantRedeemClient.tsx'),
    'utf8'
  );
  assert.ok(!redeemSrc.includes('FP-XXXX-XXXX'));
  assert.ok(!redeemSrc.includes('FP-7K9M-4P2W'));
  assert.ok(!redeemSrc.includes('Local Phase 3C'));

  const dashSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/components/bridge/MerchantDashboardClient.tsx'),
    'utf8'
  );
  assert.ok(!dashSrc.includes('Local Isolated Mode'));
  assert.ok(!dashSrc.includes('`${dashboard.funnel.uniqueParticipants} sessions`'));

  const opSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/components/bridge/OperatorConsoleClient.tsx'),
    'utf8'
  );
  assert.ok(!opSrc.includes('Local Disposable PostgreSQL'));
});
