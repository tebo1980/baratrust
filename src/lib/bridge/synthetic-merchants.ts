import {
  bridgeMerchantCampaignConfigSchema,
  isCampaignPubliclyAccessible,
  type BridgeMerchantCampaignConfig,
} from '@/lib/bridge/campaign-config';

/**
 * Synthetic Fictional Merchant Catalog — Phase 3B Local Preview Only
 *
 * Strictly gated behind `isBridgeSyntheticPreviewsEnabled()` (fail-closed in production).
 * Demonstrates three visibly distinct businesses (dining/arcade, indoor golf simulator,
 * local retail) running on the exact same underlying Bridge engine without code duplication.
 */
const RAW_SYNTHETIC_CAMPAIGNS: BridgeMerchantCampaignConfig[] = [
  // 1. Lantern Lane Arcade & Kitchen — Mystery Lantern (Wednesday Dining Promotion)
  {
    merchant: {
      id: 'syn-merchant-lantern-lane',
      slug: 'lantern-lane',
      businessName: 'Lantern Lane Arcade & Kitchen',
      tagline: 'Neighborhood Supper Club & Retro Arcade',
      industryLabel: 'Restaurant & Arcade',
      logoText: 'LL',
      colors: {
        primary: '#0F172A',
        accent: '#F59E0B',
        surface: '#162033',
        ink: '#F8FAFC',
      },
    },
    location: {
      id: 'syn-loc-lantern-main',
      name: 'New Albany Main Street',
      cityState: 'New Albany, IN',
      businessTimezone: 'America/Kentucky/Louisville',
    },
    campaign: {
      id: 'syn-camp-lantern-wednesday',
      slug: 'wednesday-mystery',
      name: 'The Wednesday Mystery',
      experienceTemplate: 'mystery-lantern',
      status: 'active',
      isPrimaryForMerchant: true,
      allowRandomizedLive: false,
      isSyntheticPreview: true,
      startsAtIso: '2026-01-01T00:00:00-05:00',
      endsAtIso: '2027-12-31T23:59:59-05:00',
      eligibleWeekdays: [3], // Wednesday
      windowStartMinute: 17 * 60,
      windowEndMinute: 21 * 60,
      windowSummaryLabel: 'Wednesdays, 5:00 PM – 9:00 PM (ET)',
      headline: 'The Wednesday Mystery',
      subheadline:
        'Tap the evening lantern to preview a fictional Wednesday dining reward configured for Lantern Lane.',
      ctaLabel: 'Reveal My Mystery',
      maxPromotionalExposureCents: 61750,
      serviceFeeCents: 49900,
      rewards: [
        {
          id: 'll-loaded-tots',
          codePrefix: 'LL',
          title: 'Complimentary Loaded Tater Tots',
          subtitle: 'Crispy house tots with smoked cheddar, scallions & herb crema with any entrée.',
          badgeLabel: 'Kitchen Favorite',
          isPriceDiscount: false,
          retailValueCents: 1100,
          discountCents: 0,
          physicalCogsCents: 250,
          minSpendCents: 1800,
          distributionWeight: 30,
          maxInventory: 75,
          terms: [
            'Valid with any dine-in entrée purchase (minimum $18.00 pre-discount).',
            'Redeemable Wednesdays 5:00 PM – 9:00 PM (America/Kentucky/Louisville).',
            'Synthetic local preview — non-redeemable, no cash value.',
          ],
        },
        {
          id: 'll-arcade-tokens',
          codePrefix: 'LL',
          title: '15 Bonus Classic Arcade Tokens',
          subtitle: 'Fifteen brass Lantern Lane tokens for pinball & retro cabinets with any food order.',
          badgeLabel: 'Arcade Treat',
          isPriceDiscount: false,
          retailValueCents: 750,
          discountCents: 0,
          physicalCogsCents: 75,
          minSpendCents: 1500,
          distributionWeight: 30,
          maxInventory: 80,
          terms: [
            'Valid with any dine-in food purchase (minimum $15.00 pre-discount).',
            'Redeemable Wednesdays 5:00 PM – 9:00 PM (America/Kentucky/Louisville).',
            'Synthetic local preview — non-redeemable, no cash value.',
          ],
        },
        {
          id: 'll-five-off-entrees',
          codePrefix: 'LL',
          title: '$5 Off Any Two Dinner Entrées',
          subtitle: 'Instant $5.00 bill discount when ordering two dine-in dinner entrées.',
          badgeLabel: 'Dinner Savings',
          isPriceDiscount: true,
          retailValueCents: 500,
          discountCents: 500,
          physicalCogsCents: 0,
          minSpendCents: 3000,
          distributionWeight: 20,
          maxInventory: 50,
          terms: [
            'Valid on two dine-in entrées (minimum $30.00 pre-discount subtotal).',
            'Redeemable Wednesdays 5:00 PM – 9:00 PM (America/Kentucky/Louisville).',
            'Synthetic local preview — non-redeemable, no cash value.',
          ],
        },
      ],
    },
  },

  // 1b. Inactive Draft Campaign (used to verify fail-closed public route protection!)
  {
    merchant: {
      id: 'syn-merchant-lantern-lane',
      slug: 'lantern-lane',
      businessName: 'Lantern Lane Arcade & Kitchen',
      tagline: 'Neighborhood Supper Club & Retro Arcade',
      industryLabel: 'Restaurant & Arcade',
      logoText: 'LL',
      colors: {
        primary: '#0F172A',
        accent: '#F59E0B',
        surface: '#162033',
        ink: '#F8FAFC',
      },
    },
    location: {
      id: 'syn-loc-lantern-main',
      name: 'New Albany Main Street',
      cityState: 'New Albany, IN',
      businessTimezone: 'America/Kentucky/Louisville',
    },
    campaign: {
      id: 'syn-camp-lantern-draft',
      slug: 'unpublished-spring-draft',
      name: 'Unpublished Spring Draft',
      experienceTemplate: 'guaranteed-offer',
      status: 'draft',
      isPrimaryForMerchant: false,
      allowRandomizedLive: false,
      isSyntheticPreview: true,
      startsAtIso: '2026-01-01T00:00:00-05:00',
      endsAtIso: '2027-12-31T23:59:59-05:00',
      eligibleWeekdays: [3],
      windowStartMinute: 17 * 60,
      windowEndMinute: 21 * 60,
      windowSummaryLabel: 'Wednesdays, 5:00 PM – 9:00 PM (ET)',
      headline: 'Unpublished Draft — Must Return 404',
      subheadline: 'Draft campaign fixture for fail-closed visibility verification.',
      ctaLabel: 'Draft',
      maxPromotionalExposureCents: 10000,
      serviceFeeCents: 49900,
      rewards: [
        {
          id: 'll-draft-offer',
          codePrefix: 'LL',
          title: 'Draft Offer',
          subtitle: 'Not publicly accessible.',
          badgeLabel: 'Draft',
          isPriceDiscount: true,
          retailValueCents: 500,
          discountCents: 500,
          physicalCogsCents: 0,
          minSpendCents: 2000,
          distributionWeight: 100,
          maxInventory: 20,
          terms: ['Draft only.'],
        },
      ],
    },
  },

  // 2. Fairway Pines Indoor Golf — Guaranteed Offer (Slow Weekday Simulator Promotion)
  {
    merchant: {
      id: 'syn-merchant-fairway-pines',
      slug: 'fairway-pines-golf',
      businessName: 'Fairway Pines Indoor Golf',
      tagline: 'TrackMan Simulator Lounge & Clubhouse',
      industryLabel: 'Indoor Golf Simulator',
      logoText: 'FP',
      colors: {
        primary: '#0F3D2E',
        accent: '#D4A12A',
        surface: '#F4F7F4',
        ink: '#10241D',
      },
    },
    location: {
      id: 'syn-loc-fairway-east',
      name: 'East End Clubhouse',
      cityState: 'Louisville, KY',
      businessTimezone: 'America/Kentucky/Louisville',
    },
    campaign: {
      id: 'syn-camp-fairway-tuesday',
      slug: 'tuesday-bay-pass',
      name: 'Tuesday Midday Bay Pass',
      experienceTemplate: 'guaranteed-offer',
      status: 'active',
      isPrimaryForMerchant: true,
      allowRandomizedLive: false,
      isSyntheticPreview: true,
      startsAtIso: '2026-01-01T00:00:00-05:00',
      endsAtIso: '2027-12-31T23:59:59-05:00',
      eligibleWeekdays: [2], // Tuesday
      windowStartMinute: 11 * 60,
      windowEndMinute: 16 * 60,
      windowSummaryLabel: 'Tuesdays, 11:00 AM – 4:00 PM (ET)',
      headline: 'Unlock 30 Bonus Simulator Minutes',
      subheadline:
        'Book any 1-hour weekday simulator bay on Tuesday afternoons and add 30 complimentary warm-up minutes — guaranteed while passes last.',
      ctaLabel: 'Unlock My Tuesday Bay Pass',
      maxPromotionalExposureCents: 30000,
      serviceFeeCents: 49900,
      rewards: [
        {
          id: 'fp-bonus-30-min',
          codePrefix: 'FP',
          title: '30 Bonus Minutes on Any 1-Hour Bay Booking',
          subtitle:
            'Guaranteed weekday bay extension for up to 4 players on Tuesday 11 AM – 4 PM reservations.',
          badgeLabel: 'Guaranteed Pilot Offer',
          isPriceDiscount: false,
          retailValueCents: 2500,
          discountCents: 0,
          physicalCogsCents: 200, // Marginal electricity/wear cost for idle bay time
          minSpendCents: 5000,
          distributionWeight: 100,
          maxInventory: 100,
          terms: [
            'Valid with any paid 1-hour simulator bay reservation (minimum $50.00).',
            'Redeemable Tuesdays 11:00 AM – 4:00 PM (America/Kentucky/Louisville).',
            'One pass per group per visit. Synthetic local preview — non-redeemable, no cash value.',
          ],
        },
      ],
    },
  },

  // 3. Riverbend Goods & Provisions — Guaranteed Offer (Local Retail Purchase Incentive)
  {
    merchant: {
      id: 'syn-merchant-riverbend-goods',
      slug: 'riverbend-goods',
      businessName: 'Riverbend Goods & Provisions',
      tagline: 'Small-Batch Home, Pantry & Local Gifts',
      industryLabel: 'Independent Local Retail',
      logoText: 'RG',
      colors: {
        primary: '#7C2D12',
        accent: '#D97706',
        surface: '#FDF8F3',
        ink: '#291711',
      },
    },
    location: {
      id: 'syn-loc-riverbend-downtown',
      name: 'Market Street Shop',
      cityState: 'Jeffersonville, IN',
      businessTimezone: 'America/Kentucky/Louisville',
    },
    campaign: {
      id: 'syn-camp-riverbend-midweek',
      slug: 'midweek-shop-perk',
      name: 'Midweek Neighbor Shopping Perk',
      experienceTemplate: 'guaranteed-offer',
      status: 'active',
      isPrimaryForMerchant: true,
      allowRandomizedLive: false,
      isSyntheticPreview: true,
      startsAtIso: '2026-01-01T00:00:00-05:00',
      endsAtIso: '2027-12-31T23:59:59-05:00',
      eligibleWeekdays: [3, 4], // Wednesday & Thursday
      windowStartMinute: 10 * 60,
      windowEndMinute: 18 * 60,
      windowSummaryLabel: 'Wednesdays & Thursdays, 10:00 AM – 6:00 PM (ET)',
      headline: 'Claim $8 Off Your Midweek Basket',
      subheadline:
        'Stop by Riverbend Goods on Wednesday or Thursday and take $8.00 off any $40+ in-store purchase — guaranteed offer, no guessing required.',
      ctaLabel: 'Claim My $8 Store Pass',
      maxPromotionalExposureCents: 64000,
      serviceFeeCents: 49900,
      rewards: [
        {
          id: 'rg-eight-off-forty',
          codePrefix: 'RG',
          title: '$8 Off Any $40+ In-Store Purchase',
          subtitle: 'Guaranteed $8.00 register discount on housewares, pantry goods, and gifts.',
          badgeLabel: 'Guaranteed Store Savings',
          isPriceDiscount: true,
          retailValueCents: 800,
          discountCents: 800,
          physicalCogsCents: 0,
          minSpendCents: 4000,
          distributionWeight: 100,
          maxInventory: 80,
          terms: [
            'Valid on in-store purchases of $40.00 or more before tax (one per household per visit).',
            'Redeemable Wednesdays & Thursdays 10:00 AM – 6:00 PM (America/Kentucky/Louisville).',
            'Synthetic local preview — non-redeemable, no cash value.',
          ],
        },
      ],
    },
  },
];

