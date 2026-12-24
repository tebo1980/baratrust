/**
 * BaraTrust Bridge — Shared Financial Calculation Engine (Phase 3D)
 *
 * Single authoritative financial accounting engine shared across:
 * - Merchant Performance Dashboard
 * - BaraTrust Operator Console Overview
 * - Deterministic Business Intelligence Engine
 * - Human-Reviewed Merchant Reports & PDF Export
 *
 * Accounting Standard — Strict Net-Paid Transaction Accounting:
 * 1. All monetary inputs and outputs are integer cents (`*_cents`).
 * 2. Completed transactions contribute:
 *    - `preDiscountSubtotalCents` (sum of `subtotalCents`)
 *    - `customerBillDiscountsCents` (sum of `discountCents`, shown separately for transparency)
 *    - `actualNetPaidCents` (sum of `netPaidCents === subtotalCents - discountCents`)
 *    - `associatedTransactionRevenueCents === actualNetPaidCents`
 * 3. Bill discounts ALREADY deducted from customer net-paid revenue are NEVER charged again
 *    as physical reward fulfillment cost. Price-discount rewards have `physicalCogsCents === 0`.
 * 4. Physical reward fulfillment costs include:
 *    - `physicalCogsCents` on completed transactions
 *    - `incurredCogsCents` on `refund_cogs_incurred` reversals (consumed physical items remain a cost)
 *    - Voided (`void_recoverable`) transactions contribute $0 revenue and $0 incurred COGS.
 * 5. Changing modeling assumptions (incrementality, contribution margin, campaign fee,
 *    additional expenses, or modeled fulfillment overrides) NEVER mutates historical ledger rows.
 * 6. Zero-denominator conditions return `null` (never NaN or Infinity).
 */

export interface FinancialLedgerTransactionInput {
  id: string;
  subtotalCents: number;
  discountCents: number;
  netPaidCents: number;
  physicalCogsCents: number;
  status: 'completed' | 'voided' | 'refunded';
  partySize: number;
  customerType: 'new' | 'returning' | 'unknown';
  linkedPriorVisitTxId?: string | null;
}

export interface FinancialLedgerReversalInput {
  transactionId: string;
  reversalType: 'void_recoverable' | 'refund_cogs_incurred';
  recoveredCogsCents: number;
  incurredCogsCents: number;
}

export interface FinancialModelingAssumptions {
  /** Assumed incrementality in basis points (0..10000; e.g., 6000 = 60.00%). */
  incrementalityBps: number;
  /** Assumed contribution margin before rewards in basis points (0..10000; e.g., 6500 = 65.00%). */
  contributionMarginBps: number;
  /** BaraTrust campaign service fee in integer cents (default 49900 = $499.00). */
  campaignFeeCents: number;
  /** Additional merchant fixed operating/ad/staffing expenses in integer cents (default 0). */
  additionalMerchantExpensesCents: number;
  /** Optional additional variable campaign expense per redemption in integer cents (default 0). */
  additionalVariableExpensePerVisitCents?: number;
  /** Optional what-if override for physical fulfillment cost (leaves recorded COGS untouched). */
  overridePhysicalFulfillmentCostCents?: number | null;
}

export interface RecordedFinancialLedgerTotals {
  completedTransactionCount: number;
  voidedTransactionCount: number;
  refundedTransactionCount: number;
  preDiscountSubtotalCents: number;
  customerBillDiscountsCents: number;
  actualNetPaidCents: number;
  associatedTransactionRevenueCents: number;
  averageQualifyingTransactionCents: number | null;
  averagePreDiscountSubtotalCents: number | null;
  averagePartySize: number | null;
  completedPhysicalFulfillmentCostCents: number;
  refundedIncurredFulfillmentCostCents: number;
  voidedRecoveredFulfillmentCostCents: number;
  recordedPhysicalFulfillmentCostCents: number;
  voidedSubtotalCents: number;
  refundedNetPaidCents: number;
  newCustomerCount: number;
  returningCustomerCount: number;
  unknownCustomerCount: number;
  returningCustomerRevenueCents: number;
  confirmedSubsequentVisitCount: number;
  confirmedSubsequentVisitRevenueCents: number;
}

