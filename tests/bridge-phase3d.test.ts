import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  authorizeBridgeOperation,
  type BridgeAuthPrincipal,
} from '../src/lib/bridge/auth';
import {
  calculateOperatorCampaignEconomics,
  computeCampaignFinancialSummary,
  STANDARD_499_PACKAGE_DEFAULTS,
} from '../src/lib/bridge/financials';
import {
  buildBusinessPulseHandoffExport,
  computeLoyaltyConversionMetrics,
  loadMerchantDashboardAnalytics,
  loadOperatorConsoleOverview,
} from '../src/lib/bridge/analytics-ledger';
import {
  approveCampaignReport,
  createCampaignReportDraft,
  createGuidedCampaign,
  createMerchantWithLocation,
  duplicateCampaignAsDraft,
  loadStoredCampaignReport,
  logOperatorDeliveryTime,
  manageMerchantStaffAccess,
  recordReportPdfExportFailureAudit,
  resolveCustomerFacingReviewerName,
  transitionCampaignLifecycle,
  updateDraftReportCommentary,
  updateMerchantRecord,
} from '../src/lib/bridge/operator-service';
import {
  BridgePdfRenderError,
  generateMerchantReportPdfBuffer,
  renderMerchantReportHtml,
} from '../src/lib/bridge/report-pdf';
import { LOCAL_SYNTHETIC_IDS } from '../src/lib/bridge/local-seed';
import { seedPhase3dAcceptanceScenarios } from '../src/lib/bridge/phase3d-seed';