// Validate every synthetic fixture against the production Zod schema at module load
export const SYNTHETIC_MERCHANT_CAMPAIGNS: readonly BridgeMerchantCampaignConfig[] =
  RAW_SYNTHETIC_CAMPAIGNS.map((cfg) => bridgeMerchantCampaignConfigSchema.parse(cfg));

export function listSyntheticPublicMerchants(): readonly BridgeMerchantCampaignConfig[] {
  return SYNTHETIC_MERCHANT_CAMPAIGNS.filter((c) => c.campaign.isPrimaryForMerchant);
}

export function findPrimarySyntheticCampaign(
  merchantSlug: string,
  now: Date = new Date()
): BridgeMerchantCampaignConfig | null {
  const normalized = merchantSlug.trim().toLowerCase();
  const match = SYNTHETIC_MERCHANT_CAMPAIGNS.find(
    (entry) => entry.merchant.slug === normalized && entry.campaign.isPrimaryForMerchant
  );
  if (!match) return null;
  if (!isCampaignPubliclyAccessible(match.campaign, now).accessible) {
    return null;
  }
  return match;
}

export function findSyntheticCampaignBySlugs(
  merchantSlug: string,
  campaignSlug: string,
  now: Date = new Date()
): BridgeMerchantCampaignConfig | null {
  const normMerchant = merchantSlug.trim().toLowerCase();
  const normCampaign = campaignSlug.trim().toLowerCase();
  const match = SYNTHETIC_MERCHANT_CAMPAIGNS.find(
    (entry) =>
      entry.merchant.slug === normMerchant && entry.campaign.slug === normCampaign
  );
  if (!match) return null;
  if (!isCampaignPubliclyAccessible(match.campaign, now).accessible) {
    return null;
  }
  return match;
}