export interface VolumeBreakEvenScenarioProjection {
  incrementalityPercent: number;
  /** Projected net contribution per visit in cents: avgNetTx * margin * incrementality - variableCostPerVisit. */
  projectedContributionPerVisitCents: number;
  /** Exact required total visits = ceil(fixedCampaignCosts / projectedContributionPerVisit); null if contribution <= 0. */
  requiredTotalVisits: number | null;
  /** True when projected contribution per visit <= 0 (volume alone cannot produce break-even). */
  cannotBreakEvenByVolumeAlone: boolean;
  /** Total qualifying net-paid revenue implied by requiredTotalVisits * avgNetTx (null if unreachable). */
  projectedTotalRevenueAtBreakEvenCents: number | null;
  /** Plain-English explanation when volume alone cannot reach break-even. */
  unprofitableVolumeReason: string | null;
}

export interface StructuralBreakEvenAnalysis {
  /** True because break-even requires > 100% of recorded net-paid sales under current cost/margin assumptions. */
  cannotBreakEvenAtCurrentVolume: true;
  /** Fixed campaign costs (campaign fee + fixed additional merchant expenses), separate from variable per-visit reward costs. */
  fixedCampaignCostCents: number;
  /** Observed variable reward fulfillment cost per visit (plus any additional variable per-visit expense). */
  variableCostPerVisitCents: number;
  /** Modeled contribution if 100% of recorded sales were genuinely additional: associatedRevenue * margin. */
  modeledContributionAt100PctCents: number;
  /** Modeled profit/loss at 100% incrementality at CURRENT recorded volume: contributionAt100Pct - totalCampaignCost (always < 0). */
  modeledProfitAt100PctCents: number;
  /** Modeled ROI at 100% incrementality at CURRENT recorded volume (null if totalCampaignCost === 0). */
  modeledRoiAt100PctPercent: number | null;
  /**
   * Fixed-volume revenue gap at 100% incrementality (holding recorded costs constant):
   * breakEvenIncrementalRevenueCents - associatedRevenueCents.
   */
  additionalQualifyingRevenueNeededAt100PctCents: number;
  /** Fixed-volume total qualifying revenue needed at 60% incrementality (holding recorded costs constant). */
  requiredTotalRevenueAtBaseline60PctCents: number;
  /** Fixed-volume additional revenue needed above current recorded revenue at 60% incrementality. */
  additionalRevenueNeededAtBaseline60PctCents: number;
  /** Average net-paid purchase required per visit at current visit volume (100% incrementality ceiling). */
  requiredAvgTransactionAt100PctCents: number | null;
  /**
   * Volume-dependent break-even visit projections separating fixed costs from variable per-visit reward costs:
   * Required visits = ceil(fixedCosts / (avgNetTx * margin * incrementality - variableCostPerVisit)).
   */
  volumeDependentBreakEven: {
    at100Pct: VolumeBreakEvenScenarioProjection;
    at60Pct: VolumeBreakEvenScenarioProjection;
    at30Pct: VolumeBreakEvenScenarioProjection;
    atActiveAssumption: VolumeBreakEvenScenarioProjection;
  };
  /** Convenience shortcut: volume-dependent required visits at 100% incrementality (null if contribution/visit <= 0). */
  estimatedVisitsRequiredAt100Pct: number | null;
  /** Convenience shortcut: volume-dependent required visits at 60% incrementality (null if contribution/visit <= 0). */
  estimatedVisitsRequiredAtBaseline60Pct: number | null;
  /** Convenience shortcut: volume-dependent required visits at 30% incrementality (null if contribution/visit <= 0). */
  estimatedVisitsRequiredAtConservative30Pct: number | null;
  /** Maximum total campaign cost sustainable at current recorded volume even at 100% incrementality. */
  maxSustainableCampaignCostAt100PctCents: number;
  /** Maximum total campaign cost sustainable at current recorded volume under 60% baseline incrementality. */
  maxSustainableCampaignCostAtBaseline60PctCents: number;
}

