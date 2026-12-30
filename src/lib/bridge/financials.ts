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

export interface SameBrowserRepeatTransactionInput {
  id: string;
  sessionId?: string | null;
  status: 'completed' | 'voided' | 'refunded' | string;
  subtotalCents: number;
  discountCents: number;
  netPaidCents?: number;
  transactionAtIso: string;
}

export interface SameBrowserRepeatSummary {
  /** Number of 2nd+ completed redemptions sharing a valid anonymous browser session. */
  sameBrowserRepeatRedemptionsCount: number;
  /** Net-paid sales (cents) associated with those 2nd+ completed redemptions. */
  sameBrowserRepeatRevenueCents: number;
  /** Count of distinct anonymous browser sessions that recorded >= 1 repeat redemption in scope. */
  sameBrowserRepeatSessionsCount: number;
}

export const SAME_BROWSER_REPEAT_CAVEAT_NOTE =
  'Same-Browser Repeat Redemptions counts second and subsequent completed redemptions sharing an anonymous browser session. Shared devices, cleared browser storage, private browsing, or switching devices can affect this figure; it does not prove verified individual identity or incremental revenue.';

/**
 * Deterministically computes "Same-Browser Repeat Redemptions" within an authorized
 * merchant/location/campaign/dataset scope.
 *
 * Rules:
 * - Includes ONLY `status === 'completed'` transactions with a non-empty `sessionId`.
 * - Excludes voided, refunded, and incomplete transactions.
 * - Orders deterministically by completion timestamp (`transactionAtIso`), breaking ties
 *   by transaction `id` ascending.
 * - Honors `priorCompletedSessionIds` (sessions with >= 1 qualifying completed redemption
 *   strictly before `dateFromIso` within the same authorized scope) so date-filtered reports
 *   accurately recognize subsequent visits whose initial visit fell outside the filter window.
 */
export function computeSameBrowserRepeatRedemptions(params: {
  transactions: readonly SameBrowserRepeatTransactionInput[];
  priorCompletedSessionIds?: ReadonlySet<string> | readonly string[];
}): SameBrowserRepeatSummary {
  const seenSessions = new Set<string>();
  if (params.priorCompletedSessionIds) {
    for (const rawId of params.priorCompletedSessionIds) {
      const cleaned = typeof rawId === 'string' ? rawId.trim() : '';
      if (cleaned) seenSessions.add(cleaned);
    }
  }

  const completed = params.transactions
    .filter((tx) => tx.status === 'completed' && typeof tx.sessionId === 'string' && tx.sessionId.trim().length > 0)
    .map((tx) => {
      const parsedMs = Date.parse(tx.transactionAtIso);
      const subtotal = Math.max(0, Math.round(tx.subtotalCents));
      const discount = Math.max(0, Math.min(subtotal, Math.round(tx.discountCents)));
      const netPaid =
        typeof tx.netPaidCents === 'number' && Number.isFinite(tx.netPaidCents)
          ? Math.max(0, Math.round(tx.netPaidCents))
          : Math.max(0, subtotal - discount);
      return {
        id: tx.id,
        sessionId: tx.sessionId!.trim(),
        netPaidCents: netPaid,
        timeMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      };
    })
    .sort((a, b) => (a.timeMs !== b.timeMs ? a.timeMs - b.timeMs : a.id.localeCompare(b.id)));

  let sameBrowserRepeatRedemptionsCount = 0;
  let sameBrowserRepeatRevenueCents = 0;
  const repeatSessions = new Set<string>();

  for (const tx of completed) {
    if (seenSessions.has(tx.sessionId)) {
      sameBrowserRepeatRedemptionsCount += 1;
      sameBrowserRepeatRevenueCents += tx.netPaidCents;
      repeatSessions.add(tx.sessionId);
    } else {
      seenSessions.add(tx.sessionId);
    }
  }

  return {
    sameBrowserRepeatRedemptionsCount,
    sameBrowserRepeatRevenueCents,
    sameBrowserRepeatSessionsCount: repeatSessions.size,
  };
}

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
  /** True because break-even requires > 100% of recorded pre-discount qualifying sales under current cost/margin assumptions. */
  cannotBreakEvenAtCurrentVolume: true;
  /** Fixed campaign costs (campaign fee + fixed additional merchant expenses), separate from variable per-visit promotional costs. */
  fixedCampaignCostCents: number;
  /** Observed variable promotional cost per visit (bill discounts + physical reward fulfillment + any additional variable per-visit expense). */
  variableCostPerVisitCents: number;
  /** Modeled gross contribution if 100% of recorded pre-discount sales were genuinely additional: preDiscountSubtotalCents * margin. */
  modeledContributionAt100PctCents: number;
  /** Modeled profit/loss at 100% incrementality at CURRENT recorded volume: contributionAt100Pct - totalCampaignCost (always < 0). */
  modeledProfitAt100PctCents: number;
  /** Modeled ROI at 100% incrementality at CURRENT recorded volume (null if totalCampaignCost === 0). */
  modeledRoiAt100PctPercent: number | null;
  /**
   * Fixed-volume pre-discount revenue gap at 100% incrementality (holding recorded costs constant):
   * breakEvenIncrementalRevenueCents - preDiscountSubtotalCents.
   */
  additionalQualifyingRevenueNeededAt100PctCents: number;
  /** Fixed-volume total pre-discount qualifying revenue needed at 60% incrementality (holding recorded costs constant). */
  requiredTotalRevenueAtBaseline60PctCents: number;
  /** Fixed-volume additional pre-discount revenue needed above current recorded pre-discount revenue at 60% incrementality. */
  additionalRevenueNeededAtBaseline60PctCents: number;
  /** Average pre-discount order required per visit at current visit volume (100% incrementality ceiling). */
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

