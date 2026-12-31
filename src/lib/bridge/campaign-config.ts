import { z } from 'zod';

/**
 * BaraTrust Bridge — Reusable Multi-Merchant Campaign Configuration,
 * Lifecycle State Machine, Timezone Window Evaluation, and Feature Flags (Phase 3B)
 */

export const BRIDGE_EXPERIENCE_TEMPLATES = ['guaranteed-offer', 'mystery-lantern'] as const;
export type BridgeExperienceTemplateKey = (typeof BRIDGE_EXPERIENCE_TEMPLATES)[number];

export const BRIDGE_CAMPAIGN_STATUSES = [
  'draft',
  'scheduled',
  'active',
  'paused',
  'ended',
  'archived',
] as const;
export type BridgeCampaignStatus = (typeof BRIDGE_CAMPAIGN_STATUSES)[number];

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const bridgeRewardConfigSchema = z
  .object({
    id: z.string().min(1),
    codePrefix: z.string().min(2).max(10),
    title: z.string().min(2).max(120),
    subtitle: z.string().max(260),
    badgeLabel: z.string().min(1).max(40),
    isPriceDiscount: z.boolean(),
    retailValueCents: z.number().int().min(0),
    discountCents: z.number().int().min(0),
    physicalCogsCents: z.number().int().min(0),
    minSpendCents: z.number().int().min(0),
    distributionWeight: z.number().int().min(1).max(100),
    maxInventory: z.number().int().min(0),
    terms: z.array(z.string().min(1)).min(1),
  })
  .superRefine((reward, ctx) => {
    if (reward.isPriceDiscount && reward.physicalCogsCents !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['physicalCogsCents'],
        message: 'Refined Option A: Price-discount rewards must have physicalCogsCents === 0.',
      });
    }
    if (reward.isPriceDiscount && reward.discountCents <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discountCents'],
        message: 'Price-discount rewards must specify a positive discountCents amount.',
      });
    }
    if (!reward.isPriceDiscount && reward.discountCents !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discountCents'],
        message: 'Refined Option A: Complimentary physical-item rewards must have discountCents === 0.',
      });
    }
  });

export const bridgeMerchantCampaignConfigSchema = z
  .object({
    merchant: z.object({
      id: z.string().min(1),
      slug: z.string().regex(SLUG_RE, 'Merchant slug must be lowercase URL-safe kebab-case.'),
      businessName: z.string().min(2).max(120),
      tagline: z.string().max(160),
      industryLabel: z.string().min(2).max(80),
      logoText: z.string().min(1).max(4),
      logoUrl: z.string().url().optional(),
      colors: z.object({
        primary: z.string().regex(HEX_COLOR_RE, 'Primary color must be a 6-digit hex color.'),
        accent: z.string().regex(HEX_COLOR_RE, 'Accent color must be a 6-digit hex color.'),
        surface: z.string().regex(HEX_COLOR_RE, 'Surface color must be a 6-digit hex color.'),
        ink: z.string().regex(HEX_COLOR_RE, 'Ink color must be a 6-digit hex color.'),
      }),
    }),
    location: z.object({
      id: z.string().min(1),
      name: z.string().min(2).max(120),
      cityState: z.string().min(2).max(120),
      businessTimezone: z.string().refine(isValidIanaTimezone, 'Invalid IANA business timezone.'),
    }),
    campaign: z.object({
      id: z.string().min(1),
      slug: z.string().regex(SLUG_RE, 'Campaign slug must be lowercase URL-safe kebab-case.'),
      name: z.string().min(2).max(120),
      experienceTemplate: z.enum(BRIDGE_EXPERIENCE_TEMPLATES),
      status: z.enum(BRIDGE_CAMPAIGN_STATUSES),
      isPrimaryForMerchant: z.boolean(),
      /**
       * Randomized live promotional campaigns remain disabled by default pending
       * separate legal approval. Guaranteed Offer is the preferred pilot format.
       */
      allowRandomizedLive: z.boolean().default(false),
      isSyntheticPreview: z.boolean().default(false),
      startsAtIso: z.string().datetime({ offset: true }),
      endsAtIso: z.string().datetime({ offset: true }),
      eligibleWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
      windowStartMinute: z.number().int().min(0).max(1439),
      windowEndMinute: z.number().int().min(1).max(1440),
      windowSummaryLabel: z.string().min(2).max(120),
      headline: z.string().min(3).max(140),
      subheadline: z.string().min(3).max(260),
      ctaLabel: z.string().min(2).max(60),
      maxPromotionalExposureCents: z.number().int().min(0),
      serviceFeeCents: z.number().int().min(0).default(49900),
      rewards: z.array(bridgeRewardConfigSchema).min(1).max(5),
    }),
  })
  .superRefine((data, ctx) => {
    const startMs = Date.parse(data.campaign.startsAtIso);
    const endMs = Date.parse(data.campaign.endsAtIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['campaign', 'endsAtIso'],
        message: 'Campaign endsAtIso must be strictly after startsAtIso.',
      });
    }

    if (data.campaign.windowEndMinute <= data.campaign.windowStartMinute) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['campaign', 'windowEndMinute'],
        message: 'windowEndMinute must be strictly greater than windowStartMinute.',
      });
    }

    // Randomized live campaigns (non-synthetic with >1 reward or mystery-lantern) are blocked unless explicitly approved
    const isRandomized =
      data.campaign.experienceTemplate === 'mystery-lantern' || data.campaign.rewards.length > 1;
    if (
      !data.campaign.isSyntheticPreview &&
      isRandomized &&
      !data.campaign.allowRandomizedLive
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['campaign', 'allowRandomizedLive'],
        message:
          'Randomized live campaigns are disabled pending separate approval. Use guaranteed-offer for initial live pilots.',
      });
    }

    // Validate maximum promotional exposure covers configured reward inventory
    const computedMaxExposureCents = data.campaign.rewards.reduce((sum, r) => {
      const unitPromoCents = r.isPriceDiscount ? r.discountCents : r.physicalCogsCents;
      return sum + unitPromoCents * r.maxInventory;
    }, 0);

    if (computedMaxExposureCents > data.campaign.maxPromotionalExposureCents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['campaign', 'maxPromotionalExposureCents'],
        message: `Configured reward inventory exposure (${computedMaxExposureCents} cents) exceeds maxPromotionalExposureCents (${data.campaign.maxPromotionalExposureCents} cents).`,
      });
    }
  });