export interface ModeledCampaignEconomics {
  scenarioKey: 'A_30' | 'B_60' | 'C_80' | 'CUSTOM';
  scenarioLabel: string;
  isModeledEstimate: true;
  assumptions: {
    incrementalityBps: number;
    incrementalityPercent: number;
    contributionMarginBps: number;
    contributionMarginPercent: number;
    campaignFeeCents: number;
    additionalMerchantExpensesCents: number;
    physicalFulfillmentCostCents: number;
    usesFulfillmentCostOverride: boolean;
  };
  associatedTransactionRevenueCents: number;
  customerBillDiscountsCents: number;
  estimatedIncrementalRevenueCents: number;
  estimatedIncrementalContributionCents: number;
  totalCampaignCostCents: number;
  estimatedCampaignProfitCents: number;
  /** Null when totalCampaignCostCents === 0 to prevent division-by-zero distortion. */
  estimatedRoiPercent: number | null;
  /** Null when contributionMarginBps === 0. */
  breakEvenIncrementalRevenueCents: number | null;
  /** Null when associatedTransactionRevenueCents === 0 or contributionMarginBps === 0. */
  breakEvenIncrementalityPercent: number | null;
  /** True when modeled break-even requires > 100% of associated revenue. */
  breakEvenExceedsAssociatedRevenue: boolean;
  /** Volume-dependent break-even visit projections separating fixed costs from variable per-visit reward costs. */
  volumeDependentBreakEven: {
    fixedCampaignCostCents: number;
    variableCostPerVisitCents: number;
    at100Pct: VolumeBreakEvenScenarioProjection;
    at60Pct: VolumeBreakEvenScenarioProjection;
    at30Pct: VolumeBreakEvenScenarioProjection;
    atActiveAssumption: VolumeBreakEvenScenarioProjection;
  } | null;
  /** Populated whenever recorded transaction volume cannot break even even at 100% incrementality. */
  structuralBreakEvenAnalysis: StructuralBreakEvenAnalysis | null;
  costPerRedemptionCents: number | null;
  estimatedCostPerIncrementalVisitCents: number | null;
  disclosures: string[];
}

export interface FullCampaignFinancialSummary {
  accountingStandard: 'strict_net_paid_no_double_count';
  recorded: RecordedFinancialLedgerTotals;
  activeModel: ModeledCampaignEconomics;
  scenarios: {
    scenarioA: ModeledCampaignEconomics; // 30% incrementality
    scenarioB: ModeledCampaignEconomics; // 60% incrementality
    scenarioC: ModeledCampaignEconomics; // 80% incrementality
  };
  formulaDocumentation: readonly string[];
}

export interface OperatorInternalEconomicsInput {
  campaignRevenueCents: number; // default 49900 ($499)
  paymentProcessingBps: number; // default 290 (2.9%)
  paymentProcessingFixedCents: number; // default 30 ($0.30)
  allocatedInfraCents: number; // default 1500 ($15.00)
  targetHourlyRateCents: number; // default 7500 ($75/hr)
  targetDeliveryHoursTenths: number; // default 60 (6.0h)
  totalMinutesLogged: number;
}

export interface OperatorInternalEconomicsSummary {
  internalOnly: true;
  campaignRevenueCents: number;
  estimatedPaymentProcessingCents: number;
  allocatedInfraCents: number;
  netRevenueBeforeLaborCents: number;
  totalMinutesLogged: number;
  actualHoursLogged: number;
  targetDeliveryHours: number;
  varianceHours: number;
  withinTargetHours: boolean;
  effectiveHourlyRealizationCents: number | null;
  estimatedLaborCostCents: number;
  estimatedContributionAfterLaborCents: number;
}

export const STANDARD_499_PACKAGE_DEFAULTS = {
  packageTier: 'intro_499' as const,
  serviceFeeCents: 49900,
  plannedDurationDays: 28,
  maxLocations: 1,
  maxRewardTypes: 5,
  revisionRoundsIncluded: 1,
  targetDeliveryHoursTenths: 60, // 6.0 hours
  defaultIncrementalityBps: 6000, // 60%
  defaultContributionMarginBps: 6500, // 65%
  paymentProcessingBps: 290, // 2.9%
  paymentProcessingFixedCents: 30, // $0.30
  allocatedInfraCents: 1500, // $15.00
  targetHourlyRateCents: 7500, // $75/hr planning benchmark
} as const;

export const FINANCIAL_FORMULA_DOCUMENTATION: readonly string[] = [
  'Associated Transaction Revenue (Net Paid) = Sum of (Pre-Discount Subtotal - Customer Bill Discount) for completed qualifying transactions.',
  'Customer Bill Discounts are displayed separately for transparency and are NEVER added to Physical Reward Fulfillment Costs (prevents discount double-counting).',
  'Physical Reward Fulfillment Costs = Sum of physical item COGS on completed transactions + unrecoverable physical COGS on refunded transactions (voided recoverable transactions = $0).',
  'Fixed Campaign Costs = BaraTrust Campaign Fee + Additional Fixed Merchant Operating/Ad Expenses.',
  'Total Campaign Cost = Fixed Campaign Costs + Physical Reward Fulfillment Costs.',
  'Estimated Incremental Revenue (Modeled) = Associated Transaction Revenue * Assumed Incrementality %.',
  'Estimated Incremental Contribution (Modeled) = Estimated Incremental Revenue * Assumed Contribution Margin %.',
  'Estimated Campaign Profit / Loss (Modeled) = Estimated Incremental Contribution - Total Campaign Cost.',
  'Estimated ROI % (Modeled) = (Estimated Campaign Profit / Total Campaign Cost) * 100 (N/A when Total Campaign Cost is $0).',
  'Fixed-Volume Break-Even Incremental Revenue = Total Campaign Cost / Assumed Contribution Margin % (holds historical reward cost constant; N/A when Margin is 0%).',
  'Volume-Dependent Projected Contribution per Visit = (Average Net Transaction * Contribution Margin * Assumed Incrementality) - Variable Reward Cost per Visit.',
  'Volume-Dependent Required Break-Even Visits = Ceiling(Fixed Campaign Costs / Projected Contribution per Visit). If Projected Contribution per Visit <= $0, increasing volume alone cannot achieve break-even.',
];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Aggregates verified database transaction and reversal rows into exact integer-cent ledger totals.
 */