export interface ModelANetPaidComparison {
  accountingModel: 'model_a_net_paid_legacy';
  estimatedIncrementalNetRevenueCents: number;
  estimatedIncrementalContributionCents: number;
  totalCostExcludingDiscountsCents: number;
  estimatedCampaignProfitCents: number;
  estimatedRoiPercent: number | null;
  /** Positive when Model A overstates profit relative to Model B (caused by uncounted displaced discounts + margin-on-discount distortion). */
  overstatementGapVsModelBCents: number;
}

export interface ModeledCampaignEconomics {
  accountingModel: 'model_b_counterfactual_pre_discount_v2';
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
  /** Recorded pre-discount (gross) qualifying sales. */
  preDiscountQualifyingRevenueCents: number;
  /** Recorded net-paid sales after customer bill discounts (`preDiscount - discounts`). */
  associatedTransactionRevenueCents: number;
  /** Total customer bill discounts deducted ONCE at 100% under Model B. */
  customerBillDiscountsCents: number;
  /** Portion of customer discounts granted on genuinely incremental visits (`discounts * incrementality`). */
  discountsOnIncrementalVisitsCents: number;
  /** Displaced full-price revenue granted to customers who would have purchased anyway (`discounts * (1 - incrementality)`). */
  displacedFullPriceDiscountsCents: number;
  /** Estimated incremental pre-discount sales (`preDiscount * incrementality`). */
  estimatedIncrementalRevenueCents: number;
  /** Estimated incremental gross contribution before promotional discounts & reward costs (`preDiscount * incrementality * margin`). */
  estimatedIncrementalContributionCents: number;
  /** Total promotional & campaign costs (`customerBillDiscounts + physicalFulfillment + campaignFee + additionalExpenses`). */
  totalCampaignCostCents: number;
  /** Direct non-discount cash outlay (`physicalFulfillment + campaignFee + additionalExpenses`). */
  directCashCampaignOutlayCents: number;
  /** Model B Counterfactual Profit = `estimatedIncrementalContribution - customerBillDiscounts - physicalFulfillment - campaignFee - additionalExpenses`. */
  estimatedCampaignProfitCents: number;
  /** Null when totalCampaignCostCents === 0 to prevent division-by-zero distortion. */
  estimatedRoiPercent: number | null;
  /** Null when contributionMarginBps === 0. */
  breakEvenIncrementalRevenueCents: number | null;
  /** Null when preDiscountQualifyingRevenueCents === 0 or contributionMarginBps === 0. */
  breakEvenIncrementalityPercent: number | null;
  /** True when modeled break-even requires > 100% of pre-discount qualifying revenue. */
  breakEvenExceedsAssociatedRevenue: boolean;
  /** Transparent comparison against legacy Model A (net-paid incremental contribution) for auditability. */
  modelAComparison: ModelANetPaidComparison;
  /** Volume-dependent break-even visit projections separating fixed costs from variable per-visit reward & discount costs. */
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
  accountingStandard: 'counterfactual_pre_discount_v2';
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
  'Counterfactual Accounting Default (Model B v2): Pre-discount qualifying sales are multiplied by Assumed Incrementality * Contribution Margin, then ALL promotional discounts (100%: both incremental-visit discounts and displaced full-price revenue on non-incremental visits), physical reward fulfillment costs, campaign fees, and additional expenses are deducted exactly once.',
  'Zero Double-Counting Guarantee: Customer bill discounts are NEVER deducted before applying Contribution Margin AND also charged as an expense. Model B applies margin to pre-discount sales (because variable product costs stay tied to full-price goods) and deducts 100% of bill discounts once.',
  'Actual Net-Paid Sales = Pre-Discount Qualifying Subtotals - Customer Bill Discounts (matches POS register/bank deposits dollar-for-dollar).',
  'Physical Reward Fulfillment Costs = Sum of physical item COGS on completed transactions + unrecoverable physical COGS on refunded transactions (voided recoverable transactions = $0; pure bill-discount rewards = $0 physical COGS).',
  'Total Promotional & Campaign Cost = Customer Bill Discounts + Physical Reward Fulfillment Costs + BaraTrust Campaign Fee + Additional Merchant Expenses.',
  'Estimated Campaign Profit / Loss (Model B) = (Pre-Discount Sales * Assumed Incrementality * Pre-Promo Margin) - Total Promotional & Campaign Cost.',
  'Estimated ROI % (Modeled) = (Estimated Campaign Profit / Total Promotional & Campaign Cost) * 100 (N/A when Total Cost is $0).',
  'Fixed-Volume Break-Even Pre-Discount Incremental Sales = Total Promotional & Campaign Cost / Pre-Promo Margin (N/A when Margin is 0%).',
  'Volume-Dependent Projected Contribution per Visit = (Average Pre-Discount Order * Margin * Incrementality) - Average Discount per Visit - Average Physical Reward Cost per Visit - Additional Variable Cost per Visit.',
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
        `At ${incrementalityPercent}% assumed additional sales, projected gross contribution per visit (${formatMoneyCents(Math.round(avgTx * margin * inc))}) does not exceed the ${formatMoneyCents(Math.round(varCost))} variable promotional cost per redemption (discounts + rewards). Increasing visit volume alone cannot produce break-even under these assumptions.`,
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
  const preDiscountRevenueCents = recorded.preDiscountSubtotalCents;
  const customerDiscountsCents = recorded.customerBillDiscountsCents;
  const associatedRevenueCents = recorded.associatedTransactionRevenueCents; // net paid

