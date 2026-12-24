import {
  formatMoneyCents,
  type FullCampaignFinancialSummary,
} from '@/lib/bridge/financials';

/**
 * BaraTrust Bridge — Deterministic Business Intelligence Engine (Phase 3D)
 *
 * Operates strictly on verified campaign records and the shared financial engine.
 * ZERO paid AI APIs, ZERO external inference, ZERO manufactured recommendations.
 *
 * Evidence Standards:
 * - Strictly separates Verified Campaign Observations from Commercial Assumptions & Modeled Estimates.
 * - Every finding explicitly cites its supporting data or marks itself as a testable hypothesis.
 * - Refuses to fabricate actionable optimization advice when insufficient evidence exists.
 * - Supports discontinuing an unsuccessful campaign as a first-class recommendation outcome.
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
  label: string; // e.g., "Wed 5:00 PM – 6:59 PM" or "Early Window"
  redemptionCount: number;
  netPaidCents: number;
}

export interface BiLoyaltyInput {
  loyaltyMode: 'existing_program' | 'baratrust_assisted' | 'none';
  invitations: number;
  accepted: number;
  declined: number;
  existingMembers: number;
  conversionRatePercent: number | null;
}

export interface BiCampaignAssessmentInput {
  campaignName: string;
  merchantName: string;
  campaignStatus: string;
  businessObjective: string;
  viewsCount: number;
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
}

export interface BiCampaignAssessment {
  generatedAtIso: string;
  engineVersion: 'phase3d_deterministic_v1';
  verdict: BiVerdict;
  verdictLabel: string;
  verdictSummary: string;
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

const MIN_REDEMPTIONS_FOR_EVIDENCE = 5;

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

  const completedCount = rec.completedTransactionCount;
  const redemptionRatePct =
    input.rewardsIssued > 0 ? round1((input.rewardsRedeemed / input.rewardsIssued) * 100) : null;
  const sufficientEvidence = completedCount >= MIN_REDEMPTIONS_FOR_EVIDENCE;

  const verifiedObservations: BiFindingItem[] = [];
  const commercialAssumptionsAndEstimates: BiFindingItem[] = [];
  const potentialOpportunities: BiFindingItem[] = [];
  const questionsForMerchant: string[] = [];
  const recommendedNextActions: string[] = [];
  const conditionsForRepeating: string[] = [];
  const conditionsForModifyingOrDiscontinuing: string[] = [];

  // ---------------------------------------------------------------------------
  // 1. VERIFIED CAMPAIGN OBSERVATIONS (STRICTLY OBSERVED DB DATA — ZERO ESTIMATES)
  // ---------------------------------------------------------------------------
  verifiedObservations.push({
    id: 'obs_funnel',
    title: 'Observed participation and redemption volume',
    detail:
      input.rewardsIssued === 0
        ? `Recorded ${input.viewsCount} campaign views and 0 issued rewards to date.`
        : `Recorded ${input.viewsCount} campaign views, ${input.uniqueParticipants} estimated unique browser sessions, ${input.rewardsIssued} issued rewards, and ${input.rewardsRedeemed} verified redemptions (${redemptionRatePct ?? 0}% redemption rate).`,
    supportingData: `views=${input.viewsCount}, sessions=${input.uniqueParticipants}, issued=${input.rewardsIssued}, redeemed=${input.rewardsRedeemed}`,
    evidenceStatus: 'verified_observation',
  });

  if (completedCount === 0) {
    verifiedObservations.push({
      id: 'obs_zero_tx',
      title: 'No completed qualifying transactions recorded',
      detail: `Associated net-paid transaction revenue is $0.00 across 0 completed transactions (${rec.voidedTransactionCount} voided, ${rec.refundedTransactionCount} refunded).`,
      supportingData: `completedTx=0, voided=${rec.voidedTransactionCount}, refunded=${rec.refundedTransactionCount}`,
      evidenceStatus: 'verified_observation',
    });
  } else {
    verifiedObservations.push({
      id: 'obs_revenue_and_discounts',
      title: 'Verified qualifying checkout totals (strict net-paid accounting)',
      detail: `${completedCount} completed qualifying visits generated ${formatMoneyCents(rec.preDiscountSubtotalCents)} in pre-discount subtotals, ${formatMoneyCents(rec.customerBillDiscountsCents)} in customer bill discounts, and ${formatMoneyCents(rec.actualNetPaidCents)} in actual net-paid revenue (average net transaction ${formatMoneyCents(rec.averageQualifyingTransactionCents)}).`,
      supportingData: `completedTx=${completedCount}, preDiscount=${rec.preDiscountSubtotalCents}c, discounts=${rec.customerBillDiscountsCents}c, netPaid=${rec.actualNetPaidCents}c`,
      evidenceStatus: 'verified_observation',
    });

    verifiedObservations.push({
      id: 'obs_fulfillment_costs',
      title: 'Recorded physical fulfillment costs and reversals',
      detail: `Recorded physical reward fulfillment costs totaled ${formatMoneyCents(rec.recordedPhysicalFulfillmentCostCents)} (${formatMoneyCents(rec.completedPhysicalFulfillmentCostCents)} on completed visits + ${formatMoneyCents(rec.refundedIncurredFulfillmentCostCents)} unrecoverable COGS on ${rec.refundedTransactionCount} refunded visits; ${rec.voidedTransactionCount} recoverable voids excluded).`,
      supportingData: `physicalCogs=${rec.recordedPhysicalFulfillmentCostCents}c, voids=${rec.voidedTransactionCount}, refunds=${rec.refundedTransactionCount}`,
      evidenceStatus: 'verified_observation',
    });

    const classifiedTotal = rec.newCustomerCount + rec.returningCustomerCount;
    const returningSharePct =
      classifiedTotal > 0 ? round1((rec.returningCustomerCount / classifiedTotal) * 100) : null;

    verifiedObservations.push({
      id: 'obs_customer_mix',
      title: 'Observed customer classification and confirmed repeat visits',
      detail: `Cashier-recorded visits included ${rec.newCustomerCount} new, ${rec.returningCustomerCount} returning (${formatMoneyCents(rec.returningCustomerRevenueCents)} net paid), and ${rec.unknownCustomerCount} unclassified visits. ${rec.confirmedSubsequentVisitCount} visits were explicitly linked to an earlier campaign visit (${formatMoneyCents(rec.confirmedSubsequentVisitRevenueCents)}).${returningSharePct !== null ? ` Returning guests represented ${returningSharePct}% of classified visits.` : ''}`,
      supportingData: `new=${rec.newCustomerCount}, returning=${rec.returningCustomerCount}, unknown=${rec.unknownCustomerCount}, linkedSubsequent=${rec.confirmedSubsequentVisitCount}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // Peak timing observation (only when redemptions exist)
  if (timingBuckets.length > 0 && completedCount > 0) {
    const sortedBuckets = [...timingBuckets].sort((a, b) => b.redemptionCount - a.redemptionCount);
    const peak = sortedBuckets[0];
    if (peak && peak.redemptionCount > 0) {
      const peakShare = round1((peak.redemptionCount / completedCount) * 100);
      verifiedObservations.push({
        id: 'obs_timing',
        title: 'Observed redemption timing concentration',
        detail: `Highest redemption volume occurred during ${peak.label} with ${peak.redemptionCount} redemptions (${peakShare}% of completed visits, ${formatMoneyCents(peak.netPaidCents)} net paid).`,
        supportingData: `peakBucket=${peak.label}, count=${peak.redemptionCount}, sharePct=${peakShare}%`,
        evidenceStatus: 'verified_observation',
      });
    }
  }

  // Loyalty observation
  if (loyalty.loyaltyMode !== 'none' && loyalty.invitations > 0) {
    verifiedObservations.push({
      id: 'obs_loyalty',
      title: 'Optional loyalty invitation outcomes',
      detail: `Presented ${loyalty.invitations} optional loyalty invitations: ${loyalty.accepted} accepted (${loyalty.conversionRatePercent ?? 0}% acceptance rate), ${loyalty.declined} declined (rewards preserved), and ${loyalty.existingMembers} identified as existing members. First-time enrollments are tracked separately from returning-visitor counts.`,
      supportingData: `mode=${loyalty.loyaltyMode}, invitations=${loyalty.invitations}, accepted=${loyalty.accepted}, declined=${loyalty.declined}, existing=${loyalty.existingMembers}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // Inventory exhaustion observation
  if (input.rewardsIssued > 0 && input.remainingIssuanceCapacity === 0) {
    verifiedObservations.push({
      id: 'obs_exhausted',
      title: 'Configured issuance capacity reached',
      detail: `All configured reward inventory has been issued (${input.rewardsIssued} issued). ${input.outstandingEligibleRewards} previously issued rewards remain outstanding and eligible under the campaign stop policy.`,
      supportingData: `remainingCapacity=0, outstandingEligible=${input.outstandingEligibleRewards}`,
      evidenceStatus: 'verified_observation',
    });
  }

  // ---------------------------------------------------------------------------
  // 2. COMMERCIAL ASSUMPTIONS & MODELED ESTIMATES (NEVER LABELED AS VERIFIED)
  // ---------------------------------------------------------------------------
  commercialAssumptionsAndEstimates.push({
    id: 'est_active_model',
    title: `Active modeled profitability (${active.scenarioLabel})`,
    detail: `Assuming ${active.assumptions.incrementalityPercent}% incrementality and ${active.assumptions.contributionMarginPercent}% contribution margin before rewards against ${formatMoneyCents(active.totalCampaignCostCents)} total modeled cost (${formatMoneyCents(active.assumptions.physicalFulfillmentCostCents)} physical fulfillment + ${formatMoneyCents(active.assumptions.campaignFeeCents)} campaign fee + ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} additional expenses), estimated incremental revenue is ${formatMoneyCents(active.estimatedIncrementalRevenueCents)}, estimated contribution is ${formatMoneyCents(active.estimatedIncrementalContributionCents)}, and estimated campaign profit is ${formatMoneyCents(active.estimatedCampaignProfitCents)}${active.estimatedRoiPercent !== null ? ` (${active.estimatedRoiPercent}% estimated ROI)` : ''}.`,
    supportingData: `incrementality=${active.assumptions.incrementalityPercent}%, margin=${active.assumptions.contributionMarginPercent}%, totalCost=${active.totalCampaignCostCents}c, profit=${active.estimatedCampaignProfitCents}c`,
    evidenceStatus: 'modeled_estimate',
  });

  commercialAssumptionsAndEstimates.push({
    id: 'est_scenario_sensitivity',
    title: 'Profitability sensitivity across incrementality scenarios (A / B / C)',
    detail: `Scenario A (30%): ${formatMoneyCents(scenA.estimatedCampaignProfitCents)} | Scenario B (60%): ${formatMoneyCents(scenB.estimatedCampaignProfitCents)} | Scenario C (80%): ${formatMoneyCents(scenC.estimatedCampaignProfitCents)}. ${active.breakEvenIncrementalityPercent !== null ? `Break-even requires approximately ${active.breakEvenIncrementalityPercent}% of associated net-paid revenue (${formatMoneyCents(active.breakEvenIncrementalRevenueCents)}) to be genuinely incremental.` : 'Break-even incrementality cannot be computed until qualifying net-paid transactions and a positive contribution margin are present.'}`,
    supportingData: `scenA=${scenA.estimatedCampaignProfitCents}c, scenB=${scenB.estimatedCampaignProfitCents}c, scenC=${scenC.estimatedCampaignProfitCents}c, breakEvenPct=${active.breakEvenIncrementalityPercent ?? 'N/A'}`,
    evidenceStatus: 'modeled_estimate',
  });

  if (active.assumptions.additionalMerchantExpensesCents > 0) {
    commercialAssumptionsAndEstimates.push({
      id: 'est_extra_expenses',
      title: 'Additional merchant operating/advertising expense impact',
      detail: `Additional recorded merchant expenses of ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)} increase the break-even revenue requirement and directly reduce modeled profitability.`,
      supportingData: `additionalMerchantExpenses=${active.assumptions.additionalMerchantExpensesCents}c`,
      evidenceStatus: 'modeled_estimate',
    });
  }

  // ---------------------------------------------------------------------------
  // 3. VERDICT & EVIDENCE-BACKED OPPORTUNITIES / HYPOTHESES
  // ---------------------------------------------------------------------------
  let verdict: BiVerdict;
  let verdictLabel: string;
  let verdictSummary: string;

  if (!sufficientEvidence) {
    verdict = 'insufficient_evidence';
    verdictLabel = 'Insufficient Evidence — Continue Observing Before Deciding';
    verdictSummary = `Only ${completedCount} completed qualifying redemption${completedCount === 1 ? '' : 's'} have been recorded (minimum ${MIN_REDEMPTIONS_FOR_EVIDENCE} required for reliable commercial assessment). BaraTrust will not manufacture optimization recommendations without sufficient observed evidence.`;

    questionsForMerchant.push(
      'Where and how often was the campaign link or QR code shared with customers during this period?',
      'Did staff encounter any friction verifying codes at the register or host stand?'
    );
    recommendedNextActions.push(
      'Do not commit additional campaign budget or alter reward economics yet — gather at least 5–15 verified redemptions or verify distribution reach first.',
      'Confirm that printed QR codes, social posts, and staff prompts are visibly active during the target promotional window.'
    );
    conditionsForRepeating.push(
      'Clear customer distribution volume and at least 10+ verified redemptions showing sustainable transaction averages.'
    );
    conditionsForModifyingOrDiscontinuing.push(
      'If distribution was active for 2+ weeks and redemptions still remain near zero, discontinue or test a simpler guaranteed offer.'
    );
  } else {
    // Evaluate concrete patterns strictly backed by DB metrics
    const classifiedTotal = rec.newCustomerCount + rec.returningCustomerCount;
    const returningSharePct =
      classifiedTotal > 0 ? (rec.returningCustomerCount / classifiedTotal) * 100 : 0;

    // Pattern A: Cannibalization risk
    if (classifiedTotal >= 5 && returningSharePct >= 55) {
      potentialOpportunities.push({
        id: 'opp_cannibalization',
        title: 'Potential existing-customer cannibalization risk',
        detail: `${round1(returningSharePct)}% of classified redemptions came from returning customers. If many of those guests would have visited anyway, true incrementality may be closer to Scenario A (30%) than Scenario B (60%).`,
        supportingData: `returning=${rec.returningCustomerCount}, new=${rec.newCustomerCount}, returningShare=${round1(returningSharePct)}%`,
        evidenceStatus: 'testable_hypothesis',
      });
      questionsForMerchant.push(
        'Did returning customers using this reward visit on a day or time they normally skip, or were they regular customers receiving a discount on an existing habit?'
      );
    }

    // Pattern B: Reward cost concentration or underperforming reward
    const totalActualRewardCost = rewards.reduce(
      (sum, r) => sum + r.actualPhysicalCostCents + r.actualDiscountCents,
      0
    );
    for (const r of rewards) {
      const rewardCost = r.actualPhysicalCostCents + r.actualDiscountCents;
      if (totalActualRewardCost > 0 && rewards.length > 1 && rewardCost / totalActualRewardCost >= 0.55) {
        potentialOpportunities.push({
          id: `opp_cost_conc_${r.rewardDefinitionId}`,
          title: `Promotional cost concentration in "${r.title}"`,
          detail: `"${r.title}" accounted for ${round1((rewardCost / totalActualRewardCost) * 100)}% of total reward fulfillment and discount cost (${formatMoneyCents(rewardCost)} across ${r.redeemedCount} redemptions). Testing a lower-cost alternative or adjusted minimum spend could improve margins.`,
          supportingData: `rewardCost=${rewardCost}c, totalRewardCost=${totalActualRewardCost}c, redeemed=${r.redeemedCount}`,
          evidenceStatus: 'testable_hypothesis',
        });
      }
      if (r.issuedCount >= 10 && r.redeemedCount / r.issuedCount < 0.1) {
        potentialOpportunities.push({
          id: `opp_low_redemption_${r.rewardDefinitionId}`,
          title: `Low redemption conversion on "${r.title}"`,
          detail: `"${r.title}" was issued ${r.issuedCount} times but redeemed only ${r.redeemedCount} times (${round1((r.redeemedCount / r.issuedCount) * 100)}%). Minimum purchase (${formatMoneyCents(r.minSpendCents)}) or offer appeal may warrant testing.`,
          supportingData: `issued=${r.issuedCount}, redeemed=${r.redeemedCount}, minSpend=${r.minSpendCents}c`,
          evidenceStatus: 'testable_hypothesis',
        });
      }
    }

    // Pattern C: Low-value transaction / minimum spend hypothesis
    if (rec.averageQualifyingTransactionCents !== null && rec.averageQualifyingTransactionCents < 2500) {
      potentialOpportunities.push({
        id: 'opp_min_spend',
        title: 'Low average qualifying ticket size',
        detail: `Average net-paid checkout was ${formatMoneyCents(rec.averageQualifyingTransactionCents)}. Testing a higher minimum qualifying purchase threshold could increase contribution per redemption, though it may lower total redemption volume.`,
        supportingData: `avgNetPaid=${rec.averageQualifyingTransactionCents}c, completedTx=${completedCount}`,
        evidenceStatus: 'testable_hypothesis',
      });
    }

    // Pattern D: Refund/void friction
    const totalAttempts = completedCount + rec.voidedTransactionCount + rec.refundedTransactionCount;
    if (totalAttempts > 0 && (rec.voidedTransactionCount + rec.refundedTransactionCount) / totalAttempts >= 0.1) {
      potentialOpportunities.push({
        id: 'opp_reversals',
        title: 'Elevated void or refund rate on promotional transactions',
        detail: `${rec.voidedTransactionCount} voids and ${rec.refundedTransactionCount} refunds occurred (${round1(((rec.voidedTransactionCount + rec.refundedTransactionCount) / totalAttempts) * 100)}% of transaction attempts), including ${formatMoneyCents(rec.refundedIncurredFulfillmentCostCents)} in unrecoverable physical fulfillment cost.`,
        supportingData: `voids=${rec.voidedTransactionCount}, refunds=${rec.refundedTransactionCount}, incurredRefundCogs=${rec.refundedIncurredFulfillmentCostCents}c`,
        evidenceStatus: 'verified_observation',
      });
      questionsForMerchant.push(
        'What operational or customer issue drove the voided or refunded promotional visits?'
      );
    }

    // Pattern E: Participation strong vs redemption weak
    if (input.rewardsIssued >= 25 && redemptionRatePct !== null && redemptionRatePct < 15) {
      potentialOpportunities.push({
        id: 'opp_weak_redemption',
        title: 'Strong issuance but weak in-store redemption conversion',
        detail: `${input.rewardsIssued} rewards were claimed online, yet only ${redemptionRatePct}% were redeemed in person. Eligible hours, expiration length, or reminder timing may be limiting follow-through.`,
        supportingData: `issued=${input.rewardsIssued}, redeemed=${input.rewardsRedeemed}, rate=${redemptionRatePct}%`,
        evidenceStatus: 'testable_hypothesis',
      });
    }

    // Pattern F: Loyalty traction
    if (loyalty.loyaltyMode !== 'none' && loyalty.invitations >= 10 && (loyalty.conversionRatePercent ?? 0) >= 25) {
      potentialOpportunities.push({
        id: 'opp_loyalty_traction',
        title: 'Promising optional loyalty opt-in rate',
        detail: `${loyalty.accepted} of ${loyalty.invitations} invited guests (${loyalty.conversionRatePercent}%) opted in voluntarily. Subsequent repeat visits still require ongoing observation before attributing long-term retention.`,
        supportingData: `accepted=${loyalty.accepted}, invitations=${loyalty.invitations}, conversion=${loyalty.conversionRatePercent}%`,
        evidenceStatus: 'verified_observation',
      });
    }

    // Determine Honest Commercial Verdict from Active + Scenario Economics
    if (scenB.estimatedCampaignProfitCents < 0 && scenC.estimatedCampaignProfitCents <= 0) {
      verdict = 'discontinue_or_redesign';
      verdictLabel = 'Discontinue or Fundamentally Redesign — Costs Exceed Modeled Contribution';
      verdictSummary = `Even under optimistic 80% assumed incrementality (Scenario C), estimated campaign profit is ${formatMoneyCents(scenC.estimatedCampaignProfitCents)} against ${formatMoneyCents(scenB.totalCampaignCostCents)} total campaign costs. Do not spend further money repeating this structure as-is.`;

      recommendedNextActions.push(
        'Recommend NO further promotional spending under the current reward economics and expense structure.',
        'Review whether baseline weekday demand can support a higher minimum purchase or lower-cost reward, or discontinue this campaign entirely.'
      );
    } else if (active.estimatedCampaignProfitCents < 0 || (classifiedTotal >= 5 && returningSharePct >= 65 && scenB.estimatedCampaignProfitCents < 5000)) {
      verdict = 'pause_and_investigate';
      verdictLabel = 'Pause and Investigate Before Repeating';
      verdictSummary = `Under current modeling assumptions (${active.assumptions.incrementalityPercent}% incrementality), estimated campaign profit is ${formatMoneyCents(active.estimatedCampaignProfitCents)} (break-even requires ${active.breakEvenIncrementalityPercent !== null ? `${active.breakEvenIncrementalityPercent}%` : 'unreached'} incrementality). Investigate cannibalization, additional expenses, and reward economics before repeating.`;

      recommendedNextActions.push(
        'Pause additional promotional spend until existing-customer cannibalization and true contribution margins are verified with the business owner.',
        'Compare campaign-day total POS register sales against prior non-campaign baseline weeks before authorizing another run.'
      );
    } else if (scenB.estimatedCampaignProfitCents >= 0 && scenA.estimatedCampaignProfitCents < 0) {
      verdict = 'adjust_and_repeat';
      verdictLabel = 'Adjust and Repeat in a Controlled Follow-Up';
      verdictSummary = `Modeled baseline (Scenario B, 60% incrementality) is modestly positive at ${formatMoneyCents(scenB.estimatedCampaignProfitCents)} (${scenB.estimatedRoiPercent ?? 0}% estimated ROI), while conservative Scenario A (30%) is negative (${formatMoneyCents(scenA.estimatedCampaignProfitCents)}). A controlled repeat with targeted cost/spend adjustments is reasonable after validating baseline weekday sales.`;

      recommendedNextActions.push(
        'Verify whether total store sales on promotional days rose versus comparable non-campaign weeks.',
        'Test tightening reward costs or minimum spend on high-cost items in a controlled repeat run before expanding.'
      );
    } else {
      verdict = 'expand_carefully';
      verdictLabel = 'Expand Carefully After Validating Baseline Lift and Capacity';
      verdictSummary = `Modeled economics are positive across baseline and conservative scenarios (Scenario B: ${formatMoneyCents(scenB.estimatedCampaignProfitCents)}, ${scenB.estimatedRoiPercent ?? 0}% estimated ROI). Validate true baseline store lift and staff capacity before expanding.`;

      recommendedNextActions.push(
        'Confirm with POS baseline sales records that observed visits represent genuinely new revenue rather than shifted regular traffic.',
        'Validate kitchen/staff capacity and additional marketing costs before scaling inventory caps or adding days.'
      );
    }

    // Standard owner input questions & repeat/stop conditions
    questionsForMerchant.push(
      'How did total store sales on campaign days compare with the same days during the four weeks prior to the campaign?',
      `Does our assumed ${active.assumptions.contributionMarginPercent}% contribution margin accurately reflect your actual variable cost on these qualifying orders?`
    );
    conditionsForRepeating.push(
      'Comparable non-campaign baseline sales confirm genuine incremental traffic during target slow hours.',
      'Total campaign investment remains comfortably below expected incremental contribution under conservative incrementality assumptions.'
    );
    conditionsForModifyingOrDiscontinuing.push(
      'Discontinue or redesign if baseline POS comparison shows existing regulars received discounts without net store revenue lift.',
      'Discontinue if unrecoverable fulfillment costs, additional ad spend, or staff friction outweigh modeled contribution.'
    );
  }

  return {
    generatedAtIso: now.toISOString(),
    engineVersion: 'phase3d_deterministic_v1',
    verdict,
    verdictLabel,
    verdictSummary,
    sufficientEvidence,
    minimumRedemptionsForActionableReview: MIN_REDEMPTIONS_FOR_EVIDENCE,
    verifiedObservations,
    commercialAssumptionsAndEstimates,
    potentialOpportunities,
    questionsForMerchant,
    recommendedNextActions,
    conditionsForRepeating,
    conditionsForModifyingOrDiscontinuing,
  };
}