export function aggregateRecordedFinancialLedger(
  transactions: readonly FinancialLedgerTransactionInput[],
  reversals: readonly FinancialLedgerReversalInput[]
): RecordedFinancialLedgerTotals {
  let completedTransactionCount = 0;
  let voidedTransactionCount = 0;
  let refundedTransactionCount = 0;
  let preDiscountSubtotalCents = 0;
  let customerBillDiscountsCents = 0;
  let actualNetPaidCents = 0;
  let completedPhysicalFulfillmentCostCents = 0;
  let totalPartySize = 0;
  let voidedSubtotalCents = 0;
  let refundedNetPaidCents = 0;
  let newCustomerCount = 0;
  let returningCustomerCount = 0;
  let unknownCustomerCount = 0;
  let returningCustomerRevenueCents = 0;
  let confirmedSubsequentVisitCount = 0;
  let confirmedSubsequentVisitRevenueCents = 0;

  for (const tx of transactions) {
    const subtotal = Math.max(0, Math.round(tx.subtotalCents));
    const discount = Math.max(0, Math.min(subtotal, Math.round(tx.discountCents)));
    const netPaid = Math.max(0, subtotal - discount);
    const physicalCogs = Math.max(0, Math.round(tx.physicalCogsCents));

    if (tx.status === 'completed') {
      completedTransactionCount += 1;
      preDiscountSubtotalCents += subtotal;
      customerBillDiscountsCents += discount;
      actualNetPaidCents += netPaid;
      completedPhysicalFulfillmentCostCents += physicalCogs;
      totalPartySize += Math.max(1, Math.round(tx.partySize));

      if (tx.customerType === 'new') {
        newCustomerCount += 1;
      } else if (tx.customerType === 'returning') {
        returningCustomerCount += 1;
        returningCustomerRevenueCents += netPaid;
      } else {
        unknownCustomerCount += 1;
      }

      if (tx.linkedPriorVisitTxId) {
        confirmedSubsequentVisitCount += 1;
        confirmedSubsequentVisitRevenueCents += netPaid;
      }
    } else if (tx.status === 'voided') {
      voidedTransactionCount += 1;
      voidedSubtotalCents += subtotal;
    } else if (tx.status === 'refunded') {
      refundedTransactionCount += 1;
      refundedNetPaidCents += netPaid;
    }
  }

  let refundedIncurredFulfillmentCostCents = 0;
  let voidedRecoveredFulfillmentCostCents = 0;
  for (const rev of reversals) {
    if (rev.reversalType === 'refund_cogs_incurred') {
      refundedIncurredFulfillmentCostCents += Math.max(0, Math.round(rev.incurredCogsCents));
    } else if (rev.reversalType === 'void_recoverable') {
      voidedRecoveredFulfillmentCostCents += Math.max(0, Math.round(rev.recoveredCogsCents));
    }
  }

  const recordedPhysicalFulfillmentCostCents =
    completedPhysicalFulfillmentCostCents + refundedIncurredFulfillmentCostCents;

  return {
    completedTransactionCount,
    voidedTransactionCount,
    refundedTransactionCount,
    preDiscountSubtotalCents,
    customerBillDiscountsCents,
    actualNetPaidCents,
    associatedTransactionRevenueCents: actualNetPaidCents,
    averageQualifyingTransactionCents:
      completedTransactionCount > 0 ? Math.round(actualNetPaidCents / completedTransactionCount) : null,
    averagePreDiscountSubtotalCents:
      completedTransactionCount > 0
        ? Math.round(preDiscountSubtotalCents / completedTransactionCount)
        : null,
    averagePartySize:
      completedTransactionCount > 0 ? round2(totalPartySize / completedTransactionCount) : null,
    completedPhysicalFulfillmentCostCents,
    refundedIncurredFulfillmentCostCents,
    voidedRecoveredFulfillmentCostCents,
    recordedPhysicalFulfillmentCostCents,
    voidedSubtotalCents,
    refundedNetPaidCents,
    newCustomerCount,
    returningCustomerCount,
    unknownCustomerCount,
    returningCustomerRevenueCents,
    confirmedSubsequentVisitCount,
    confirmedSubsequentVisitRevenueCents,
  };
}