export type BridgeMerchantCampaignConfig = z.infer<typeof bridgeMerchantCampaignConfigSchema>;

const ALLOWED_LIFECYCLE_TRANSITIONS: Readonly<
  Record<BridgeCampaignStatus, readonly BridgeCampaignStatus[]>
> = {
  draft: ['scheduled', 'active', 'archived'],
  scheduled: ['active', 'paused', 'archived'],
  active: ['paused', 'ended'],
  paused: ['active', 'ended', 'archived'],
  ended: ['archived'],
  archived: [],
};

export function canTransitionCampaignStatus(
  from: BridgeCampaignStatus,
  to: BridgeCampaignStatus
): boolean {
  return ALLOWED_LIFECYCLE_TRANSITIONS[from].includes(to);
}

/**
 * Evaluates whether a campaign is publicly accessible at `now`.
 * Strictly fail-closed: draft, scheduled, paused, ended, archived, or out-of-range
 * campaigns are NEVER publicly accessible.
 */
export function isCampaignPubliclyAccessible(
  campaign: Pick<BridgeMerchantCampaignConfig['campaign'], 'status' | 'startsAtIso' | 'endsAtIso'>,
  now: Date = new Date()
): { accessible: boolean; reason: 'active' | 'inactive_status' | 'before_start' | 'after_end' } {
  if (campaign.status !== 'active') {
    return { accessible: false, reason: 'inactive_status' };
  }
  const nowMs = now.getTime();
  if (nowMs < Date.parse(campaign.startsAtIso)) {
    return { accessible: false, reason: 'before_start' };
  }
  if (nowMs >= Date.parse(campaign.endsAtIso)) {
    return { accessible: false, reason: 'after_end' };
  }
  return { accessible: true, reason: 'active' };
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface LocalBusinessClock {
  weekday: number; // 0=Sun..6=Sat
  hour: number;
  minute: number;
  minuteOfDay: number;
  timezone: string;
}

/**
 * Converts a UTC Date into the merchant's local business weekday and minute-of-day
 * using standard IANA timezone rules (including DST transitions).
 */
export function getLocalBusinessClock(date: Date, businessTimezone: string): LocalBusinessClock {
  if (!isValidIanaTimezone(businessTimezone)) {
    throw new Error(`Invalid IANA business timezone: ${businessTimezone}`);
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: businessTimezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
  const rawHour = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);

  return {
    weekday: WEEKDAY_MAP[weekdayStr] ?? 0,
    hour,
    minute,
    minuteOfDay: hour * 60 + minute,
    timezone: businessTimezone,
  };
}

/**
 * Evaluates whether `now` falls inside the campaign's local business redemption window.
 */
export function isWithinLocalBusinessWindow(params: {
  now: Date;
  businessTimezone: string;
  eligibleWeekdays: readonly number[];
  windowStartMinute: number;
  windowEndMinute: number;
}): { eligible: boolean; localClock: LocalBusinessClock } {
  const localClock = getLocalBusinessClock(params.now, params.businessTimezone);
  const dayMatches = params.eligibleWeekdays.includes(localClock.weekday);
  // 1439 (23:59 / 11:59 PM) is the maximum HTML time-input value and represents end-of-day inclusive.
  const effectiveEndMinute = params.windowEndMinute >= 1439 ? 1440 : params.windowEndMinute;
  const timeMatches =
    localClock.minuteOfDay >= params.windowStartMinute &&
    localClock.minuteOfDay < effectiveEndMinute;
  return {
    eligible: dayMatches && timeMatches,
    localClock,
  };
}

/**
 * Fail-closed default-off feature flag for synthetic `/play/*` local previews.
 *
 * Guarantees synthetic fictional merchant previews can NEVER become publicly
 * accessible in a production runtime, even if a developer forgets a flag.
 */
export function isBridgeSyntheticPreviewsEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (env.VERCEL_ENV === 'production' || env.BRIDGE_RUNTIME_ENV === 'production') {
    return false;
  }
  return env.BRIDGE_SYNTHETIC_PREVIEWS_ENABLED === 'true';
}