  // MODEL B (Counterfactual Default v2):
  // Variable product costs remain tied to full-price goods served; ALL customer discounts
  // (both on incremental visits and displaced full-price sales on non-incremental visits)
  // are deducted exactly ONCE at 100% so merchant profitability is never overstated!
  const estimatedIncrementalRevenueCents = Math.round(
    (preDiscountRevenueCents * incrementalityBps) / 10000
  );
  const estimatedIncrementalContributionCents = Math.round(
    (estimatedIncrementalRevenueCents * contributionMarginBps) / 10000
  );
  const discountsOnIncrementalVisitsCents = Math.round(
    (customerDiscountsCents * incrementalityBps) / 10000
  );
  const displacedFullPriceDiscountsCents =
    customerDiscountsCents - discountsOnIncrementalVisitsCents;

  const directCashCampaignOutlayCents =
    physicalFulfillmentCostCents + fixedCampaignCostCents;
  const totalCampaignCostCents =
    customerDiscountsCents + directCashCampaignOutlayCents;
  const estimatedCampaignProfitCents =
    estimatedIncrementalContributionCents - totalCampaignCostCents;

  // Transparent legacy Model A comparison (for auditability & reconciliation)
  const modelAIncNetRevCents = Math.round(
    (associatedRevenueCents * incrementalityBps) / 10000
  );
  const modelAIncContribCents = Math.round(
    (modelAIncNetRevCents * contributionMarginBps) / 10000
  );
  const modelAProfitCents = modelAIncContribCents - directCashCampaignOutlayCents;
  const modelARoiPercent =
    directCashCampaignOutlayCents > 0
      ? round2((modelAProfitCents / directCashCampaignOutlayCents) * 100)
      : null;
  const modelAComparison: ModelANetPaidComparison = {
    accountingModel: 'model_a_net_paid_legacy',
    estimatedIncrementalNetRevenueCents: modelAIncNetRevCents,
    estimatedIncrementalContributionCents: modelAIncContribCents,
    totalCostExcludingDiscountsCents: directCashCampaignOutlayCents,
    estimatedCampaignProfitCents: modelAProfitCents,
    estimatedRoiPercent: modelARoiPercent,
    overstatementGapVsModelBCents: modelAProfitCents - estimatedCampaignProfitCents,
  };