/**
 * Computes volume-dependent break-even visits separating fixed campaign costs from
 * projected per-redemption variable reward expenses.
 *
 * Projected contribution per visit =
 *   avgNetTx * contributionMargin * incrementality - variableCostPerVisit
 * Required visits = ceil(fixedCampaignCosts / projectedContributionPerVisit)
 */
export function computeVolumeDependentBreakEvenProjection(params: {
  fixedCampaignCostCents: number;
  averageNetTransactionCents: number;
  contributionMarginBps: number;
  incrementalityBps: number;
  variableCostPerVisitCents: number;
}): VolumeBreakEvenScenarioProjection {
  const fixedCost = Math.max(0, params.fixedCampaignCostCents);
  const avgTx = Math.max(0, params.averageNetTransactionCents);
  const margin = Math.max(0, Math.min(10000, params.contributionMarginBps)) / 10000;
  const inc = Math.max(0, Math.min(10000, params.incrementalityBps)) / 10000;
  const varCost = Math.max(0, params.variableCostPerVisitCents);

  // Use exact floating-cent precision before Math.ceil so rounding never distorts visit thresholds
  const exactContributionPerVisitCents = avgTx * margin * inc - varCost;
  const roundedContributionPerVisitCents = Math.round(exactContributionPerVisitCents);
  const incrementalityPercent = round2(inc * 100);

  if (exactContributionPerVisitCents <= 0) {
    return {
      incrementalityPercent,
      projectedContributionPerVisitCents: roundedContributionPerVisitCents,
      requiredTotalVisits: null,
      cannotBreakEvenByVolumeAlone: true,
      projectedTotalRevenueAtBreakEvenCents: null,
      unprofitableVolumeReason:
        `At ${incrementalityPercent}% assumed additional sales, projected gross contribution per visit (${formatMoneyCents(Math.round(avgTx * margin * inc))}) does not exceed the ${formatMoneyCents(Math.round(varCost))} variable reward cost per redemption. Increasing visit volume alone cannot produce break-even under these assumptions.`,
    };
  }

  const requiredTotalVisits = fixedCost === 0 ? 0 : Math.ceil(fixedCost / exactContributionPerVisitCents);
  return {
    incrementalityPercent,
    projectedContributionPerVisitCents: roundedContributionPerVisitCents,
    requiredTotalVisits,
    cannotBreakEvenByVolumeAlone: false,
    projectedTotalRevenueAtBreakEvenCents: Math.round(requiredTotalVisits * avgTx),
    unprofitableVolumeReason: null,
  };
}

/**
 * Computes modeled profitability for a given set of commercial assumptions against
 * an immutable recorded ledger total.
 */