function createPgliteAdapter(db: PGlite): BridgeTransactionAdapter {
  return {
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
}

test('Phase 3D Financial Engine — Strict Net-Paid Accounting, Zero Discount Double-Counting, Refunds/Voids & Zero-Denominator Safety', () => {
  // 1. Worked reconciliation: 40 completed visits:
  // - 18 physical Tots ($44.00 subtotal, $0 discount, $2.50 COGS)
  // - 15 physical Tokens ($41.20 subtotal, $0 discount, $0.75 COGS)
  // - 7 bill-discount $5 Off ($50.00 subtotal, $5.00 discount, $45.00 net paid, $0.00 physical COGS)
  // Plus 1 voided recoverable ($48.00, $3.50 recovered) and 1 refunded incurred ($48.00, $3.50 incurred COGS)
  const transactions = [
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `tots-${i}`,
      subtotalCents: 4400,
      discountCents: 0,
      netPaidCents: 4400,
      physicalCogsCents: 250,
      status: 'completed' as const,
      partySize: 2,
      customerType: 'new' as const,
    })),
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `tok-${i}`,
      subtotalCents: 4120,
      discountCents: 0,
      netPaidCents: 4120,
      physicalCogsCents: 75,
      status: 'completed' as const,
      partySize: 3,
      customerType: i < 10 ? ('returning' as const) : ('unknown' as const),
      linkedPriorVisitTxId: i < 4 ? `tots-${i}` : null,
    })),
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `disc-${i}`,
      subtotalCents: 5000,
      discountCents: 500,
      netPaidCents: 4500,
      physicalCogsCents: 0, // Strictly $0 physical COGS for bill discounts!
      status: 'completed' as const,
      partySize: 2,
      customerType: 'new' as const,
    })),
    {
      id: 'void-1',
      subtotalCents: 4800,
      discountCents: 0,
      netPaidCents: 4800,
      physicalCogsCents: 350,
      status: 'voided' as const,
      partySize: 2,
      customerType: 'unknown' as const,
    },
    {
      id: 'refund-1',
      subtotalCents: 4800,
      discountCents: 0,
      netPaidCents: 4800,
      physicalCogsCents: 350,
      status: 'refunded' as const,
      partySize: 2,
      customerType: 'unknown' as const,
    },
  ];
  const reversals = [
    { transactionId: 'void-1', reversalType: 'void_recoverable' as const, recoveredCogsCents: 350, incurredCogsCents: 0 },
    { transactionId: 'refund-1', reversalType: 'refund_cogs_incurred' as const, recoveredCogsCents: 0, incurredCogsCents: 350 },
  ];

  const baseSummary = computeCampaignFinancialSummary({
    transactions,
    reversals,
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
    },
  });

  // Verify exact recorded ledger identities (zero discount double-counting!)
  assert.equal(baseSummary.recorded.completedTransactionCount, 40);
  assert.equal(baseSummary.recorded.voidedTransactionCount, 1);
  assert.equal(baseSummary.recorded.refundedTransactionCount, 1);
  assert.equal(baseSummary.recorded.preDiscountSubtotalCents, 176000); // $1,760.00
  assert.equal(baseSummary.recorded.customerBillDiscountsCents, 3500); // $35.00 shown separately
  assert.equal(baseSummary.recorded.actualNetPaidCents, 172500); // $1,725.00 net paid
  assert.equal(baseSummary.recorded.completedPhysicalFulfillmentCostCents, 5625); // 18*250 + 15*75 = $56.25
  assert.equal(baseSummary.recorded.refundedIncurredFulfillmentCostCents, 350); // $3.50 unrecoverable refund COGS
  assert.equal(baseSummary.recorded.recordedPhysicalFulfillmentCostCents, 5975); // $59.75 (NOT $59.75 + $35.00!)
  assert.equal(baseSummary.recorded.confirmedSubsequentVisitCount, 4);

  // Verify Model B Counterfactual Pre-Discount Accounting (default — prevents overstating profit on discounts!)
  // Total promo + campaign cost = $35.00 bill discounts + $59.75 physical COGS + $499.00 fee = $593.75 (each deducted ONCE!)
  assert.equal(baseSummary.scenarios.scenarioB.accountingModel, 'model_b_counterfactual_pre_discount_v2');
  assert.equal(baseSummary.scenarios.scenarioB.totalCampaignCostCents, 59375);
  assert.equal(baseSummary.scenarios.scenarioB.estimatedIncrementalRevenueCents, 105600); // 60% of $1,760 pre-discount
  assert.equal(baseSummary.scenarios.scenarioB.estimatedIncrementalContributionCents, 68640); // 65% of $1,056
  assert.equal(baseSummary.scenarios.scenarioB.discountsOnIncrementalVisitsCents, 2100); // 60% of $35
  assert.equal(baseSummary.scenarios.scenarioB.displacedFullPriceDiscountsCents, 1400); // 40% of $35
  assert.equal(baseSummary.scenarios.scenarioB.estimatedCampaignProfitCents, 9265); // +$92.65
  assert.equal(baseSummary.scenarios.scenarioA.estimatedCampaignProfitCents, -25055); // 30% -> -$250.55
  assert.equal(baseSummary.scenarios.scenarioC.estimatedCampaignProfitCents, 32145); // 80% -> +$321.45
  // Transparent legacy Model A comparison preserved cleanly alongside Model B!
  assert.equal(baseSummary.scenarios.scenarioB.modelAComparison.totalCostExcludingDiscountsCents, 55875);
  assert.equal(baseSummary.scenarios.scenarioB.modelAComparison.estimatedCampaignProfitCents, 11400); // +$114.00
  assert.equal(baseSummary.scenarios.scenarioB.modelAComparison.overstatementGapVsModelBCents, 2135); // +$21.35 gap

  // Changing modeling assumptions NEVER rewrites historical recorded totals
  const customSummary = computeCampaignFinancialSummary({
    transactions,
    reversals,
    assumptions: {
      incrementalityBps: 4500,
      contributionMarginBps: 5000,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 20000,
      overridePhysicalFulfillmentCostCents: 10000,
    },
  });
  assert.equal(customSummary.recorded.actualNetPaidCents, 172500);
  assert.equal(customSummary.recorded.recordedPhysicalFulfillmentCostCents, 5975);
  assert.equal(customSummary.activeModel.assumptions.usesFulfillmentCostOverride, true);
  assert.equal(customSummary.activeModel.totalCampaignCostCents, 83400); // $35 discounts + $100 override COGS + $499 fee + $200 extra

  // Zero-denominator safety (0 transactions, 0 costs, 0% margin)
  const zeroSummary = computeCampaignFinancialSummary({
    transactions: [],
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 0,
      campaignFeeCents: 0,
      additionalMerchantExpensesCents: 0,
    },
  });
  assert.equal(zeroSummary.activeModel.estimatedRoiPercent, null);
  assert.equal(zeroSummary.activeModel.breakEvenIncrementalRevenueCents, null);
  assert.equal(zeroSummary.activeModel.breakEvenIncrementalityPercent, null);
  assert.equal(zeroSummary.activeModel.costPerRedemptionCents, null);

  // Internal $499 Operator Economics
  const opEcon = calculateOperatorCampaignEconomics({
    campaignRevenueCents: STANDARD_499_PACKAGE_DEFAULTS.serviceFeeCents,
    paymentProcessingBps: STANDARD_499_PACKAGE_DEFAULTS.paymentProcessingBps,
    paymentProcessingFixedCents: STANDARD_499_PACKAGE_DEFAULTS.paymentProcessingFixedCents,
    allocatedInfraCents: STANDARD_499_PACKAGE_DEFAULTS.allocatedInfraCents,
    targetHourlyRateCents: STANDARD_499_PACKAGE_DEFAULTS.targetHourlyRateCents,
    targetDeliveryHoursTenths: STANDARD_499_PACKAGE_DEFAULTS.targetDeliveryHoursTenths,
    totalMinutesLogged: 275, // 4.58h
  });
  assert.equal(opEcon.internalOnly, true);
  assert.equal(opEcon.estimatedPaymentProcessingCents, 1477); // 2.9% of $499 + $0.30
  assert.equal(opEcon.netRevenueBeforeLaborCents, 46923); // $499 - $14.77 - $15.00
  assert.equal(opEcon.withinTargetHours, true);
  assert.ok((opEcon.effectiveHourlyRealizationCents ?? 0) > 10000);

  const opEconZero = calculateOperatorCampaignEconomics({
    campaignRevenueCents: 49900,
    paymentProcessingBps: 290,
    paymentProcessingFixedCents: 30,
    allocatedInfraCents: 1500,
    targetHourlyRateCents: 7500,
    targetDeliveryHoursTenths: 60,
    totalMinutesLogged: 0,
  });
  assert.equal(opEconZero.effectiveHourlyRealizationCents, null);
});

