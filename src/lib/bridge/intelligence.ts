import {
  buildBreakEvenCeilingExplanation,
  formatMoneyCents,
  type FullCampaignFinancialSummary,
} from '@/lib/bridge/financials';
import { formatPluralCount } from '@/lib/bridge/runtime-environment';

/**
 * BaraTrust Bridge — Deterministic Business Intelligence Engine (Phase 3D.1)
 *
 * Operates strictly on verified campaign records and the shared financial engine.
 * ZERO paid AI APIs, ZERO external inference, ZERO hardcoded merchant names, ZERO manufactured claims.
 *
 * Evidence & Language Standards (Phase 3D.1):
 * - Strictly separates Verified Campaign Observations from Commercial Assumptions & Modeled Estimates.
 * - Customer-facing titles and details use plain business English (no raw DB codes or debug tokens).
 * - Machine-readable `supportingData` is preserved strictly for internal auditability and never printed
 *   raw in merchant-facing PDF reports.
 * - Loyalty conversion explicitly reports BOTH eligible non-member enrollment rate AND overall
 *   invitation conversion rate.
 * - When break-even exceeds 100% of recorded sales, explicitly calculates and explains the 100%
 *   incrementality ceiling loss and concrete structural requirements (revenue, visits, average ticket,
 *   or sustainable cost).
 * - Minimum redemption threshold is a configurable internal review guideline (default 10), never
 *   described as automatic statistical proof.
 */

export type BiVerdict =
  | 'insufficient_evidence'
  | 'discontinue_or_redesign'
  | 'pause_and_investigate'
  | 'adjust_and_repeat'
  | 'expand_carefully';

export interface BiFindingItem {
  id: string;
  title: string;
  detail: string;
  /** Internal audit trace string — preserved in stored snapshots, NEVER printed raw in merchant PDFs. */
  supportingData: string;
  evidenceStatus: 'verified_observation' | 'modeled_estimate' | 'testable_hypothesis';
}

export interface BiRewardBreakdownInput {
  rewardDefinitionId: string;
  title: string;
  isPriceDiscount: boolean;
  maxInventory: number;
  issuedCount: number;
  redeemedCount: number;
  remainingInventory: number;
  actualPhysicalCostCents: number;
  actualDiscountCents: number;
  associatedNetPaidCents: number;
  minSpendCents: number;
}

export interface BiTimingBucketInput {
  label: string;
  redemptionCount: number;
  netPaidCents: number;
}

export interface BiLoyaltyInput {
  loyaltyMode: 'existing_program' | 'baratrust_assisted' | 'none';
  invitations: number;
  accepted: number;
  declined: number;
  existingMembers: number;
  /** Count of invited guests who were NOT already existing loyalty members. */
  eligibleNonMembers: number;
  /** Accepted / eligibleNonMembers * 100 (null when eligibleNonMembers === 0). */
  eligibleEnrollmentRatePercent: number | null;
  /** Accepted / invitations * 100 (null when invitations === 0). */
  overallInvitationConversionPercent: number | null;
  /** Backwards-compatible alias for eligibleEnrollmentRatePercent. */
  conversionRatePercent: number | null;
  /** False when campaign runs anonymously without verified identity linkage. */
  verifiedLinkedRepeatTrackingAvailable?: boolean;
  /** 2nd+ completed redemptions sharing an anonymous browser session in scope. */
  sameBrowserRepeatRedemptionsCount?: number;
  /** Net-paid sales (cents) associated with Same-Browser Repeat Redemptions. */
  sameBrowserRepeatRevenueCents?: number;
  /** Count of distinct anonymous browser sessions with >= 1 repeat redemption. */
  sameBrowserRepeatSessionsCount?: number;
}

export interface BiCampaignAssessmentInput {
  campaignName: string;
  merchantName: string;
  campaignStatus: string;
  businessObjective: string;
  /** Recorded campaign page views, or null when view-tracking data is unavailable. */
  viewsCount: number | null;
  uniqueParticipants: number;
  rewardsIssued: number;
  rewardsRedeemed: number;
  rewardsExpired: number;
  rewardsCancelled: number;
  outstandingEligibleRewards: number;
  remainingIssuanceCapacity: number;
  maxRemainingExposureCents: number;
  budgetWarningReached: boolean;
  financials: FullCampaignFinancialSummary;
  rewards: readonly BiRewardBreakdownInput[];
  timingBuckets: readonly BiTimingBucketInput[];
  loyalty: BiLoyaltyInput;
  /** Configurable internal review guideline for minimum verified redemptions (default 10). */
  minRedemptionsReviewGuideline?: number;
}

export interface BiCampaignAssessment {
  generatedAtIso: string;
  engineVersion: 'phase3d1_deterministic_v2';
  verdict: BiVerdict;
  verdictLabel: string;
  verdictSummary: string;
  mostImportantFinding: string;
  primaryRecommendation: string;
  sufficientEvidence: boolean;
  minimumRedemptionsForActionableReview: number;
  verifiedObservations: BiFindingItem[];
  commercialAssumptionsAndEstimates: BiFindingItem[];
  potentialOpportunities: BiFindingItem[];
  questionsForMerchant: string[];
  recommendedNextActions: string[];
  conditionsForRepeating: string[];
  conditionsForModifyingOrDiscontinuing: string[];
}

export const DEFAULT_MIN_REDEMPTIONS_REVIEW_GUIDELINE = 10;

export function formatBusinessObjectiveLabel(objective: string): string {
  switch (objective) {
    case 'increase_slow_period_traffic':
      return 'Increase Slow-Period Traffic';
    case 'encourage_first_time_visits':
      return 'Encourage First-Time Visits';
    case 'increase_repeat_visits':
      return 'Increase Repeat Visits';
    case 'increase_avg_transaction':
      return 'Increase Average Purchase Size';
    case 'promote_specific_products':
      return 'Promote Featured Items or Services';
    case 'encourage_loyalty_enrollment':
      return 'Encourage Optional Loyalty Enrollment';
    default:
      return 'Generate Measurable In-Store Visits';
  }
}

export function formatLoyaltyModeLabel(
  mode: 'existing_program' | 'baratrust_assisted' | 'none' | string
): string {
  switch (mode) {
    case 'baratrust_assisted':
      return 'BaraTrust-Assisted Optional Loyalty';
    case 'existing_program':
      return 'Existing Merchant Loyalty Program';
    case 'none':
      return 'No Loyalty Invitation Enabled';
    default:
      return 'Optional Loyalty Program';
  }
}

