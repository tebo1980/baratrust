/**
 * Public-only, self-contained demonstration configuration for BaraTrust Bridge.
 *
 * Strictly excludes all merchant administration, redemption consoles, transaction
 * editors, inventory mutators, and operational controls. Used exclusively by the
 * public `/bridge` landing page (read-only analytics preview) and `/bridge/demo`
 * (client-side Mystery Lantern customer experience).
 */

export interface PublicDemoReward {
  id: string;
  title: string;
  subtitle: string;
  badgeLabel: string;
  retailValue: number;
  distributionWeight: number;
  minimumSpend: number;
  conditions: readonly string[];
}

export interface ReconciledPhase21DemoMetrics {
  cohortLabel: string;
  campaignViews: number;
  uniqueParticipants: number;
  completedExperiences: number;
  rewardsIssued: number;
  qualifyingVisits: number;
  redemptionRatePercent: number;
  preDiscountTransactionValue: number;
  customerDiscounts: number;
  customerPayments: number;
  physicalFulfillmentCosts: number;
  combinedPromotionalCosts: number;
  modeledCampaignFee: number;
  totalCampaignInvestment: number;
  incrementalityAssumptionPercent: number;
  contributionMarginPercent: number;
  estimatedIncrementalRevenue: number;
  estimatedIncrementalContribution: number;
  estimatedProfit: number;
  estimatedRoiPercent: number;
  returningExistingMembers: number;
  newLoyaltyOptIns: number;
  loyaltyDeclined: number;
  humanReviewedSummary: string;
  humanReviewedNextSteps: readonly string[];
}

export const PUBLIC_DEMO_DISCLOSURE =
  'Interactive demonstration • Fictional business and rewards • No cash value';

export const LANTERN_LANE_PUBLIC_DEMO = {
  id: 'lantern-lane-wednesday-mystery',
  codePrefix: 'LL-WED',
  businessName: 'Lantern Lane Arcade & Kitchen',
  businessTagline: 'Neighborhood Supper Club & Retro Arcade',
  campaignName: 'The Wednesday Mystery',
  campaignSubtitle:
    'Tap the evening lantern to uncover a fictional Wednesday dining treat crafted to brighten midweek nights.',
  redemptionWindowLabel: 'Wednesdays, 5:00 PM – 9:00 PM',
  shortRuleSummary: 'One fictional demo reward per guest session • Dine-in only • No cash value',
  legalDisclaimer:
    'Demonstration only. Randomized or chance-based promotional offers require jurisdiction-specific legal review prior to any live commercial launch.',
  privacyNotice:
    'This public demonstration does not request personal information, create an account, issue real prizes, or store demo interactions in a database. Standard website hosting logs and non-personal site analytics still apply as described in our Privacy & Terms.',
  simulatedLoyalty: {
    programName: 'Lantern Lane Regulars',
    headline: 'Want early invitations to future Wednesday nights?',
    copy: 'Explore how an optional, friction-free loyalty invitation can appear after a reward reveal. Select a fictional demo profile below — declining never affects the reward.',
    guestPresets: [
      'Jordan K. (Demo Guest)',
      'Maya R. (Demo Guest)',
      'Sam T. (Demo Guest)',
    ] as const,
  },
  rewards: [
    {
      id: 'loaded-tater-tots',
      title: 'Complimentary Loaded Tater Tots',
      subtitle: 'Crispy house tots with smoked cheddar, scallions & herb crema — with any entrée.',
      badgeLabel: 'Kitchen Favorite',
      retailValue: 11.0,
      distributionWeight: 30,
      minimumSpend: 18,
      conditions: [
        'Valid with any dine-in entrée purchase (minimum $18 purchase).',
        'Redeemable Wednesday 5:00 PM – 9:00 PM • Dine-in only.',
        'Fictional demonstration reward — No cash value.',
      ],
    },
    {
      id: 'bonus-arcade-tokens',
      title: '15 Bonus Classic Arcade Tokens',
      subtitle: 'Fifteen brass Lantern Lane tokens for pinball & retro cabinets with any food order.',
      badgeLabel: 'Arcade Treat',
      retailValue: 7.5,
      distributionWeight: 30,
      minimumSpend: 15,
      conditions: [
        'Valid with any dine-in food purchase (minimum $15 purchase).',
        'Tokens valid for Wednesday evening arcade play only.',
        'Fictional demonstration reward — No cash value.',
      ],
    },
    {
      id: 'five-off-two-entrees',
      title: '$5 Off Any Two Dinner Entrées',
      subtitle: 'Bring a friend or family member and enjoy $5 off two Wednesday supper entrées.',
      badgeLabel: 'Table Savings',
      retailValue: 5.0,
      distributionWeight: 20,
      minimumSpend: 32,
      conditions: [
        'Valid when ordering two dine-in dinner entrées (minimum $32 purchase).',
        'One discount per table per Wednesday evening.',
        'Fictional demonstration reward — No cash value.',
      ],
    },
    {
      id: 'craft-soda-flight',
      title: 'Complimentary Craft Soda Flight',
      subtitle: 'Three house-made botanical & retro fountain sodas served chilled at your table.',
      badgeLabel: 'House Craft',
      retailValue: 9.0,
      distributionWeight: 15,
      minimumSpend: 16,
      conditions: [
        'Valid with any dine-in food purchase (minimum $16 purchase).',
        'Non-alcoholic house craft beverage tasting flight.',
        'Fictional demonstration reward — No cash value.',
      ],
    },
    {
      id: 'grand-skillet-brownie',
      title: 'Grand Mystery Treat: Shared Skillet Brownie + 20 Tokens',
      subtitle: 'Warm cast-iron dark chocolate brownie topped with vanilla bean ice cream plus 20 arcade tokens.',
      badgeLabel: 'Featured Mystery Treat',
      retailValue: 18.0,
      distributionWeight: 5,
      minimumSpend: 25,
      conditions: [
        'Valid with dine-in food purchase of $25 or more.',
        'Prepared fresh to order Wednesday 5:00 PM – 9:00 PM.',
        'Fictional demonstration reward — No cash value.',
      ],
    },
  ] as readonly PublicDemoReward[],
} as const;