test('Phase 3D RBAC — 4-Role Matrix (Operator, Owner, Manager, Counter Staff) & Strict Tenant Isolation', () => {
  const m1 = '11111111-1111-4111-8111-111111111101';
  const m2 = '11111111-1111-4111-8111-111111111102';
  const loc1 = '22222222-2222-4222-8222-222222222201';

  const counterStaff: BridgeAuthPrincipal = {
    clerkUserId: 'clk_emp',
    email: 'emp@m1.example',
    displayName: 'Counter Staff',
    isBaratrustAdmin: false,
    memberships: [{ id: 'mem1', merchantId: m1, locationId: loc1, userId: 'u1', role: 'merchant_employee', isActive: true, revokedAt: null }],
  };
  const manager: BridgeAuthPrincipal = {
    clerkUserId: 'clk_mgr',
    email: 'mgr@m1.example',
    displayName: 'Manager',
    isBaratrustAdmin: false,
    memberships: [{ id: 'mem2', merchantId: m1, locationId: loc1, userId: 'u2', role: 'merchant_manager', isActive: true, revokedAt: null }],
  };
  const owner: BridgeAuthPrincipal = {
    clerkUserId: 'clk_own',
    email: 'own@m1.example',
    displayName: 'Owner',
    isBaratrustAdmin: false,
    memberships: [{ id: 'mem3', merchantId: m1, locationId: null, userId: 'u3', role: 'merchant_owner', isActive: true, revokedAt: null }],
  };
  const operator: BridgeAuthPrincipal = {
    clerkUserId: 'clk_op',
    email: 'todd@baratrust.com',
    displayName: 'Todd',
    isBaratrustAdmin: true,
    memberships: [],
  };

  // Counter Staff: redeem only; NEVER financials, staff management, reversals, or operator console
  assert.equal(authorizeBridgeOperation({ principal: counterStaff, permission: 'redemption:verify_and_redeem', targetMerchantId: m1, targetLocationId: loc1 }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: counterStaff, permission: 'report:view_financials', targetMerchantId: m1, targetLocationId: loc1 }).allowed, false);
  assert.equal(authorizeBridgeOperation({ principal: counterStaff, permission: 'staff:manage_own', targetMerchantId: m1 }).allowed, false);
  assert.equal(authorizeBridgeOperation({ principal: counterStaff, permission: 'transaction:reverse', targetMerchantId: m1, targetLocationId: loc1 }).allowed, false);

  // Manager: financials & pause own location, NO staff management, NO operator console, NO cross-merchant
  assert.equal(authorizeBridgeOperation({ principal: manager, permission: 'report:view_financials', targetMerchantId: m1, targetLocationId: loc1 }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: manager, permission: 'campaign:pause_own', targetMerchantId: m1, targetLocationId: loc1 }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: manager, permission: 'staff:manage_own', targetMerchantId: m1, targetLocationId: loc1 }).allowed, false);
  assert.equal(authorizeBridgeOperation({ principal: manager, permission: 'report:view_financials', targetMerchantId: m2 }).allowed, false);

  // Owner: own staff management + financials, NO report approval, NO internal economics, NO cross-merchant
  assert.equal(authorizeBridgeOperation({ principal: owner, permission: 'staff:manage_own', targetMerchantId: m1 }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: owner, permission: 'report:view_financials', targetMerchantId: m1 }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: owner, permission: 'report:approve_human_review', targetMerchantId: m1 }).allowed, false);
  assert.equal(authorizeBridgeOperation({ principal: owner, permission: 'operator:view_internal_economics', targetMerchantId: m1 }).allowed, false);
  assert.equal(authorizeBridgeOperation({ principal: owner, permission: 'report:view_financials', targetMerchantId: m2 }).allowed, false);

  // Operator: full authorized access
  assert.equal(authorizeBridgeOperation({ principal: operator, permission: 'merchant:manage_all' }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: operator, permission: 'report:approve_human_review' }).allowed, true);
  assert.equal(authorizeBridgeOperation({ principal: operator, permission: 'operator:view_internal_economics' }).allowed, true);
});