export function evaluateModeledEconomics(
  recorded: RecordedFinancialLedgerTotals,
  assumptions: FinancialModelingAssumptions,
  scenarioKey: ModeledCampaignEconomics['scenarioKey'] = 'CUSTOM',
  scenarioLabel = 'Custom Modeling Assumptions'
): ModeledCampaignEconomics {
  const incrementalityBps = clampInt(assumptions.incrementalityBps, 0, 10000);
  const contributionMarginBps = clampInt(assumptions.contributionMarginBps, 0, 10000);
  const campaignFeeCents = Math.max(0, Math.round(assumptions.campaignFeeCents));
  const additionalMerchantExpensesCents = Math.max(
    0,
    Math.round(assumptions.additionalMerchantExpensesCents)
  );
  const additionalVariablePerVisitCents = Math.max(
    0,
    Math.round(assumptions.additionalVariableExpensePerVisitCents ?? 0)
  );
  const usesFulfillmentCostOverride =
    assumptions.overridePhysicalFulfillmentCostCents !== undefined &&
    assumptions.overridePhysicalFulfillmentCostCents !== null;
  const physicalFulfillmentCostCents = usesFulfillmentCostOverride
    ? Math.max(0, Math.round(assumptions.overridePhysicalFulfillmentCostCents!))
    : recorded.recordedPhysicalFulfillmentCostCents;

  const fixedCampaignCostCents = campaignFeeCents + additionalMerchantExpensesCents;
  const associatedRevenueCents = recorded.associatedTransactionRevenueCents;
  const estimatedIncrementalRevenueCents = Math.round(
    (associatedRevenueCents * incrementalityBps) / 10000
  );
  const estimatedIncrementalContributionCents = Math.round(
    (estimatedIncrementalRevenueCents * contributionMarginBps) / 10000
  );
  const totalCampaignCostCents =
    physicalFulfillmentCostCents + fixedCampaignCostCents;
  const estimatedCampaignProfitCents =
    estimatedIncrementalContributionCents - totalCampaignCostCents;

  const estimatedRoiPercent =
    totalCampaignCostCents > 0
      ? round2((estimatedCampaignProfitCents / totalCampaignCostCents) * 100)
      : null;

  const breakEvenIncrementalRevenueCents =
    contributionMarginBps > 0
      ? Math.round((totalCampaignCostCents * 10000) / contributionMarginBps)
      : null;

  const breakEvenIncrementalityPercent =
    associatedRevenueCents > 0 && breakEvenIncrementalRevenueCents !== null
      ? round2((breakEvenIncrementalRevenueCents / associatedRevenueCents) * 100)
      : null;

  const breakEvenExceedsAssociatedRevenue =
    breakEvenIncrementalityPercent !== null && breakEvenIncrementalityPercent > 100;

  // Volume-dependent break-even projections (separating fixed costs from per-redemption variable reward cost)
  let volumeDependentBreakEven: ModeledCampaignEconomics['volumeDependentBreakEven'] = null;
  if (recorded.completedTransactionCount > 0 && recorded.averageQualifyingTransactionCents !== null) {
    const exactAvgTxCents = associatedRevenueCents / recorded.completedTransactionCount;
    const exactVariableRewardPerVisitCents =
      physicalFulfillmentCostCents / recorded.completedTransactionCount +
      additionalVariablePerVisitCents;

    volumeDependentBreakEven = {
      fixedCampaignCostCents,
      variableCostPerVisitCents: Math.round(exactVariableRewardPerVisitCents),
      at100Pct: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgTxCents,
        contributionMarginBps,
        incrementalityBps: 10000,
        variableCostPerVisitCents: exactVariableRewardPerVisitCents,
      }),
      at60Pct: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgTxCents,
        contributionMarginBps,
        incrementalityBps: 6000,
        variableCostPerVisitCents: exactVariableRewardPerVisitCents,
      }),
      at30Pct: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgTxCents,
        contributionMarginBps,
        incrementalityBps: 3000,
        variableCostPerVisitCents: exactVariableRewardPerVisitCents,
      }),
      atActiveAssumption: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgTxCents,
        contributionMarginBps,
        incrementalityBps,
        variableCostPerVisitCents: exactVariableRewardPerVisitCents,
      }),
    };
  }

  let structuralBreakEvenAnalysis: StructuralBreakEvenAnalysis | null = null;
  if (
    breakEvenExceedsAssociatedRevenue &&
    breakEvenIncrementalRevenueCents !== null &&
    contributionMarginBps > 0 &&
    volumeDependentBreakEven !== null
  ) {
    const modeledContributionAt100PctCents = Math.round(
      (associatedRevenueCents * contributionMarginBps) / 10000
    );
    const modeledProfitAt100PctCents =
      modeledContributionAt100PctCents - totalCampaignCostCents;
    const modeledRoiAt100PctPercent =
      totalCampaignCostCents > 0
        ? round2((modeledProfitAt100PctCents / totalCampaignCostCents) * 100)
        : null;
    const additionalQualifyingRevenueNeededAt100PctCents = Math.max(
      0,
      breakEvenIncrementalRevenueCents - associatedRevenueCents
    );
    const requiredTotalRevenueAtBaseline60PctCents = Math.round(
      (breakEvenIncrementalRevenueCents * 10000) / 6000
    );
    const additionalRevenueNeededAtBaseline60PctCents = Math.max(
      0,
      requiredTotalRevenueAtBaseline60PctCents - associatedRevenueCents
    );
    const requiredAvgTransactionAt100PctCents =
      recorded.completedTransactionCount > 0
        ? Math.round(breakEvenIncrementalRevenueCents / recorded.completedTransactionCount)
        : null;
    const maxSustainableCampaignCostAt100PctCents = modeledContributionAt100PctCents;
    const maxSustainableCampaignCostAtBaseline60PctCents = Math.round(
      (associatedRevenueCents * 6000 * contributionMarginBps) / (10000 * 10000)
    );

    structuralBreakEvenAnalysis = {
      cannotBreakEvenAtCurrentVolume: true,
      fixedCampaignCostCents,
      variableCostPerVisitCents: volumeDependentBreakEven.variableCostPerVisitCents,
      modeledContributionAt100PctCents,
      modeledProfitAt100PctCents,
      modeledRoiAt100PctPercent,
      additionalQualifyingRevenueNeededAt100PctCents,
      requiredTotalRevenueAtBaseline60PctCents,
      additionalRevenueNeededAtBaseline60PctCents,
      requiredAvgTransactionAt100PctCents,
      volumeDependentBreakEven: {
        at100Pct: volumeDependentBreakEven.at100Pct,
        at60Pct: volumeDependentBreakEven.at60Pct,
        at30Pct: volumeDependentBreakEven.at30Pct,
        atActiveAssumption: volumeDependentBreakEven.atActiveAssumption,
      },
      estimatedVisitsRequiredAt100Pct: volumeDependentBreakEven.at100Pct.requiredTotalVisits,
      estimatedVisitsRequiredAtBaseline60Pct: volumeDependentBreakEven.at60Pct.requiredTotalVisits,
      estimatedVisitsRequiredAtConservative30Pct: volumeDependentBreakEven.at30Pct.requiredTotalVisits,
      maxSustainableCampaignCostAt100PctCents,
      maxSustainableCampaignCostAtBaseline60PctCents,
    };
  }

  const costPerRedemptionCents =
    recorded.completedTransactionCount > 0
      ? Math.round(totalCampaignCostCents / recorded.completedTransactionCount)
      : null;

  const estimatedIncrementalVisits =
    (recorded.completedTransactionCount * incrementalityBps) / 10000;
  const estimatedCostPerIncrementalVisitCents =
    estimatedIncrementalVisits > 0
      ? Math.round(totalCampaignCostCents / estimatedIncrementalVisits)
      : null;

  const disclosures: string[] = [
    'Associated transaction revenue is observed net-paid checkout activity, NOT proven incremental revenue.',
    `Modeled estimates assume ${round2(incrementalityBps / 100)}% incrementality and ${round2(contributionMarginBps / 100)}% contribution margin before reward costs.`,
    'Customer bill discounts are already deducted from net-paid revenue and are not counted twice in fulfillment expenses.',
  ];
  if (usesFulfillmentCostOverride) {
    disclosures.push(
      'What-if override active for physical fulfillment costs; underlying historical transaction records are unchanged.'
    );
  }
  if (recorded.completedTransactionCount === 0) {
    disclosures.push(
      'No completed transactions recorded for this filter; ROI and break-even incrementality cannot be evaluated until qualifying redemptions occur.'
    );
  }

  return {
    scenarioKey,
    scenarioLabel,
    isModeledEstimate: true,
    assumptions: {
      incrementalityBps,
      incrementalityPercent: round2(incrementalityBps / 100),
      contributionMarginBps,
      contributionMarginPercent: round2(contributionMarginBps / 100),
      campaignFeeCents,
      additionalMerchantExpensesCents,
      physicalFulfillmentCostCents,
      usesFulfillmentCostOverride,
    },
    associatedTransactionRevenueCents: associatedRevenueCents,
    customerBillDiscountsCents: recorded.customerBillDiscountsCents,
    estimatedIncrementalRevenueCents,
    estimatedIncrementalContributionCents,
    totalCampaignCostCents,
    estimatedCampaignProfitCents,
    estimatedRoiPercent,
    breakEvenIncrementalRevenueCents,
    breakEvenIncrementalityPercent,
    breakEvenExceedsAssociatedRevenue,
    volumeDependentBreakEven,
    structuralBreakEvenAnalysis,
    costPerRedemptionCents,
    estimatedCostPerIncrementalVisitCents,
    disclosures,
  };
}