/**
 * Reconciled Phase 2.1 fictional demonstration accounting for the read-only
 * merchant analytics preview on `/bridge`. Strictly illustrative — never implies
 * guaranteed or established client performance.
 */
export const RECONCILED_PHASE_21_DEMO_METRICS: ReconciledPhase21DemoMetrics = {
  cohortLabel: 'Fictional 4-Wednesday Demonstration Cohort (Lantern Lane Arcade & Kitchen)',
  campaignViews: 320,
  uniqueParticipants: 240,
  completedExperiences: 200,
  rewardsIssued: 200,
  qualifyingVisits: 40,
  redemptionRatePercent: 20,
  preDiscountTransactionValue: 1760,
  customerDiscounts: 35,
  customerPayments: 1725,
  physicalFulfillmentCosts: 64.5,
  combinedPromotionalCosts: 99.5,
  modeledCampaignFee: 499,
  totalCampaignInvestment: 598.5,
  incrementalityAssumptionPercent: 60,
  contributionMarginPercent: 65,
  estimatedIncrementalRevenue: 1056,
  estimatedIncrementalContribution: 686.4,
  estimatedProfit: 87.9,
  estimatedRoiPercent: 14.69,
  returningExistingMembers: 18,
  newLoyaltyOptIns: 22,
  loyaltyDeclined: 160,
  humanReviewedSummary:
    'Modestly profitable modeled pilot (+$87.90 estimated profit / 14.69% estimated ROI under 60% incrementality and 65% pre-promotion contribution margin). Consider a controlled repeat with targeted cost adjustments before expanding.',
  humanReviewedNextSteps: [
    'Validate Wednesday evening sales lift against prior non-campaign Wednesdays to check whether true incrementality clears the 52.32% break-even threshold.',
    'Test replacing the flat $5 cash discount with a lower-cost kitchen item to reduce promotional fulfillment drag.',
    'Review whether any additional paid advertising or extra staffing costs would change net campaign return.',
  ],
};

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Generates a clearly labeled fictional demonstration code (e.g., LL-WED-48K9-DEMO).
 * Purely client-side with zero persistence or real redemption capability.
 */
export function generatePublicDemoCode(
  prefix: string = LANTERN_LANE_PUBLIC_DEMO.codePrefix,
  randomFn: () => number = Math.random
): string {
  let segment = '';
  for (let i = 0; i < 4; i += 1) {
    const idx = Math.floor(randomFn() * CODE_ALPHABET.length);
    segment += CODE_ALPHABET[idx] ?? 'A';
  }
  return `${prefix}-${segment}-DEMO`;
}

/**
 * Selects one fictional reward using the configured Lantern Lane distribution weights.
 */
export function selectWeightedPublicDemoReward(
  randomFn: () => number = Math.random,
  excludeId?: string
): PublicDemoReward {
  const pool =
    excludeId && LANTERN_LANE_PUBLIC_DEMO.rewards.length > 1
      ? LANTERN_LANE_PUBLIC_DEMO.rewards.filter((r) => r.id !== excludeId)
      : LANTERN_LANE_PUBLIC_DEMO.rewards;

  const totalWeight = pool.reduce((sum, reward) => sum + Math.max(0, reward.distributionWeight), 0);
  if (totalWeight <= 0) {
    return pool[0]!;
  }

  let threshold = randomFn() * totalWeight;
  for (const reward of pool) {
    threshold -= Math.max(0, reward.distributionWeight);
    if (threshold <= 0) {
      return reward;
    }
  }
  return pool[pool.length - 1]!;
}

/**
 * Formats an upcoming Wednesday 9:00 PM demo expiration label deterministically.
 */
export function computeDemoWednesdayExpiryLabel(fromDate: Date = new Date()): string {
  const target = new Date(fromDate);
  const currentDay = target.getDay(); // 0 = Sun, 3 = Wed
  let daysUntilWed = (3 - currentDay + 7) % 7;
  if (daysUntilWed === 0 && target.getHours() >= 21) {
    daysUntilWed = 7;
  }
  target.setDate(target.getDate() + daysUntilWed);
  target.setHours(21, 0, 0, 0);
  try {
    return target.toLocaleString('en-US', {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return 'This Wednesday, 9:00 PM';
  }
}