test('Phase 3D Local PostgreSQL — Migration 0006, 3-Merchant 9-Scenario Acceptance Seed, BI, Guided Wizard, Report Snapshot Immutability, PDF & Rollback', async () => {
  const db = new PGlite();
  try {
    const up0004 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0004_bridge_production_foundation.sql'), 'utf8');
    const up0005 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0005_bridge_phase3c_issuance_redemption.sql'), 'utf8');
    const up0006 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0006_bridge_phase3d_operations_bi.sql'), 'utf8');
    const down0006 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0006_bridge_phase3d_operations_bi_rollback.sql'), 'utf8');

    await db.exec(up0004);
    await db.exec(up0005);
    await db.exec(up0006);

    const adapter = createPgliteAdapter(db);
    const seedRes = await seedPhase3dAcceptanceScenarios(adapter);
    assert.equal(seedRes.merchants, 3);
    assert.equal(seedRes.campaigns, 8);
    assert.equal(seedRes.approvedSampleReportIds.length, 3);

    const IDS = LOCAL_SYNTHETIC_IDS;

    // 1. Lantern Lane Profitable Campaign + Loyalty vs Repeat Customer Separation
    const llDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.lanternLane,
      campaignId: IDS.campaigns.lanternWednesday,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(llDash);
    assert.equal(llDash.financials.recorded.completedTransactionCount, 40);
    assert.equal(llDash.financials.recorded.preDiscountSubtotalCents, 176000);
    assert.equal(llDash.financials.recorded.customerBillDiscountsCents, 3500);
    assert.equal(llDash.financials.recorded.actualNetPaidCents, 172500);
    assert.equal(llDash.financials.recorded.recordedPhysicalFulfillmentCostCents, 5625);
    assert.ok(llDash.financials.scenarios.scenarioB.estimatedCampaignProfitCents > 0);
    assert.equal(llDash.loyalty.accepted, 22);
    assert.equal(llDash.loyalty.firstTimeVisitorsEnrolled, 22);
    assert.equal(llDash.financials.recorded.returningCustomerCount, 12); // Never inflated by 22 loyalty enrollees!
    assert.equal(llDash.loyalty.confirmedSubsequentVisitsCount, 6);
    // Strict guard: zero operator internal economics keys in merchant dashboard payload!
    assert.equal(JSON.stringify(llDash).includes('effectiveHourlyRealizationCents'), false);

    // 2. Lantern Lane Completed Refunds & Voids Campaign
    const llRefDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.lanternLane,
      campaignId: IDS.campaigns.lanternRefundsCompleted,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(llRefDash);
    assert.equal(llRefDash.financials.recorded.completedTransactionCount, 8);
    assert.equal(llRefDash.financials.recorded.voidedTransactionCount, 1);
    assert.equal(llRefDash.financials.recorded.refundedTransactionCount, 1);
    assert.equal(llRefDash.financials.recorded.voidedRecoveredFulfillmentCostCents, 350);
    assert.equal(llRefDash.financials.recorded.refundedIncurredFulfillmentCostCents, 350);
    assert.equal(llRefDash.financials.recorded.recordedPhysicalFulfillmentCostCents, 8 * 350 + 350);

    // 3. Fairway Pines Underperforming Campaign (80% returning + $150 ad spend -> Discontinue/Redesign verdict!)
    const fpDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.fairwayPines,
      campaignId: IDS.campaigns.fairwayTuesday,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(fpDash);
    assert.ok(fpDash.financials.scenarios.scenarioB.estimatedCampaignProfitCents < 0);
    assert.equal(fpDash.intelligence.verdict, 'discontinue_or_redesign');

    // 4. Fairway Pines Exhausted Inventory Campaign
    const fpExDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.fairwayPines,
      campaignId: IDS.campaigns.fairwayExhausted,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(fpExDash);
    assert.equal(fpExDash.inventory.remainingIssuanceCapacity, 0);
    assert.equal(fpExDash.inventory.inventoryExhausted, true);
    assert.equal(fpExDash.inventory.totalOutstandingEligible, 17);

    // 5. Riverbend Goods Insufficient Evidence Campaign (3 redemptions -> honest insufficient_evidence verdict!)
    const rgDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.riverbendGoods,
      campaignId: IDS.campaigns.riverbendMidweek,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(rgDash);
    assert.equal(rgDash.intelligence.sufficientEvidence, false);
    assert.equal(rgDash.intelligence.verdict, 'insufficient_evidence');

    // 6. Riverbend Goods Zero Transactions Campaign (empty state safety)
    const rgZeroDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.riverbendGoods,
      campaignId: IDS.campaigns.riverbendZeroTx,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(rgZeroDash);
    assert.equal(rgZeroDash.financials.recorded.completedTransactionCount, 0);
    assert.equal(rgZeroDash.financials.activeModel.breakEvenIncrementalityPercent, null);

    // 7. Cross-merchant isolation check (Lantern Lane campaignId requested under Fairway Pines merchantId -> null!)
    const crossMerchant = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: IDS.merchants.fairwayPines,
      campaignId: IDS.campaigns.lanternWednesday,
    });
    assert.equal(crossMerchant, null);

    // 8. Operator Operations: Create Merchant, Archive, Guided Campaign, Duplicate, Pause/Resume, Staff Grant/Revoke, Delivery Time Log
    const newMerch = await createMerchantWithLocation(adapter, IDS.users.baratrustAdmin, {
      slug: 'copper-kettle-coffee',
      businessName: 'Copper Kettle Coffeehouse',
      industryLabel: 'Coffee Shop & Bakery',
      tagline: 'Small-batch roasters',
      primaryColor: '#3E2723',
      accentColor: '#D97706',
      surfaceColor: '#FAF5EF',
      internalNotes: 'Phase 3D test merchant',
      initialLocation: {
        name: 'Downtown Roastery',
        addressLine: '101 Spring St',
        city: 'Jeffersonville',
        state: 'IN',
        postalCode: '47130',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });
    const newCamp = await createGuidedCampaign(adapter, IDS.users.baratrustAdmin, {
      merchantId: newMerch.merchantId,
      locationId: newMerch.locationId,
      slug: 'afternoon-pastry-lift',
      name: 'Afternoon Pastry Lift',
      description: 'Boost 2 PM – 5 PM weekday visits',
      businessObjective: 'increase_slow_period_traffic',
      experienceTemplate: 'guaranteed-offer',
      allowRandomizedLive: false,
      loyaltyMode: 'none',
      businessTimezone: 'America/Kentucky/Louisville',
      startsAtIso: '2026-06-01T00:00:00-04:00',
      endsAtIso: '2026-06-29T23:59:59-04:00',
      eligibleWeekdays: [1, 2, 3, 4],
      windowStartMinute: 14 * 60,
      windowEndMinute: 17 * 60,
      headline: '$3 Off Afternoon Coffee & Pastry',
      subheadline: 'Valid Monday–Thursday 2 PM – 5 PM',
      ctaLabel: 'Claim Offer',
      termsSummary: 'Minimum $12 purchase',
      rewardExpiryDays: 7,
      participationPolicy: 'rolling_24h',
      cooldownSeconds: 86400,
      allowMultipleOutstanding: false,
      campaignIssuanceCap: 50,
      maxPromotionalExposureCents: 15000,
      budgetWarningThresholdBps: 8000,
      existingRewardPolicyOnStop: 'honor_issued_valid',
      serviceFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      defaultIncrementalityBps: 6000,
      defaultMarginBps: 6500,
      internalNotes: 'Created via guided wizard test',
      pulseContext: { originalProblem: 'Slow weekday afternoons' },
      rewards: [
        {
          codePrefix: 'CK',
          title: '$3 Off $12+ Afternoon Order',
          subtitle: 'Save $3 on coffee + pastry',
          badgeLabel: 'Afternoon Treat',
          isPriceDiscount: true,
          retailValueCents: 300,
          discountCents: 300,
          physicalCogsCents: 0,
          minSpendCents: 1200,
          distributionWeight: 100,
          maxInventory: 50,
          terms: ['Minimum $12 pre-discount purchase.'],
        },
      ],
      activateImmediately: true,
    });
    assert.equal(newCamp.status, 'active');

    const dup = await duplicateCampaignAsDraft(adapter, IDS.users.baratrustAdmin, newCamp.campaignId, 'afternoon-pastry-v2', 'Afternoon Pastry Lift v2');
    assert.equal(dup.slug, 'afternoon-pastry-v2');

    const paused = await transitionCampaignLifecycle(adapter, IDS.users.baratrustAdmin, {
      campaignId: newCamp.campaignId,
      action: 'pause',
    });
    assert.equal(paused.status, 'paused');

    const staffGrant = await manageMerchantStaffAccess(adapter, IDS.users.baratrustAdmin, {
      merchantId: newMerch.merchantId,
      action: 'upsert_member',
      email: 'barista@copperkettle.example',
      displayName: 'Pat Barista',
      role: 'merchant_employee',
      locationId: newMerch.locationId,
    });
    assert.equal(staffGrant.role, 'merchant_employee');

    await logOperatorDeliveryTime(adapter, IDS.users.baratrustAdmin, {
      merchantId: newMerch.merchantId,
      campaignId: newCamp.campaignId,
      activityCategory: 'configuration',
      minutesSpent: 45,
      note: 'Guided setup',
    });

    const archived = await updateMerchantRecord(adapter, IDS.users.baratrustAdmin, {
      merchantId: newMerch.merchantId,
      status: 'archived',
    });
    assert.equal(archived.status, 'archived');

    // 9. Report Snapshot Immutability, Versioning & PDF Export
    const repV1Id = seedRes.approvedSampleReportIds[0];
    const repV1Before = await loadStoredCampaignReport(adapter, repV1Id, IDS.merchants.lanternLane);
    assert.ok(repV1Before);
    assert.equal(repV1Before.status, 'approved');
    assert.equal(repV1Before.versionNumber, 1);

    // Editing an already-approved report must fail!
    await assert.rejects(
      () =>
        updateDraftReportCommentary(adapter, IDS.users.baratrustAdmin, {
          reportId: repV1Id,
          operatorCommentary: { executiveSummaryNote: 'Attempted tamper' },
        }),
      /immutable/i
    );

    // Create v2 draft, edit commentary, approve -> v1 becomes superseded while preserving v1's frozen snapshot!
    const draftV2 = await createCampaignReportDraft(adapter, IDS.users.baratrustAdmin, {
      merchantId: IDS.merchants.lanternLane,
      campaignId: IDS.campaigns.lanternWednesday,
      assumptionsOverride: { incrementalityBps: 8000 },
      isFictionalTestData: true,
    });
    assert.equal(draftV2.versionNumber, 2);
    await updateDraftReportCommentary(adapter, IDS.users.baratrustAdmin, {
      reportId: draftV2.id,
      operatorCommentary: { customRecommendationsNote: 'Follow-up v2 note after owner call.' },
    });
    const approvedV2 = await approveCampaignReport(adapter, IDS.users.baratrustAdmin, draftV2.id, {
      confirmHumanReview: true,
      confirmedReportId: draftV2.id,
    });
    assert.equal(approvedV2.status, 'approved');
    assert.equal(approvedV2.approvalKind, 'synthetic_test');
    assert.equal(approvedV2.frozenSnapshot.financials.activeModel.assumptions.incrementalityPercent, 80);

    const repV1After = await loadStoredCampaignReport(adapter, repV1Id, IDS.merchants.lanternLane);
    assert.equal(repV1After?.status, 'superseded');
    assert.equal(repV1After?.frozenSnapshot.financials.activeModel.assumptions.incrementalityPercent, 60);

    // Verify HTML rendering, distinct synthetic approval badge, ZERO silent PDF degradation, and clean customer-facing language
    const html = renderMerchantReportHtml(approvedV2);
    assert.match(html, /SYNTHETIC TEST APPROVAL — NON-COMMERCIAL QA/);
    assert.equal(html.includes('HUMAN-REVIEWED &amp; APPROVED'), false);
    assert.match(html, /FICTIONAL SAMPLE REPORT/);
    assert.equal(html.includes('effectiveHourlyRealizationCents'), false);

    // Phase 3D.1 — Verify ZERO silent fallback when Chromium is unavailable or rendering fails
    await assert.rejects(
      () => generateMerchantReportPdfBuffer(approvedV2, { executablePathOverride: null }),
      (err: unknown) => {
        assert.ok(err instanceof BridgePdfRenderError);
        assert.equal(err.code, 'CHROMIUM_UNAVAILABLE');
        assert.equal(err.retryable, true);
        return true;
      }
    );
    await assert.rejects(
      () => generateMerchantReportPdfBuffer(approvedV2, { simulateRenderFailure: 'intentional timeout' }),
      (err: unknown) => {
        assert.ok(err instanceof BridgePdfRenderError);
        assert.equal(err.code, 'PDF_RENDER_FAILED');
        assert.equal(err.retryable, true);
        return true;
      }
    );

    // Export failure audit logging preserves the approved report snapshot intact for retry
    await recordReportPdfExportFailureAudit(adapter, {
      merchantId: IDS.merchants.lanternLane,
      actorUserId: IDS.users.baratrustAdmin,
      reportId: approvedV2.id,
      versionNumber: approvedV2.versionNumber,
      errorCode: 'CHROMIUM_UNAVAILABLE',
    });
    const stillIntactAfterFailure = await loadStoredCampaignReport(
      adapter,
      approvedV2.id,
      IDS.merchants.lanternLane
    );
    assert.equal(stillIntactAfterFailure?.status, 'approved');
    assert.equal(stillIntactAfterFailure?.versionNumber, 2);

    // Verify ALL THREE seeded merchant HTML reports contain ZERO raw internal identifiers or generic Local Admin labels
    const forbiddenCustomerTokens = [
      'baratrust_assisted',
      'existing_program',
      'physicalCogs=',
      'completedTx=',
      'peakBucket',
      'netPaid=',
      'BaraTrust Local Admin',
      'effectiveHourlyRealizationCents',
    ];
    for (const sampleRepId of seedRes.approvedSampleReportIds) {
      const rep = await loadStoredCampaignReport(adapter, sampleRepId, null);
      assert.ok(rep);
      const renderedHtml = renderMerchantReportHtml(rep);
      for (const badToken of forbiddenCustomerTokens) {
        assert.equal(
          renderedHtml.includes(badToken),
          false,
          `Customer-facing report ${sampleRepId} must NOT contain raw internal token "${badToken}"`
        );
      }
    }

    // Verify Lantern Lane loyalty both denominators & Fairway Pines >100% break-even in rendered HTML
    const llSampleRep = await loadStoredCampaignReport(adapter, seedRes.approvedSampleReportIds[0], null);
    assert.ok(llSampleRep);
    const llHtml = renderMerchantReportHtml(llSampleRep);
    assert.match(llHtml, /22 of 48/);
    assert.match(llHtml, /45\.8%/);
    assert.match(llHtml, /22 of 60/);
    assert.match(llHtml, /36\.7%/);

    const fpSampleRep = await loadStoredCampaignReport(adapter, seedRes.approvedSampleReportIds[1], null);
    assert.ok(fpSampleRep);
    const fpHtml = renderMerchantReportHtml(fpSampleRep);
    assert.match(fpHtml, /\$364\.00/);
    assert.match(fpHtml, /-\$305\.00|\$305\.00/);
    assert.match(fpHtml, /Extra \$150\.00/);

    const rgSampleRep = await loadStoredCampaignReport(adapter, seedRes.approvedSampleReportIds[2], null);
    assert.ok(rgSampleRep);
    const rgHtml = renderMerchantReportHtml(rgSampleRep);
    assert.match(rgHtml, /Too Early/);
    assert.match(rgHtml, /Illustrative Only/);

    // Verify Business Pulse Handoff Export JSON & Operator Overview (including both loyalty conversion rates!)
    const pulseExport = buildBusinessPulseHandoffExport(llDash);
    assert.equal(pulseExport.schemaVersion, 'baratrust_pulse_handoff_v1');
    assert.equal(pulseExport.verifiedMetrics.associatedNetPaidRevenueCents, 172500);
    assert.equal(pulseExport.verifiedMetrics.loyaltyEligibleNonMembers, 48);
    assert.equal(pulseExport.verifiedMetrics.loyaltyEligibleEnrollmentRatePercent, 45.8);
    assert.equal(pulseExport.verifiedMetrics.loyaltyOverallInvitationConversionPercent, 36.7);

    const overview = await loadOperatorConsoleOverview(adapter);
    assert.ok(overview.summary.totalMerchants >= 4);
    assert.ok(overview.auditHistory.length > 0);

    // 10. Clean 0006 Rollback verification
    await db.exec(down0006);
    const remainingTables = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'bridge_%'`
    );
    assert.equal(remainingTables.rows.length, 13, 'Rollback 0006 must restore exact 13 Phase 3B/3C tables');
  } finally {
    await db.close();
  }
});

test('Phase 3D.1 Corrective Math — Loyalty Denominators (including Zero Eligible), Structural Break-Even > 100%, and Reviewer Display Names', () => {
  // 1. Loyalty denominator reconciliation (Lantern Lane 60 / 22 / 26 / 12)
  const llLoyalty = computeLoyaltyConversionMetrics({
    invitations: 60,
    accepted: 22,
    declined: 26,
    existingMembers: 12,
  });
  assert.equal(llLoyalty.invitations, 60);
  assert.equal(llLoyalty.eligibleNonMembers, 48);
  assert.equal(llLoyalty.eligibleEnrollmentRatePercent, 45.8);
  assert.equal(llLoyalty.overallInvitationConversionPercent, 36.7);

  // Zero eligible non-members (all 12 invited guests were existing members)
  const allExisting = computeLoyaltyConversionMetrics({
    invitations: 12,
    accepted: 0,
    declined: 0,
    existingMembers: 12,
  });
  assert.equal(allExisting.eligibleNonMembers, 0);
  assert.equal(allExisting.eligibleEnrollmentRatePercent, null);
  assert.equal(allExisting.overallInvitationConversionPercent, 0);

  // Zero invitations
  const zeroInv = computeLoyaltyConversionMetrics({
    invitations: 0,
    accepted: 0,
    declined: 0,
    existingMembers: 0,
  });
  assert.equal(zeroInv.eligibleNonMembers, 0);
  assert.equal(zeroInv.eligibleEnrollmentRatePercent, null);
  assert.equal(zeroInv.overallInvitationConversionPercent, null);

  // 2. Fairway Pines structural break-even > 100%: $560 * 65% = $364 contribution - $669 cost = -$305 loss
  const fpTx = Array.from({ length: 10 }, (_, i) => ({
    id: `fp-${i}`,
    subtotalCents: 5600,
    discountCents: 0,
    netPaidCents: 5600,
    physicalCogsCents: 200,
    status: 'completed' as const,
    partySize: 2,
    customerType: i < 8 ? ('returning' as const) : ('new' as const),
  }));
  const fpFin = computeCampaignFinancialSummary({
    transactions: fpTx,
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 15000,
    },
  });
  assert.equal(fpFin.activeModel.totalCampaignCostCents, 66900);
  assert.equal(fpFin.activeModel.breakEvenExceedsAssociatedRevenue, true);
  assert.equal(fpFin.activeModel.breakEvenIncrementalityPercent, 183.79);
  const s = fpFin.activeModel.structuralBreakEvenAnalysis;
  assert.ok(s);
  assert.equal(s.modeledContributionAt100PctCents, 36400); // $364.00
  assert.equal(s.modeledProfitAt100PctCents, -30500); // -$305.00
  assert.equal(s.additionalQualifyingRevenueNeededAt100PctCents, 46923); // $1,029.23 - $560.00
  assert.equal(s.requiredAvgTransactionAt100PctCents, 10292); // $102.92
  assert.equal(s.estimatedVisitsRequiredAt100Pct, 19);
  assert.equal(s.estimatedVisitsRequiredAtBaseline60Pct, 33);
  assert.equal(s.estimatedVisitsRequiredAtConservative30Pct, 73);
  assert.equal(s.maxSustainableCampaignCostAt100PctCents, 36400);
  assert.equal(s.maxSustainableCampaignCostAtBaseline60PctCents, 21840);

  // 3. Reviewer display name mapping (never prints "BaraTrust Local Admin" and locks real reports to authenticated operator identity)
  assert.equal(
    resolveCustomerFacingReviewerName('BaraTrust Local Admin', { isFictionalTestData: true }),
    'BaraTrust Demo Review Team (Fictional Sample)'
  );
  assert.equal(
    resolveCustomerFacingReviewerName('BaraTrust Local Admin', {
      isFictionalTestData: false,
      configuredDisplayName: 'BaraTrust Campaign Review Desk',
    }),
    'BaraTrust Review Team'
  );
  assert.equal(
    resolveCustomerFacingReviewerName('Todd, BaraTrust', {
      isFictionalTestData: false,
      configuredDisplayName: 'Spoofed Name',
    }),
    'Todd, BaraTrust'
  );
});