export function formatCentsUsd(cents: number): string {
  const dollars = cents / 100;
  return `$${dollars.toFixed(2)}`;
}

const OFFER_WORDING_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'any',
  'at',
  'by',
  'claim',
  'deal',
  'discount',
  'for',
  'free',
  'from',
  'get',
  'guaranteed',
  'in',
  'min',
  'minimum',
  'more',
  'my',
  'next',
  'now',
  'of',
  'off',
  'on',
  'one',
  'or',
  'order',
  'our',
  'pass',
  'per',
  'plus',
  'promo',
  'qualifying',
  'reward',
  'save',
  'spend',
  'special',
  'the',
  'this',
  'to',
  'today',
  'valid',
  'visit',
  'with',
  'your',
]);

function extractOfferDescriptorTokens(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/\$?\d+(?:\.\d+)?\+?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of cleaned.split(/\s+/)) {
    if (raw.length < 3 || OFFER_WORDING_STOPWORDS.has(raw)) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      tokens.push(raw);
    }
  }
  return tokens;
}

export interface OfferWordingConsistencyResult {
  consistent: boolean;
  headlineOnlyTerms: string[];
  rewardOnlyTerms: string[];
  warningMessage: string | null;
}

/**
 * Compares the customer-facing campaign headline and reward card title to catch
 * inconsistent scope wording (e.g., "Simulator Bay & Lounge Visit" vs "Bay & Kitchen Visit")
 * before a campaign is activated for a merchant.
 */
export function checkOfferWordingConsistency(
  headline: string,
  rewardTitle: string
): OfferWordingConsistencyResult {
  const hTrim = headline.trim();
  const rTrim = rewardTitle.trim();
  if (!hTrim || !rTrim) {
    return {
      consistent: true,
      headlineOnlyTerms: [],
      rewardOnlyTerms: [],
      warningMessage: null,
    };
  }

  const hTokens = extractOfferDescriptorTokens(hTrim);
  const rTokens = extractOfferDescriptorTokens(rTrim);
  const hSet = new Set(hTokens);
  const rSet = new Set(rTokens);

  const headlineOnlyTerms = hTokens.filter((t) => !rSet.has(t));
  const rewardOnlyTerms = rTokens.filter((t) => !hSet.has(t));

  if (headlineOnlyTerms.length === 0 && rewardOnlyTerms.length === 0) {
    return {
      consistent: true,
      headlineOnlyTerms: [],
      rewardOnlyTerms: [],
      warningMessage: null,
    };
  }

  const parts: string[] = [];
  if (headlineOnlyTerms.length > 0) {
    parts.push(`headline includes "${headlineOnlyTerms.join(', ')}"`);
  }
  if (rewardOnlyTerms.length > 0) {
    parts.push(`reward card includes "${rewardOnlyTerms.join(', ')}"`);
  }

  return {
    consistent: false,
    headlineOnlyTerms,
    rewardOnlyTerms,
    warningMessage: `Offer wording mismatch detected before launch: ${parts.join(' while ')}. Standardize the headline and reward card wording so customers see one consistent offer description.`,
  };
}