export function formatCampaignStatusLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Active Campaign';
    case 'paused':
      return 'Paused Campaign';
    case 'ended':
      return 'Completed Campaign';
    case 'draft':
      return 'Draft (Not Published)';
    case 'scheduled':
      return 'Scheduled Campaign';
    case 'archived':
      return 'Archived Campaign';
    case 'merchant_summary':
      return 'Merchant-Wide Summary';
    default:
      return 'Campaign Summary';
  }
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

export function generateDeterministicCampaignAssessment(
  input: BiCampaignAssessmentInput,
  now: Date = new Date()
): BiCampaignAssessment {
  const { financials, rewards, timingBuckets, loyalty } = input;
  const rec = financials.recorded;
  const active = financials.activeModel;
  const scenA = financials.scenarios.scenarioA;
  const scenB = financials.scenarios.scenarioB;
  const scenC = financials.scenarios.scenarioC;
  const structural = active.structuralBreakEvenAnalysis;

  const minGuideline = Math.max(
    1,
    Math.round(input.minRedemptionsReviewGuideline ?? DEFAULT_MIN_REDEMPTIONS_REVIEW_GUIDELINE)
  );
  const completedCount = rec.completedTransactionCount;
  const sameBrowserRepeatsCount = Math.max(
    0,
    Math.round(loyalty.sameBrowserRepeatRedemptionsCount ?? 0)
  );
  const redemptionRatePct =
    input.rewardsIssued > 0 ? round1((input.rewardsRedeemed / input.rewardsIssued) * 100) : null;
  const sufficientEvidence = completedCount >= minGuideline;

  const verifiedObservations: BiFindingItem[] = [];
  const commercialAssumptionsAndEstimates: BiFindingItem[] = [];
  const potentialOpportunities: BiFindingItem[] = [];
  const questionsForMerchant: string[] = [];
  const recommendedNextActions: string[] = [];
  const conditionsForRepeating: string[] = [];
  const conditionsForModifyingOrDiscontinuing: string[] = [];

  // ---------------------------------------------------------------------------
  // 1. VERIFIED CAMPAIGN OBSERVATIONS (PLAIN ENGLISH; AUDIT TRACE KEPT INTERNAL)
  // ---------------------------------------------------------------------------
  const viewsPhrase =
    input.viewsCount === null
      ? 'Campaign page view tracking was unavailable for this period; recorded'
      : `Recorded ${formatPluralCount(input.viewsCount, 'campaign view')} across`;
  const completedRatePct =
    input.rewardsIssued > 0 ? round1((completedCount / input.rewardsIssued) * 100) : null;
  const reversalSuffix =
    input.rewardsRedeemed !== completedCount
      ? ` (${formatPluralCount(input.rewardsRedeemed, 'total pass', 'total passes')} scanned including ${rec.voidedTransactionCount} voided and ${rec.refundedTransactionCount} refunded)`
      : '';

  verifiedObservations.push({
    id: 'obs_funnel',
    title: 'Customer participation and verified visits',
    detail:
      input.rewardsIssued === 0
        ? input.viewsCount === null
          ? 'Campaign page view tracking was unavailable and 0 claimed rewards were recorded during this reporting period.'
          : `Recorded ${formatPluralCount(input.viewsCount, 'campaign page view')} and 0 claimed rewards during this reporting period.`
        : `${viewsPhrase} ${formatPluralCount(input.uniqueParticipants, 'estimated browser session')}, resulting in ${formatPluralCount(input.rewardsIssued, 'reward')} claimed and ${formatPluralCount(completedCount, 'verified completed visit')} (${completedRatePct ?? 0}% of claimed rewards completed${reversalSuffix}).`,
    supportingData: `views=${input.viewsCount ?? 'unavailable'}; sessions=${input.uniqueParticipants}; issued=${input.rewardsIssued}; redeemedPasses=${input.rewardsRedeemed}; completedVisits=${completedCount}`,
    evidenceStatus: 'verified_observation',
  });

  if (completedCount === 0) {
    verifiedObservations.push({
      id: 'obs_zero_tx',
      title: 'No completed purchases recorded yet',
      detail: `Sales recorded during reward redemptions totaled $0.00 across 0 completed visits (${rec.voidedTransactionCount} voided, ${rec.refundedTransactionCount} refunded).`,
      supportingData: `completedTx=0; voided=${rec.voidedTransactionCount}; refunded=${rec.refundedTransactionCount}`,
      evidenceStatus: 'verified_observation',
    });
  } else {
    verifiedObservations.push({
      id: 'obs_revenue_and_discounts',
      title: 'Sales recorded during reward redemptions',
      detail: `${formatPluralCount(completedCount, 'completed visit')} generated ${formatMoneyCents(rec.preDiscountSubtotalCents)} in pre-discount order totals, ${formatMoneyCents(rec.customerBillDiscountsCents)} in customer bill discounts, and ${formatMoneyCents(rec.actualNetPaidCents)} in net sales paid by customers (average net purchase of ${formatMoneyCents(rec.averageQualifyingTransactionCents)} per visit).`,
      supportingData: `completedTx=${completedCount}; preDiscountCents=${rec.preDiscountSubtotalCents}; discountCents=${rec.customerBillDiscountsCents}; netPaidCents=${rec.actualNetPaidCents}`,
      evidenceStatus: 'verified_observation',
    });

    const reversalNote =
      rec.refundedTransactionCount > 0 || rec.voidedTransactionCount > 0
        ? ` (${formatMoneyCents(rec.completedPhysicalFulfillmentCostCents)} on completed visits plus ${formatMoneyCents(rec.refundedIncurredFulfillmentCostCents)} in unrecoverable item cost on ${rec.refundedTransactionCount} refunded visit${rec.refundedTransactionCount === 1 ? '' : 's'}; ${rec.voidedTransactionCount} voided order${rec.voidedTransactionCount === 1 ? '' : 's'} had recovered item costs excluded)`
        : ' (customer bill discounts are already subtracted from net sales and are never charged a second time as fulfillment cost)';

    verifiedObservations.push({
      id: 'obs_fulfillment_costs',
      title: 'Recorded reward fulfillment costs',
      detail: `Actual physical reward fulfillment costs totaled ${formatMoneyCents(rec.recordedPhysicalFulfillmentCostCents)}${reversalNote}.`,
      supportingData: `physicalFulfillmentCents=${rec.recordedPhysicalFulfillmentCostCents}; voids=${rec.voidedTransactionCount}; refunds=${rec.refundedTransactionCount}`,
      evidenceStatus: 'verified_observation',
    });

    const classifiedTotal = rec.newCustomerCount + rec.returningCustomerCount;
    const returningSharePct =
      classifiedTotal > 0 ? round1((rec.returningCustomerCount / classifiedTotal) * 100) : null;
    const sameBrowserRepeats = Math.max(0, Math.round(loyalty.sameBrowserRepeatRedemptionsCount ?? 0));
    const sameBrowserRepeatRevCents = Math.max(0, Math.round(loyalty.sameBrowserRepeatRevenueCents ?? 0));
    const verifiedLinkedAvailable =
      loyalty.verifiedLinkedRepeatTrackingAvailable ??
      (loyalty.loyaltyMode !== 'none' || rec.confirmedSubsequentVisitCount > 0);
    const verifiedLinkedSentence = verifiedLinkedAvailable
      ? `${formatPluralCount(rec.confirmedSubsequentVisitCount, 'visit')} ${rec.confirmedSubsequentVisitCount === 1 ? 'was' : 'were'} directly linked to an earlier campaign visit (${formatMoneyCents(rec.confirmedSubsequentVisitRevenueCents)} in net sales).`
      : 'Verified identity-linked repeat visit tracking was unavailable for this anonymous campaign.';
    const sameBrowserSentence =
      sameBrowserRepeats > 0
        ? ` Separately, recorded ${formatPluralCount(sameBrowserRepeats, 'Same-Browser Repeat Redemption')} (${formatMoneyCents(sameBrowserRepeatRevCents)} in associated net sales) from repeat anonymous browser sessions (reflects browser continuity only — shared devices or cleared browser storage can affect this count and it does not prove individual identity or incremental revenue).`
        : ' Separately, 0 Same-Browser Repeat Redemptions ($0.00) were observed across anonymous browser sessions during this period.';

    verifiedObservations.push({
      id: 'obs_customer_mix',
      title: 'New versus returning visitors and repeat visits',
      detail: `Staff-recorded checkouts included ${formatPluralCount(rec.newCustomerCount, 'new visitor')}, ${formatPluralCount(rec.returningCustomerCount, 'returning customer')} (${formatMoneyCents(rec.returningCustomerRevenueCents)} in net sales), and ${formatPluralCount(rec.unknownCustomerCount, 'unclassified visit')}.${returningSharePct !== null ? ` Returning customers represented ${returningSharePct}% of classified visits.` : ''} ${verifiedLinkedSentence}${sameBrowserSentence}`,
      supportingData: `new=${rec.newCustomerCount}; returning=${rec.returningCustomerCount}; unknown=${rec.unknownCustomerCount}; linkedSubsequent=${verifiedLinkedAvailable ? rec.confirmedSubsequentVisitCount : 'unavailable'}; sameBrowserRepeats=${sameBrowserRepeats}; sameBrowserRepeatRevCents=${sameBrowserRepeatRevCents}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // Peak timing observation (only when redemptions exist)
  const sortedBuckets = [...timingBuckets].sort((a, b) => b.redemptionCount - a.redemptionCount);
  const peakBucket = sortedBuckets[0];
  const quietestBucket = sortedBuckets.length > 1 ? sortedBuckets[sortedBuckets.length - 1] : null;
  const peakSharePct =
    peakBucket && completedCount > 0
      ? round1((peakBucket.redemptionCount / completedCount) * 100)
      : null;

  if (peakBucket && peakBucket.redemptionCount > 0 && peakSharePct !== null) {
    verifiedObservations.push({
      id: 'obs_timing',
      title: 'Busiest redemption time window',
      detail: `The highest redemption concentration occurred during ${peakBucket.label}, accounting for ${peakBucket.redemptionCount} of ${formatPluralCount(completedCount, 'verified visit')} (${peakSharePct}% of visits and ${formatMoneyCents(peakBucket.netPaidCents)} in net sales)${quietestBucket ? `, compared with ${formatPluralCount(quietestBucket.redemptionCount, 'visit')} during ${quietestBucket.label}` : ''}.`,
      supportingData: `peakWindow=${peakBucket.label}; count=${peakBucket.redemptionCount}; sharePct=${peakSharePct}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // Loyalty observation — explicitly distinguishes eligible non-member conversion vs total invitation conversion
  if (loyalty.loyaltyMode !== 'none' && loyalty.invitations > 0) {
    const eligibleSummary =
      loyalty.eligibleNonMembers > 0 && loyalty.eligibleEnrollmentRatePercent !== null
        ? `${loyalty.accepted} of ${formatPluralCount(loyalty.eligibleNonMembers, 'eligible non-member')} enrolled (${loyalty.eligibleEnrollmentRatePercent}%)`
        : '0 eligible non-members were available to enroll (all invited guests were already existing members)';
    const overallSummary =
      loyalty.overallInvitationConversionPercent !== null
        ? `${loyalty.accepted} of ${formatPluralCount(loyalty.invitations, 'total invitation')} resulted in enrollment (${loyalty.overallInvitationConversionPercent}%)`
        : 'overall invitation conversion is N/A';

    verifiedObservations.push({
      id: 'obs_loyalty',
      title: 'Optional loyalty invitation results',
      detail: `Presented ${formatPluralCount(loyalty.invitations, 'optional loyalty invitation')} (${formatLoyaltyModeLabel(loyalty.loyaltyMode)}): ${eligibleSummary}, and ${overallSummary}. ${formatPluralCount(loyalty.declined, 'guest')} declined while keeping their earned reward, and ${loyalty.existingMembers} ${loyalty.existingMembers === 1 ? 'was' : 'were'} already existing ${loyalty.existingMembers === 1 ? 'member' : 'members'}. First-time sign-ups are never counted as returning visits.`,
      supportingData: `mode=${loyalty.loyaltyMode}; invitations=${loyalty.invitations}; eligibleNonMembers=${loyalty.eligibleNonMembers}; accepted=${loyalty.accepted}; declined=${loyalty.declined}; existing=${loyalty.existingMembers}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // Inventory exhaustion observation
  if (input.rewardsIssued > 0 && input.remainingIssuanceCapacity === 0) {
    verifiedObservations.push({
      id: 'obs_exhausted',
      title: 'Configured reward inventory fully claimed',
      detail: `All ${input.rewardsIssued} configured rewards have been claimed. ${input.outstandingEligibleRewards} previously issued passes remain valid and redeemable under the campaign stop policy.`,
      supportingData: `remainingCapacity=0; outstandingEligible=${input.outstandingEligibleRewards}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // ---------------------------------------------------------------------------
  // 2. COMMERCIAL ASSUMPTIONS & MODELED ESTIMATES (PLAIN ENGLISH — MODEL B)
  // ---------------------------------------------------------------------------
  const costBreakdownParts: string[] = [];
  if (rec.customerBillDiscountsCents > 0) {
    costBreakdownParts.push(
      `${formatMoneyCents(rec.customerBillDiscountsCents)} customer bill discounts (${formatMoneyCents(active.discountsOnIncrementalVisitsCents)} on incremental visits + ${formatMoneyCents(active.displacedFullPriceDiscountsCents)} displaced full-price revenue on non-incremental visits)`
    );
  }
  costBreakdownParts.push(
    `${formatMoneyCents(active.assumptions.physicalFulfillmentCostCents)} physical reward fulfillment cost`
  );
  costBreakdownParts.push(
    `${formatMoneyCents(active.assumptions.campaignFeeCents)} BaraTrust campaign fee`
  );
  costBreakdownParts.push(
    `${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} additional merchant expenses`
  );
  const costBreakdownText = costBreakdownParts.join(' + ');

  commercialAssumptionsAndEstimates.push({
    id: 'est_active_model',
    title: sufficientEvidence
      ? `Baseline modeled financial outcome (${active.assumptions.incrementalityPercent}% estimated additional sales)`
      : `Illustrative financial model (${active.assumptions.incrementalityPercent}% assumed additional sales — too early for ROI conclusions)`,
    detail: `Using counterfactual pre-discount accounting (Model B), if ${active.assumptions.incrementalityPercent}% of the ${formatMoneyCents(rec.preDiscountSubtotalCents)} in pre-discount qualifying sales were genuinely additional business and your profit margin before rewards is ${active.assumptions.contributionMarginPercent}%, estimated additional pre-discount sales would be ${formatMoneyCents(active.estimatedIncrementalRevenueCents)} and estimated gross contribution would be ${formatMoneyCents(active.estimatedIncrementalContributionCents)}. Deducting ${formatMoneyCents(active.totalCampaignCostCents)} in total promotional and campaign expenses (${costBreakdownText} — each deducted exactly once), the modeled result is ${formatMoneyCents(active.estimatedCampaignProfitCents)}${active.estimatedRoiPercent !== null ? ` (${active.estimatedRoiPercent}% modeled return)` : ''}.`,
    supportingData: `model=${active.accountingModel}; incrementalityPct=${active.assumptions.incrementalityPercent}; marginPct=${active.assumptions.contributionMarginPercent}; totalCostCents=${active.totalCampaignCostCents}; profitCents=${active.estimatedCampaignProfitCents}; legacyModelAProfitCents=${active.modelAComparison.estimatedCampaignProfitCents}`,
    evidenceStatus: 'modeled_estimate',
  });

  if (structural) {
    const v100 = structural.volumeDependentBreakEven.at100Pct;
    const v60 = structural.volumeDependentBreakEven.at60Pct;
    const v30 = structural.volumeDependentBreakEven.at30Pct;
    const volumeProjectionSentence = v60.cannotBreakEvenByVolumeAlone
      ? v60.unprofitableVolumeReason ||
        'Increasing visit volume alone cannot produce break-even because variable promotional costs equal or exceed projected contribution per visit.'
      : `Accounting for both fixed campaign expenses (${formatMoneyCents(structural.fixedCampaignCostCents)}) and variable promotional cost per redemption (${formatMoneyCents(structural.variableCostPerVisitCents)}/visit), volume-dependent break-even requires ${v100.requiredTotalVisits !== null ? formatPluralCount(v100.requiredTotalVisits, 'visit') : 'unreachable visits'} at 100% additional sales, ${v60.requiredTotalVisits !== null ? formatPluralCount(v60.requiredTotalVisits, 'visit') : 'unreachable visits'} at 60%, or ${v30.requiredTotalVisits !== null ? formatPluralCount(v30.requiredTotalVisits, 'visit') : 'cannot break even by volume alone'} at 30%.`;
    const ceilingSentence =
      buildBreakEvenCeilingExplanation(rec, active) ??
      `Even if 100% of the ${formatMoneyCents(rec.preDiscountSubtotalCents)} in pre-discount qualifying sales were brand-new business, ${formatMoneyCents(rec.preDiscountSubtotalCents)} × ${active.assumptions.contributionMarginPercent}% pre-promo margin = ${formatMoneyCents(structural.modeledContributionAt100PctCents)} in gross profit contribution minus ${formatMoneyCents(active.totalCampaignCostCents)} in total promotional and campaign expenses — still a ${formatMoneyCents(structural.modeledProfitAt100PctCents)} modeled loss.`;

    commercialAssumptionsAndEstimates.push({
      id: 'est_structural_break_even',
      title: 'Why current sales volume cannot break even under current costs',
      detail: `Holding recorded promotional costs constant, fixed-volume break-even requires ${formatMoneyCents(active.breakEvenIncrementalRevenueCents)} in genuinely additional pre-discount sales (${active.breakEvenIncrementalityPercent}% of recorded pre-discount volume), which exceeds 100% of recorded sales. ${ceilingSentence} ${volumeProjectionSentence} Alternatively, keeping total promotional and campaign costs at or below ${formatMoneyCents(structural.maxSustainableCampaignCostAt100PctCents)} (at 100%) or ${formatMoneyCents(structural.maxSustainableCampaignCostAtBaseline60PctCents)} (at 60%) would be required at current volume.`,
      supportingData: `breakEvenPct=${active.breakEvenIncrementalityPercent}; profitAt100PctCents=${structural.modeledProfitAt100PctCents}; fixedCostCents=${structural.fixedCampaignCostCents}; varCostPerVisitCents=${structural.variableCostPerVisitCents}; reqVisits100=${v100.requiredTotalVisits}; reqVisits60=${v60.requiredTotalVisits}; reqVisits30=${v30.requiredTotalVisits}`,
      evidenceStatus: 'modeled_estimate',
    });
  } else {
    commercialAssumptionsAndEstimates.push({
      id: 'est_scenario_sensitivity',
      title: 'How estimated profit changes across three scenarios (30% / 60% / 80% additional sales)',
      detail: `Conservative (30% additional): ${formatMoneyCents(scenA.estimatedCampaignProfitCents)} | Baseline (60% additional): ${formatMoneyCents(scenB.estimatedCampaignProfitCents)} | Strong Lift (80% additional): ${formatMoneyCents(scenC.estimatedCampaignProfitCents)}. ${active.breakEvenIncrementalityPercent !== null ? `Breaking even requires approximately ${active.breakEvenIncrementalityPercent}% of pre-discount qualifying sales (${formatMoneyCents(active.breakEvenIncrementalRevenueCents)}) to be genuinely additional business.` : 'Break-even share cannot be computed until completed purchases and a positive profit margin are entered.'}`,
      supportingData: `scenACents=${scenA.estimatedCampaignProfitCents}; scenBCents=${scenB.estimatedCampaignProfitCents}; scenCCents=${scenC.estimatedCampaignProfitCents}; breakEvenPct=${active.breakEvenIncrementalityPercent ?? 'N/A'}`,
      evidenceStatus: 'modeled_estimate',
    });
  }

  if (active.assumptions.additionalMerchantExpensesCents > 0) {
    commercialAssumptionsAndEstimates.push({
      id: 'est_extra_expenses',
      title: 'Impact of additional merchant advertising and operating expenses',
      detail: `Additional recorded merchant expenses of ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} raise the sales required to break even and directly reduce modeled profitability.`,
      supportingData: `additionalExpensesCents=${active.assumptions.additionalMerchantExpensesCents}`,
      evidenceStatus: 'modeled_estimate',
    });
  }

  // ---------------------------------------------------------------------------
  // 3. VERDICT, CONTEXTUAL OPPORTUNITIES & NEXT STEPS (ZERO HARDCODED NAMES)
  // ---------------------------------------------------------------------------
  let verdict: BiVerdict;
  let verdictLabel: string;
  let verdictSummary: string;
  let mostImportantFinding: string;
  let primaryRecommendation: string;

  if (!sufficientEvidence) {
    verdict = 'insufficient_evidence';
    verdictLabel = 'Too Early to Judge — Gather More Activity First';
    verdictSummary = `Only ${formatPluralCount(completedCount, 'verified redemption')} ${completedCount === 1 ? 'has' : 'have'} been recorded so far, which is below BaraTrust's internal review guideline of ${minGuideline} verified redemptions (a practical directional checkpoint, not a guarantee of statistical certainty). Modeled financial outcomes remain illustrative only until more customer activity is observed.`;
    const viewTrackingNote =
      input.viewsCount === null
        ? ', particularly because campaign page view tracking is unavailable for this period'
        : '';
    const sameBrowserRepeatPhrase =
      sameBrowserRepeatsCount > 0
        ? `, including ${formatPluralCount(sameBrowserRepeatsCount, 'same-browser repeat redemption')}`
        : '';
    mostImportantFinding =
      input.rewardsIssued > 0
        ? `${formatPluralCount(input.rewardsIssued, 'reward')} ${input.rewardsIssued === 1 ? 'was' : 'were'} claimed across ${formatPluralCount(input.uniqueParticipants, 'anonymous browser session')}, with ${formatPluralCount(completedCount, 'completed redemption')} in store so far${sameBrowserRepeatPhrase} (${formatMoneyCents(rec.actualNetPaidCents)} net collected on ${formatMoneyCents(rec.preDiscountSubtotalCents)} pre-discount sales). Activity volume is still too small to draw conclusions about offer economics, distribution reach, or redemption follow-through${viewTrackingNote}.`
        : input.viewsCount === null
          ? 'No rewards have been claimed or redeemed yet, and campaign page view tracking is unavailable for this period. Activity is still too early to diagnose distribution reach or evaluate commercial results.'
          : `No rewards have been claimed or redeemed yet (${formatPluralCount(input.viewsCount, 'campaign view')} recorded). Activity is still too early to evaluate commercial results; confirm campaign visibility before drawing conclusions.`;
    primaryRecommendation = `Do not spend additional budget or redesign reward values yet. Allow normal customer activity to build while keeping signage visible and staff familiar with checkout, then reassess once the campaign reaches at least ${minGuideline} verified redemptions or completes 2–4 weeks of active promotion.`;

    potentialOpportunities.push({
      id: 'opp_distribution_reach',
      title: 'Confirm early campaign visibility and checkout readiness as activity builds',
      detail: `With ${input.viewsCount === null ? 'campaign page view tracking unavailable' : formatPluralCount(input.viewsCount, 'view')}, ${formatPluralCount(input.rewardsIssued, 'pass', 'passes')} claimed, and ${formatPluralCount(completedCount, 'redemption')}, current volume is too small to identify a bottleneck or evaluate offer appeal. Confirming QR signage visibility and front-counter familiarity is a simple, zero-cost check while normal customer activity builds.`,
      supportingData: `views=${input.viewsCount ?? 'unavailable'}; issued=${input.rewardsIssued}; redeemed=${completedCount}`,
      evidenceStatus: 'testable_hypothesis',
    });

    questionsForMerchant.push(
      'Where are QR signs, table tents, or social links currently placed, and how many customers see them on an average day?',
      'Have counter staff been reminding shoppers about the offer, or has anyone had trouble claiming or scanning a pass?',
      'Are the eligible days, hours, or minimum purchase threshold creating unintentional friction for typical midweek shoppers?'
    );
    recommendedNextActions.push(
      `Hold off on additional promotional spend or reward changes until distribution reach is confirmed and at least ${minGuideline} verified redemptions are recorded (reassessment checkpoint).`,
      'Audit in-store QR signage placement at the entrance and register, share the campaign link on local social channels, and run a 2-minute refresher with counter staff.',
      'Re-evaluate campaign performance after 2–4 active weeks of confirmed visibility to decide whether the offer resonates.'
    );
    conditionsForRepeating.push(
      `Confirmed active distribution producing at least ${minGuideline}+ verified redemptions at a sustainable average purchase size.`
    );
    conditionsForModifyingOrDiscontinuing.push(
      `If signage, social sharing, and staff prompts are active for 2–4 weeks and verified redemptions still remain below ${minGuideline}, test a simpler offer or discontinue the campaign.`
    );
  } else {
    const classifiedTotal = rec.newCustomerCount + rec.returningCustomerCount;
    const returningSharePct =
      classifiedTotal > 0 ? (rec.returningCustomerCount / classifiedTotal) * 100 : 0;

    // Pattern A: High returning-customer concentration / cannibalization hypothesis
    if (classifiedTotal >= 5 && returningSharePct >= 55) {
      potentialOpportunities.push({
        id: 'opp_cannibalization',
        title: 'High share of returning customers may indicate discounted regular visits',
        detail: `${round1(returningSharePct)}% of classified redemptions came from returning customers (${rec.returningCustomerCount} of ${classifiedTotal} classified visits). If those regulars would have visited during the same hours anyway, the true share of genuinely additional sales is likely closer to 30% than 60%. Verify whether regulars shifted their visit into quieter off-peak capacity or simply used a reward on an existing habit.`,
        supportingData: `returning=${rec.returningCustomerCount}; new=${rec.newCustomerCount}; returningSharePct=${round1(returningSharePct)}`,
        evidenceStatus: 'testable_hypothesis',
      });
      questionsForMerchant.push(
        'Did returning customers who redeemed this offer shift into quieter off-peak slots that would otherwise sit unused, or were they regulars receiving a reward on visits they already make every week?'
      );
    }

    // Pattern B: Timing concentration during slow-period traffic campaigns (NEVER assumes lower redemptions = spare capacity!)
    if (
      input.businessObjective === 'increase_slow_period_traffic' &&
      peakBucket &&
      quietestBucket &&
      peakSharePct !== null &&
      peakSharePct >= 55 &&
      completedCount >= minGuideline
    ) {
      potentialOpportunities.push({
        id: 'opp_timing_shift',
        title: `Redemptions clustered during ${peakBucket.label} rather than ${quietestBucket.label}`,
        detail: `${peakSharePct}% of verified visits (${peakBucket.redemptionCount} of ${completedCount}) occurred during ${peakBucket.label}, while ${quietestBucket.label} recorded only ${formatPluralCount(quietestBucket.redemptionCount, 'redemption')}. Lower redemption volume establishes only lower recorded promotional activity — it does not prove available seating, staffing, or profitable spare capacity. Hypothesis to test with the owner: if ${quietestBucket.label} genuinely has unutilized capacity, targeted reminders or adjusted eligible hours could test shifting demand into that period.`,
        supportingData: `peak=${peakBucket.label}:${peakBucket.redemptionCount}; quiet=${quietestBucket.label}:${quietestBucket.redemptionCount}`,
        evidenceStatus: 'testable_hypothesis',
      });
      questionsForMerchant.push(
        `Did your business have profitable spare seating, kitchen, bay, or staffing capacity during ${quietestBucket.label} compared with ${peakBucket.label}?`
      );
    }

    // Pattern C: Additional advertising/operating expense pressure
    if (active.assumptions.additionalMerchantExpensesCents > 0) {
      potentialOpportunities.push({
        id: 'opp_ad_spend_efficiency',
        title: 'Additional advertising spend significantly raised the break-even bar',
        detail: `Adding ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} in extra expenses pushed total campaign costs to ${formatMoneyCents(active.totalCampaignCostCents)}. Before paying for outside ads again, verify whether those ads drove measurable new-customer visits rather than reaching existing regulars.`,
        supportingData: `extraExpensesCents=${active.assumptions.additionalMerchantExpensesCents}; totalCostCents=${active.totalCampaignCostCents}`,
        evidenceStatus: 'testable_hypothesis',
      });
      questionsForMerchant.push(
        `Did the ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} in additional advertising reach genuinely new local prospects, and how much unused capacity remained open during promotional hours?`
      );
    }

    // Pattern D: Reward cost concentration or weak reward conversion
    const totalActualRewardCost = rewards.reduce(
      (sum, r) => sum + r.actualPhysicalCostCents + r.actualDiscountCents,
      0
    );
    for (const r of rewards) {
      const rewardCost = r.actualPhysicalCostCents + r.actualDiscountCents;
      if (totalActualRewardCost > 0 && rewards.length > 1 && rewardCost / totalActualRewardCost >= 0.45) {
        potentialOpportunities.push({
          id: `opp_cost_conc_${r.rewardDefinitionId}`,
          title: `Promotional cost concentrated in "${r.title}"`,
          detail: `"${r.title}" accounted for ${round1((rewardCost / totalActualRewardCost) * 100)}% of combined reward fulfillment and bill-discount value (${formatMoneyCents(rewardCost)} across ${formatPluralCount(r.redeemedCount, 'redemption')}). Testing a lower-cost complimentary item or slightly higher minimum spend on this reward could improve margins without eliminating customer appeal.`,
          supportingData: `rewardCostCents=${rewardCost}; totalRewardCostCents=${totalActualRewardCost}; redeemed=${r.redeemedCount}`,
          evidenceStatus: 'testable_hypothesis',
        });
      }
      if (r.issuedCount >= 10 && r.redeemedCount / r.issuedCount < 0.1) {
        potentialOpportunities.push({
          id: `opp_low_redemption_${r.rewardDefinitionId}`,
          title: `Low redemption follow-through on "${r.title}"`,
          detail: `"${r.title}" was claimed ${r.issuedCount} times but redeemed only ${r.redeemedCount} times (${round1((r.redeemedCount / r.issuedCount) * 100)}%). The ${formatMoneyCents(r.minSpendCents)} minimum purchase requirement or offer wording may be limiting in-store follow-through.`,
          supportingData: `issued=${r.issuedCount}; redeemed=${r.redeemedCount}; minSpendCents=${r.minSpendCents}`,
          evidenceStatus: 'testable_hypothesis',
        });
      }
    }

    // Pattern E: Low average ticket size
    if (rec.averageQualifyingTransactionCents !== null && rec.averageQualifyingTransactionCents < 2500) {
      potentialOpportunities.push({
        id: 'opp_min_spend',
        title: 'Small average purchase size limits contribution per visit',
        detail: `Average net customer spend was ${formatMoneyCents(rec.averageQualifyingTransactionCents)}. Testing a slightly higher minimum purchase threshold could raise gross profit per redemption, though it may also reduce total redemption count.`,
        supportingData: `avgNetPaidCents=${rec.averageQualifyingTransactionCents}; completedTx=${completedCount}`,
        evidenceStatus: 'testable_hypothesis',
      });
    }

    // Pattern F: Elevated void/refund rate
    const totalAttempts = completedCount + rec.voidedTransactionCount + rec.refundedTransactionCount;
    if (totalAttempts > 0 && (rec.voidedTransactionCount + rec.refundedTransactionCount) / totalAttempts >= 0.1) {
      potentialOpportunities.push({
        id: 'opp_reversals',
        title: 'Higher-than-normal void or refund activity on promotional checkouts',
        detail: `${formatPluralCount(rec.voidedTransactionCount, 'void')} and ${formatPluralCount(rec.refundedTransactionCount, 'refund')} occurred (${round1(((rec.voidedTransactionCount + rec.refundedTransactionCount) / totalAttempts) * 100)}% of checkout attempts), leaving ${formatMoneyCents(rec.refundedIncurredFulfillmentCostCents)} in unrecoverable reward fulfillment cost.`,
        supportingData: `voids=${rec.voidedTransactionCount}; refunds=${rec.refundedTransactionCount}; incurredRefundCents=${rec.refundedIncurredFulfillmentCostCents}`,
        evidenceStatus: 'verified_observation',
      });
      questionsForMerchant.push(
        'What operational or customer issue led to the voided or refunded promotional transactions?'
      );
    }

    // Pattern G: Strong online claims vs weak in-store follow-through
    if (input.rewardsIssued >= 25 && redemptionRatePct !== null && redemptionRatePct < 15) {
      potentialOpportunities.push({
        id: 'opp_weak_redemption',
        title: 'Strong online claims but low in-store redemption rate',
        detail: `${formatPluralCount(input.rewardsIssued, 'reward')} ${input.rewardsIssued === 1 ? 'was' : 'were'} claimed online (across ${formatPluralCount(input.uniqueParticipants, 'anonymous browser session')}), yet only ${redemptionRatePct}% resulted in an in-store redemption. Eligible hours, expiration length, or reminder cadence may be limiting follow-through.`,
        supportingData: `issued=${input.rewardsIssued}; redeemed=${input.rewardsRedeemed}; ratePct=${redemptionRatePct}`,
        evidenceStatus: 'testable_hypothesis',
      });
    }

    // Pattern H: Loyalty traction (uses BOTH eligible non-member rate and overall invitation rate!)
    if (
      loyalty.loyaltyMode !== 'none' &&
      loyalty.eligibleNonMembers >= 10 &&
      (loyalty.eligibleEnrollmentRatePercent ?? 0) >= 25
    ) {
      potentialOpportunities.push({
        id: 'opp_loyalty_traction',
        title: 'Strong voluntary loyalty sign-up rate among eligible non-members',
        detail: `${loyalty.accepted} of ${loyalty.eligibleNonMembers} eligible non-members enrolled (${loyalty.eligibleEnrollmentRatePercent}% eligible conversion; ${loyalty.overallInvitationConversionPercent ?? 0}% across all ${loyalty.invitations} invitations including ${loyalty.existingMembers} existing members). Ongoing observation is still needed to measure whether new enrollees return without a discount.`,
        supportingData: `accepted=${loyalty.accepted}; eligibleNonMembers=${loyalty.eligibleNonMembers}; invitations=${loyalty.invitations}`,
        evidenceStatus: 'verified_observation',
      });
    }

    // Determine Honest Commercial Verdict
    if (structural || (scenB.estimatedCampaignProfitCents < 0 && scenC.estimatedCampaignProfitCents <= 0)) {
      verdict = 'discontinue_or_redesign';
      verdictLabel = 'Do Not Repeat As-Is — Costs Exceed Modeled Contribution';

      if (structural) {
        const v100 = structural.volumeDependentBreakEven.at100Pct;
        const v60 = structural.volumeDependentBreakEven.at60Pct;
        const v30 = structural.volumeDependentBreakEven.at30Pct;
        const visitTargetPhrase = v60.cannotBreakEvenByVolumeAlone
          ? 'a redesigned offer (at 60% additional sales, variable promotional cost exceeds projected contribution per visit so increasing volume alone cannot break even)'
          : `materially higher volume (${v100.requiredTotalVisits !== null ? formatPluralCount(v100.requiredTotalVisits, 'visit') : 'more visits'} at 100% additional sales, ${v60.requiredTotalVisits !== null ? formatPluralCount(v60.requiredTotalVisits, 'visit') : 'unreachable'} at 60%, or ${v30.requiredTotalVisits !== null ? formatPluralCount(v30.requiredTotalVisits, 'visit') : 'unreachable by volume alone'} at 30%, factoring in ${formatMoneyCents(structural.variableCostPerVisitCents)}/visit variable promotional cost)`;

        verdictSummary = `Recorded pre-discount qualifying sales (${formatMoneyCents(rec.preDiscountSubtotalCents)}; ${formatMoneyCents(rec.actualNetPaidCents)} net paid) cannot cover total promotional and campaign expenses (${formatMoneyCents(active.totalCampaignCostCents)}) under a ${active.assumptions.contributionMarginPercent}% pre-promo margin — even if 100% of visits were brand-new, the campaign still produces a modeled loss of ${formatMoneyCents(Math.abs(structural.modeledProfitAt100PctCents))} (${formatMoneyCents(rec.preDiscountSubtotalCents)} × ${active.assumptions.contributionMarginPercent}% = ${formatMoneyCents(structural.modeledContributionAt100PctCents)} contribution minus ${formatMoneyCents(active.totalCampaignCostCents)} cost).`;
        mostImportantFinding = `${buildBreakEvenCeilingExplanation(rec, active) || ''}${returningSharePct >= 55 ? ` This shortfall is compounded by ${round1(returningSharePct)}% returning-customer usage.` : ''}`;
        primaryRecommendation = `Pause and do not repeat this campaign structure. To become financially viable, the promotion would need ${visitTargetPhrase}, a higher average pre-discount purchase size, or total costs reduced below ${formatMoneyCents(structural.maxSustainableCampaignCostAt100PctCents)}.`;
      } else {
        verdictSummary = `Even under an optimistic 80% additional-sales assumption, modeled profit is ${formatMoneyCents(scenC.estimatedCampaignProfitCents)} against ${formatMoneyCents(scenB.totalCampaignCostCents)} in campaign expenses. Do not repeat this structure without material changes.`;
        mostImportantFinding = `Total campaign expenses (${formatMoneyCents(scenB.totalCampaignCostCents)}) exceed modeled gross contribution across all three scenarios (30%, 60%, and 80% additional sales).`;
        primaryRecommendation = `Stop further spending under the current offer and cost structure until minimum spend, reward costs, and non-regular customer reach are materially redesigned.`;
      }

      recommendedNextActions.push(
        'Do not spend additional budget repeating the current campaign structure as-is.',
        ...(active.assumptions.additionalMerchantExpensesCents > 0
          ? [
              `Eliminate or validate the ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} in additional advertising expense before running another promotion.`,
            ]
          : []),
        ...(returningSharePct >= 55
          ? [
              'Investigate whether returning customers shifted into unused off-peak capacity or simply discounted visits they already make.',
            ]
          : []),
        structural
          ? structural.volumeDependentBreakEven.at60Pct.cannotBreakEvenByVolumeAlone
            ? `Redesign reward economics before repeating: at 60% additional sales, projected contribution per visit does not exceed the ${formatMoneyCents(structural.variableCostPerVisitCents)}/visit variable promotional cost, so higher volume alone cannot reach break-even.`
            : `Only consider a redesigned test if a realistic path exists to reach ${formatPluralCount(structural.volumeDependentBreakEven.at60Pct.requiredTotalVisits ?? 0, 'visit')} at 60% additional sales (${formatPluralCount(structural.volumeDependentBreakEven.at100Pct.requiredTotalVisits ?? 0, 'visit')} at 100%; ${structural.volumeDependentBreakEven.at30Pct.requiredTotalVisits !== null ? formatPluralCount(structural.volumeDependentBreakEven.at30Pct.requiredTotalVisits, 'visit') : 'unreachable'} at 30%) or reduce total campaign expenses below ${formatMoneyCents(structural.maxSustainableCampaignCostAtBaseline60PctCents)}.`
          : 'Rework offer economics (higher minimum spend, lower-cost reward, or tighter new-customer targeting) or discontinue the campaign.'
      );
    } else if (
      active.estimatedCampaignProfitCents < 0 ||
      (classifiedTotal >= 5 && returningSharePct >= 65 && scenB.estimatedCampaignProfitCents < 5000)
    ) {
      verdict = 'pause_and_investigate';
      verdictLabel = 'Pause and Investigate Before Repeating';
      verdictSummary = `Under the active modeling assumption (${active.assumptions.incrementalityPercent}% additional sales), estimated profit is ${formatMoneyCents(active.estimatedCampaignProfitCents)} and break-even requires ${active.breakEvenIncrementalityPercent !== null ? `${active.breakEvenIncrementalityPercent}%` : 'an unreached share'} of recorded sales to be genuinely additional. Verify baseline store lift and regular-customer overlap before repeating.`;
      mostImportantFinding = `Campaign profitability depends heavily on how many visits were genuinely additional (break-even requires ${active.breakEvenIncrementalityPercent ?? 'N/A'}% additional sales).`;
      primaryRecommendation = 'Pause additional spending until register totals from comparable non-campaign weeks confirm genuine incremental sales.';

      recommendedNextActions.push(
        'Compare total register sales on campaign days against the four preceding non-campaign weeks before deciding to repeat.',
        'Review returning-customer overlap, extra expenses, and reward fulfillment costs before authorizing another run.'
      );
    } else if (scenB.estimatedCampaignProfitCents >= 0 && scenA.estimatedCampaignProfitCents < 0) {
      verdict = 'adjust_and_repeat';
      verdictLabel = 'Adjust and Repeat in a Controlled Follow-Up';
      verdictSummary = `Under the baseline assumption (60% genuinely additional sales), modeled profit is ${formatMoneyCents(scenB.estimatedCampaignProfitCents)} (${scenB.estimatedRoiPercent ?? 0}% modeled return), while the conservative 30% scenario shows ${formatMoneyCents(scenA.estimatedCampaignProfitCents)}. A controlled follow-up with targeted adjustments is justified once baseline weekday register sales are verified.`;
      mostImportantFinding = `${completedCount} verified visits generated ${formatMoneyCents(rec.actualNetPaidCents)} in net sales against ${formatMoneyCents(active.totalCampaignCostCents)} in campaign expenses (break-even requires ${active.breakEvenIncrementalityPercent ?? 'N/A'}% genuinely additional sales)${peakBucket && peakSharePct !== null && peakSharePct >= 55 ? `, with ${peakSharePct}% of visits concentrated during ${peakBucket.label}` : ''}.`;
      primaryRecommendation = `Confirm total register lift against prior non-campaign weeks, then run a controlled follow-up testing lower-cost rewards${peakBucket && quietestBucket && peakSharePct !== null && peakSharePct >= 55 ? ` and — only if you confirm spare profitable capacity during ${quietestBucket.label} — testing incentives for that earlier window` : ''}.`;

      recommendedNextActions.push(
        'Compare total store sales on promotional days against the same weekdays in the four weeks prior to confirm genuine lift.',
        ...(peakBucket && quietestBucket && peakSharePct !== null && peakSharePct >= 55
          ? [
              `Hypothesis to confirm with your team: verify whether ${quietestBucket.label} has profitable spare capacity; if so, test shifting redemptions from ${peakBucket.label} into ${quietestBucket.label}.`,
            ]
          : []),
        'Test moderating fulfillment costs or raising the minimum spend slightly on the highest-cost reward before scaling up.'
      );
    } else {
      verdict = 'expand_carefully';
      verdictLabel = 'Expand Carefully After Confirming Baseline Lift and Capacity';
      verdictSummary = `Modeled outcomes are positive across both conservative and baseline assumptions (60% baseline: ${formatMoneyCents(scenB.estimatedCampaignProfitCents)}, ${scenB.estimatedRoiPercent ?? 0}% modeled return). Confirm true register lift and staff capacity before expanding.`;
      mostImportantFinding = `${completedCount} verified visits produced ${formatMoneyCents(rec.actualNetPaidCents)} in net sales with modeled profitability remaining positive even under conservative assumptions.`;
      primaryRecommendation = 'Verify register baseline sales lift and operational capacity, then test a measured expansion without adding unmanaged ad spend.';

      recommendedNextActions.push(
        'Verify with register baseline totals that observed visits represent genuine net-new store sales.',
        'Confirm staffing, inventory, and service capacity before increasing reward caps or adding promotional days.'
      );
    }

    questionsForMerchant.push(
      'How did total store sales on campaign days compare with the same weekdays during the four weeks before the campaign began?',
      `Does our assumed ${active.assumptions.contributionMarginPercent}% profit margin before reward costs reasonably match your actual variable cost on these qualifying orders?`
    );
    conditionsForRepeating.push(
      'Register comparisons against comparable non-campaign days confirm genuine additional customer traffic.',
      'Total campaign expenses stay comfortably below expected gross contribution even under conservative assumptions.'
    );
    conditionsForModifyingOrDiscontinuing.push(
      'Discontinue or fundamentally redesign if register comparisons show existing regulars received rewards without lifting total store sales.',
      'Discontinue if unrecoverable reward costs, outside ad expenses, or counter friction outweigh modeled contribution.'
    );
  }

  return {
    generatedAtIso: now.toISOString(),
    engineVersion: 'phase3d1_deterministic_v2',
    verdict,
    verdictLabel,
    verdictSummary,
    mostImportantFinding,
    primaryRecommendation,
    sufficientEvidence,
    minimumRedemptionsForActionableReview: minGuideline,
    verifiedObservations,
    commercialAssumptionsAndEstimates,
    potentialOpportunities,
    questionsForMerchant,
    recommendedNextActions,
    conditionsForRepeating,
    conditionsForModifyingOrDiscontinuing,
  };
}