/**
 * Full shared financial computation returning recorded ledger totals, active assumptions model,
 * and standard Scenario A (30%), Scenario B (60%), and Scenario C (80%) comparisons.
 */
export function computeCampaignFinancialSummary(params: {
  transactions: readonly FinancialLedgerTransactionInput[];
  reversals: readonly FinancialLedgerReversalInput[];
  assumptions: FinancialModelingAssumptions;
}): FullCampaignFinancialSummary {
  const recorded = aggregateRecordedFinancialLedger(params.transactions, params.reversals);
  const baseAssumptions = params.assumptions;

  const scenarioA = evaluateModeledEconomics(
    recorded,
    { ...baseAssumptions, incrementalityBps: 3000 },
    'A_30',
    'Scenario A — Conservative (30% Assumed Incrementality)'
  );
  const scenarioB = evaluateModeledEconomics(
    recorded,
    { ...baseAssumptions, incrementalityBps: 6000 },
    'B_60',
    'Scenario B — Baseline (60% Assumed Incrementality)'
  );
  const scenarioC = evaluateModeledEconomics(
    recorded,
    { ...baseAssumptions, incrementalityBps: 8000 },
    'C_80',
    'Scenario C — Strong Lift (80% Assumed Incrementality)'
  );

  let activeKey: ModeledCampaignEconomics['scenarioKey'] = 'CUSTOM';
  let activeLabel = `Custom (${round2(clampInt(baseAssumptions.incrementalityBps, 0, 10000) / 100)}% Assumed Incrementality)`;
  if (
    !baseAssumptions.overridePhysicalFulfillmentCostCents &&
    baseAssumptions.incrementalityBps === 3000
  ) {
    activeKey = 'A_30';
    activeLabel = scenarioA.scenarioLabel;
  } else if (
    !baseAssumptions.overridePhysicalFulfillmentCostCents &&
    baseAssumptions.incrementalityBps === 6000
  ) {
    activeKey = 'B_60';
    activeLabel = scenarioB.scenarioLabel;
  } else if (
    !baseAssumptions.overridePhysicalFulfillmentCostCents &&
    baseAssumptions.incrementalityBps === 8000
  ) {
    activeKey = 'C_80';
    activeLabel = scenarioC.scenarioLabel;
  }

  const activeModel = evaluateModeledEconomics(recorded, baseAssumptions, activeKey, activeLabel);

  return {
    accountingStandard: 'strict_net_paid_no_double_count',
    recorded,
    activeModel,
    scenarios: {
      scenarioA,
      scenarioB,
      scenarioC,
    },
    formulaDocumentation: FINANCIAL_FORMULA_DOCUMENTATION,
  };
}