  const estimatedRoiPercent =
    totalCampaignCostCents > 0
      ? round2((estimatedCampaignProfitCents / totalCampaignCostCents) * 100)
      : null;

  const exactBreakEvenIncrementalRevenueCents =
    contributionMarginBps > 0
      ? (totalCampaignCostCents * 10000) / contributionMarginBps
      : null;

  const breakEvenIncrementalRevenueCents =
    exactBreakEvenIncrementalRevenueCents !== null
      ? Math.round(exactBreakEvenIncrementalRevenueCents)
      : null;

  const breakEvenIncrementalityPercent =
    preDiscountRevenueCents > 0 && exactBreakEvenIncrementalRevenueCents !== null
      ? round2((exactBreakEvenIncrementalRevenueCents / preDiscountRevenueCents) * 100)
      : null;

  const breakEvenExceedsAssociatedRevenue =
    breakEvenIncrementalityPercent !== null && breakEvenIncrementalityPercent > 100;

  // Volume-dependent break-even projections (separating fixed costs from per-redemption variable reward & discount cost)
  let volumeDependentBreakEven: ModeledCampaignEconomics['volumeDependentBreakEven'] = null;
  if (recorded.completedTransactionCount > 0 && recorded.averagePreDiscountSubtotalCents !== null) {
    const exactAvgGrossTxCents = preDiscountRevenueCents / recorded.completedTransactionCount;
    const exactVariablePromoPerVisitCents =
      (physicalFulfillmentCostCents + customerDiscountsCents) / recorded.completedTransactionCount +
      additionalVariablePerVisitCents;

    volumeDependentBreakEven = {
      fixedCampaignCostCents,
      variableCostPerVisitCents: Math.round(exactVariablePromoPerVisitCents),
      at100Pct: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgGrossTxCents,
        contributionMarginBps,
        incrementalityBps: 10000,
        variableCostPerVisitCents: exactVariablePromoPerVisitCents,
      }),
      at60Pct: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgGrossTxCents,
        contributionMarginBps,
        incrementalityBps: 6000,
        variableCostPerVisitCents: exactVariablePromoPerVisitCents,
      }),
      at30Pct: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgGrossTxCents,
        contributionMarginBps,
        incrementalityBps: 3000,
        variableCostPerVisitCents: exactVariablePromoPerVisitCents,
      }),
      atActiveAssumption: computeVolumeDependentBreakEvenProjection({
        fixedCampaignCostCents,
        averageNetTransactionCents: exactAvgGrossTxCents,
        contributionMarginBps,
        incrementalityBps,
        variableCostPerVisitCents: exactVariablePromoPerVisitCents,
      }),
    };
  }

  let structuralBreakEvenAnalysis: StructuralBreakEvenAnalysis | null = null;
  if (
    breakEvenExceedsAssociatedRevenue &&
    exactBreakEvenIncrementalRevenueCents !== null &&
    breakEvenIncrementalRevenueCents !== null &&
    contributionMarginBps > 0 &&
    volumeDependentBreakEven !== null
  ) {
    const modeledContributionAt100PctCents = Math.round(
      (preDiscountRevenueCents * contributionMarginBps) / 10000
    );
    const modeledProfitAt100PctCents =
      modeledContributionAt100PctCents - totalCampaignCostCents;
    const modeledRoiAt100PctPercent =
      totalCampaignCostCents > 0
        ? round2((modeledProfitAt100PctCents / totalCampaignCostCents) * 100)
        : null;
    const additionalQualifyingRevenueNeededAt100PctCents = Math.max(
      0,
      Math.round(exactBreakEvenIncrementalRevenueCents - preDiscountRevenueCents)
    );
    const requiredTotalRevenueAtBaseline60PctCents = Math.round(
      (exactBreakEvenIncrementalRevenueCents * 10000) / 6000
    );
    const additionalRevenueNeededAtBaseline60PctCents = Math.max(
      0,
      Math.round((exactBreakEvenIncrementalRevenueCents * 10000) / 6000 - preDiscountRevenueCents)
    );
    const requiredAvgTransactionAt100PctCents =
      recorded.completedTransactionCount > 0
        ? Math.round(exactBreakEvenIncrementalRevenueCents / recorded.completedTransactionCount)
        : null;
    const maxSustainableCampaignCostAt100PctCents = modeledContributionAt100PctCents;
    const maxSustainableCampaignCostAtBaseline60PctCents = Math.round(
      (preDiscountRevenueCents * 6000 * contributionMarginBps) / (10000 * 10000)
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
    'Associated transaction revenue is observed checkout activity, NOT proven incremental revenue.',
    `Counterfactual Model B assumes ${round2(incrementalityBps / 100)}% incrementality and ${round2(contributionMarginBps / 100)}% pre-promotion margin on full-price sales, then deducts 100% of customer discounts (${formatMoneyCents(discountsOnIncrementalVisitsCents)} on incremental visits + ${formatMoneyCents(displacedFullPriceDiscountsCents)} displaced full-price revenue) once alongside physical fulfillment costs and campaign fees.`,
    'Customer bill discounts are deducted exactly once and are never double-counted.',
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
    accountingModel: 'model_b_counterfactual_pre_discount_v2',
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
    preDiscountQualifyingRevenueCents: preDiscountRevenueCents,
    associatedTransactionRevenueCents: associatedRevenueCents,
    customerBillDiscountsCents: customerDiscountsCents,
    discountsOnIncrementalVisitsCents,
    displacedFullPriceDiscountsCents,
    estimatedIncrementalRevenueCents,
    estimatedIncrementalContributionCents,
    totalCampaignCostCents,
    directCashCampaignOutlayCents,
    estimatedCampaignProfitCents,
    estimatedRoiPercent,
    breakEvenIncrementalRevenueCents,
    breakEvenIncrementalityPercent,
    breakEvenExceedsAssociatedRevenue,
    modelAComparison,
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

  const hasFulfillmentOverride =
    baseAssumptions.overridePhysicalFulfillmentCostCents !== undefined &&
    baseAssumptions.overridePhysicalFulfillmentCostCents !== null;

  let activeKey: ModeledCampaignEconomics['scenarioKey'] = 'CUSTOM';
  let activeLabel = `Custom (${round2(clampInt(baseAssumptions.incrementalityBps, 0, 10000) / 100)}% Assumed Incrementality)`;
  if (!hasFulfillmentOverride && baseAssumptions.incrementalityBps === 3000) {
    activeKey = 'A_30';
    activeLabel = scenarioA.scenarioLabel;
  } else if (!hasFulfillmentOverride && baseAssumptions.incrementalityBps === 6000) {
    activeKey = 'B_60';
    activeLabel = scenarioB.scenarioLabel;
  } else if (!hasFulfillmentOverride && baseAssumptions.incrementalityBps === 8000) {
    activeKey = 'C_80';
    activeLabel = scenarioC.scenarioLabel;
  }

  const activeModel = evaluateModeledEconomics(recorded, baseAssumptions, activeKey, activeLabel);

  return {
    accountingStandard: 'counterfactual_pre_discount_v2',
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

/**
 * Single authoritative plain-English 100%-incrementality ceiling explanation shared across
 * Merchant Dashboard, Business Intelligence, and generated PDF/HTML reports (Phase 3F.5).
 *
 * Guarantees the displayed sales input ALWAYS matches the exact pre-discount subtotal used
 * in `modeledContributionAt100PctCents = round(preDiscountSubtotalCents * margin)` so
 * displayed inputs and calculated outputs can never diverge.
 */
export function buildBreakEvenCeilingExplanation(
  recorded: RecordedFinancialLedgerTotals,
  active: ModeledCampaignEconomics
): string | null {
  const structural = active.structuralBreakEvenAnalysis;
  if (!structural) return null;

  const preDiscountStr = formatMoneyCents(recorded.preDiscountSubtotalCents);
  const netPaidStr = formatMoneyCents(recorded.actualNetPaidCents);
  const discountsStr = formatMoneyCents(recorded.customerBillDiscountsCents);
  const marginPct = active.assumptions.contributionMarginPercent;
  const contribStr = formatMoneyCents(structural.modeledContributionAt100PctCents);
  const totalCostStr = formatMoneyCents(active.totalCampaignCostCents);
  const lossStr = formatMoneyCents(structural.modeledProfitAt100PctCents);

  const salesClause =
    recorded.customerBillDiscountsCents > 0
      ? `${preDiscountStr} in pre-discount qualifying sales (${netPaidStr} net collected after ${discountsStr} in customer bill discounts)`
      : `${preDiscountStr} in pre-discount qualifying sales`;

  return `Even if 100% of the ${salesClause} were brand-new business, ${preDiscountStr} × ${marginPct}% pre-promo margin = ${contribStr} in gross profit contribution minus ${totalCostStr} in total promotional and campaign expenses — still a ${lossStr} modeled loss.`;
}