/**
 * Strictly internal BaraTrust operator profitability calculator for the $499 starting package.
 * MUST NEVER be serialized into merchant-facing API responses, dashboards, or merchant PDF reports.
 */
export function calculateOperatorCampaignEconomics(
  input: OperatorInternalEconomicsInput
): OperatorInternalEconomicsSummary {
  const campaignRevenueCents = Math.max(0, Math.round(input.campaignRevenueCents));
  const paymentProcessingBps = clampInt(input.paymentProcessingBps, 0, 2000);
  const paymentProcessingFixedCents = Math.max(0, Math.round(input.paymentProcessingFixedCents));
  const allocatedInfraCents = Math.max(0, Math.round(input.allocatedInfraCents));
  const targetHourlyRateCents = Math.max(0, Math.round(input.targetHourlyRateCents));
  const totalMinutesLogged = Math.max(0, Math.round(input.totalMinutesLogged));

  const estimatedPaymentProcessingCents =
    campaignRevenueCents > 0
      ? Math.round((campaignRevenueCents * paymentProcessingBps) / 10000) +
        paymentProcessingFixedCents
      : 0;
  const netRevenueBeforeLaborCents =
    campaignRevenueCents - estimatedPaymentProcessingCents - allocatedInfraCents;

  const actualHoursLogged = round2(totalMinutesLogged / 60);
  const targetDeliveryHours = round2(Math.max(1, input.targetDeliveryHoursTenths) / 10);
  const varianceHours = round2(actualHoursLogged - targetDeliveryHours);

  const effectiveHourlyRealizationCents =
    totalMinutesLogged > 0
      ? Math.round((netRevenueBeforeLaborCents * 60) / totalMinutesLogged)
      : null;

  const estimatedLaborCostCents = Math.round((totalMinutesLogged / 60) * targetHourlyRateCents);
  const estimatedContributionAfterLaborCents = netRevenueBeforeLaborCents - estimatedLaborCostCents;

  return {
    internalOnly: true,
    campaignRevenueCents,
    estimatedPaymentProcessingCents,
    allocatedInfraCents,
    netRevenueBeforeLaborCents,
    totalMinutesLogged,
    actualHoursLogged,
    targetDeliveryHours,
    varianceHours,
    withinTargetHours: actualHoursLogged <= targetDeliveryHours,
    effectiveHourlyRealizationCents,
    estimatedLaborCostCents,
    estimatedContributionAfterLaborCents,
  };
}

export function formatMoneyCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return 'N/A';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents) / 100;
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
