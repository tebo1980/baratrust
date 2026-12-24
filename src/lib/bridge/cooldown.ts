function isValidIanaTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * BaraTrust Bridge â€” Configurable Participation & Cooldown Policy Engine (Phase 3C)
 *
 * Supports:
 * - one_per_campaign: One claim total per session for the entire campaign
 * - rolling_24h: One claim per rolling 24 hours (default for live merchant campaigns)
 * - merchant_calendar_day: One claim per merchant-local calendar day (midnight & DST aware!)
 * - weekly: One claim per 7 merchant-local calendar days
 * - custom_cooldown: Configurable cooldown duration in seconds
 * - demo_mode: Controlled demonstration cooldown (default 5 minutes = 300s)
 *
 * Key Invariant:
 * - Never removes an existing unexpired reward simply because the cooldown has ended.
 * - Keeps animation replay completely separate from claiming.
 */

export const BRIDGE_PARTICIPATION_POLICIES = [
  'one_per_campaign',
  'rolling_24h',
  'merchant_calendar_day',
  'weekly',
  'custom_cooldown',
  'demo_mode',
] as const;

export type BridgeParticipationPolicy = (typeof BRIDGE_PARTICIPATION_POLICIES)[number];

export interface ParticipationPolicyConfig {
  policy: BridgeParticipationPolicy;
  /** Used by rolling_24h (86400), custom_cooldown, and demo_mode (default 300 = 5 min) */
  cooldownSeconds: number;
  businessTimezone: string;
  /** When false (default), an unexpired unredeemed reward blocks issuing a second reward even after cooldown ends */
  allowMultipleOutstanding: boolean;
}

export interface ExistingRewardSummary {
  id: string;
  status: 'issued' | 'redeemed' | 'expired' | 'cancelled';
  issuedAtIso: string;
  expiresAtIso: string;
  nextEligibleAtIso?: string | null;
}

export interface EligibilityDecision {
  canClaimNew: boolean;
  reason:
    | 'eligible'
    | 'one_per_campaign_reached'
    | 'outstanding_reward_active'
    | 'cooldown_active';
  nextEligibleAtIso: string | null;
  remainingCooldownSeconds: number;
  friendlyMessage: string;
}

export const DEFAULT_MERCHANT_PARTICIPATION_CONFIG: ParticipationPolicyConfig = {
  policy: 'rolling_24h',
  cooldownSeconds: 86_400, // 24 hours
  businessTimezone: 'America/Kentucky/Louisville',
  allowMultipleOutstanding: false,
};

export const DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG: ParticipationPolicyConfig = {
  policy: 'demo_mode',
  cooldownSeconds: 300, // 5 minutes
  businessTimezone: 'America/Kentucky/Louisville',
  allowMultipleOutstanding: false,
};

/**
 * Extracts local calendar date parts (year, month, day, hour, minute, second) in an IANA timezone.
 */
function getLocalDateParts(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const num = (t: string) => Number.parseInt(parts.find((p) => p.type === t)?.value ?? '0', 10);
  const rawHour = num('hour');
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: num('minute'),
    second: num('second'),
  };
}

/**
 * Computes the exact UTC instant corresponding to local 00:00:00 (midnight)
 * of `(year, month, day)` in `timeZone`, properly handling DST spring-forward
 * and fall-back transitions without third-party timezone libraries.
 */
export function getMerchantLocalMidnightUtc(
  referenceDate: Date,
  timeZone: string,
  addDays: number
): Date {
  if (!isValidIanaTimezone(timeZone)) {
    throw new Error(`Invalid IANA timezone: ${timeZone}`);
  }
  const base = getLocalDateParts(referenceDate, timeZone);
  // Compute target calendar Y-M-D in UTC calendar arithmetic (handles month/year rollovers cleanly)
  const targetCalendar = new Date(Date.UTC(base.year, base.month - 1, base.day + addDays, 0, 0, 0));
  const tYear = targetCalendar.getUTCFullYear();
  const tMonth = targetCalendar.getUTCMonth() + 1;
  const tDay = targetCalendar.getUTCDate();

  // Iterative offset refinement (converges in 2 steps even across DST boundary!)
  let guessMs = Date.UTC(tYear, tMonth - 1, tDay, 0, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    const localAtGuess = getLocalDateParts(new Date(guessMs), timeZone);
    const localWallAsUtc = Date.UTC(
      localAtGuess.year,
      localAtGuess.month - 1,
      localAtGuess.day,
      localAtGuess.hour,
      localAtGuess.minute,
      localAtGuess.second
    );
    const desiredWallAsUtc = Date.UTC(tYear, tMonth - 1, tDay, 0, 0, 0);
    const diffMs = desiredWallAsUtc - localWallAsUtc;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }

  return new Date(guessMs);
}

/**
 * Computes the authoritative server `nextEligibleAt` timestamp after a claim at `claimedAt`.
 * Returns `null` for `one_per_campaign` (never eligible for a second claim in that campaign).
 */
export function computeNextEligibleAt(
  claimedAt: Date,
  config: ParticipationPolicyConfig
): Date | null {
  switch (config.policy) {
    case 'one_per_campaign':
      return null;
    case 'rolling_24h':
      return new Date(claimedAt.getTime() + 86_400 * 1000);
    case 'merchant_calendar_day':
      return getMerchantLocalMidnightUtc(claimedAt, config.businessTimezone, 1);
    case 'weekly':
      return getMerchantLocalMidnightUtc(claimedAt, config.businessTimezone, 7);
    case 'custom_cooldown':
    case 'demo_mode':
      return new Date(claimedAt.getTime() + Math.max(0, config.cooldownSeconds) * 1000);
  }
}

export function formatCountdownMmSs(remainingSeconds: number): string {
  const safe = Math.max(0, Math.ceil(remainingSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Evaluates whether a returning session can claim a new reward at `now`,
 * preserving existing unexpired rewards and producing customer-friendly messaging.
 */
export function evaluateParticipationEligibility(params: {
  existingRewards: readonly ExistingRewardSummary[];
  config: ParticipationPolicyConfig;
  now: Date;
}): EligibilityDecision {
  const { existingRewards, config, now } = params;
  const nowMs = now.getTime();

  if (existingRewards.length === 0) {
    return {
      canClaimNew: true,
      reason: 'eligible',
      nextEligibleAtIso: null,
      remainingCooldownSeconds: 0,
      friendlyMessage: 'Ready to claim your reward.',
    };
  }

  // Sort newest issued first
  const sorted = [...existingRewards].sort(
    (a, b) => Date.parse(b.issuedAtIso) - Date.parse(a.issuedAtIso)
  );
  const latest = sorted[0];

  // Check if any reward is currently outstanding (issued and not yet expired)
  const outstanding = sorted.find(
    (r) => r.status === 'issued' && Date.parse(r.expiresAtIso) > nowMs
  );

  // 1. One-per-campaign hard cap
  if (config.policy === 'one_per_campaign') {
    const msg =
      latest.status === 'redeemed'
        ? 'Your reward has already been redeemed.'
        : outstanding
          ? 'Your reward is still here!'
          : 'You have already participated in this campaign.';
    return {
      canClaimNew: false,
      reason: 'one_per_campaign_reached',
      nextEligibleAtIso: null,
      remainingCooldownSeconds: 0,
      friendlyMessage: msg,
    };
  }

  // 2. Compute authoritative cooldown expiration from latest claim
  const computedNext = latest.nextEligibleAtIso
    ? new Date(latest.nextEligibleAtIso)
    : computeNextEligibleAt(new Date(latest.issuedAtIso), config);

  const nextMs = computedNext ? computedNext.getTime() : 0;
  const remainingSeconds = Math.max(0, Math.ceil((nextMs - nowMs) / 1000));

  if (computedNext && nowMs < nextMs) {
    let friendlyMessage: string;
    if (latest.status === 'redeemed') {
      friendlyMessage =
        config.policy === 'merchant_calendar_day'
          ? 'Your reward has already been redeemed. Your next opportunity is available tomorrow.'
          : `Your reward has already been redeemed. You can claim another reward in ${formatCountdownMmSs(remainingSeconds)}.`;
    } else if (outstanding) {
      friendlyMessage =
        config.policy === 'merchant_calendar_day'
          ? 'Your reward is still here! Your next opportunity is available tomorrow.'
          : `Your reward is still here! You can claim another reward in ${formatCountdownMmSs(remainingSeconds)}.`;
    } else if (config.policy === 'merchant_calendar_day') {
      friendlyMessage = 'Your next opportunity is available tomorrow.';
    } else {
      friendlyMessage = `You can claim another reward in ${formatCountdownMmSs(remainingSeconds)}.`;
    }

    return {
      canClaimNew: false,
      reason: 'cooldown_active',
      nextEligibleAtIso: computedNext.toISOString(),
      remainingCooldownSeconds: remainingSeconds,
      friendlyMessage,
    };
  }

  // 3. Cooldown has ended â€” check one-outstanding-reward policy (never delete existing reward!)
  if (outstanding && !config.allowMultipleOutstanding) {
    return {
      canClaimNew: false,
      reason: 'outstanding_reward_active',
      nextEligibleAtIso: null,
      remainingCooldownSeconds: 0,
      friendlyMessage:
        'Your reward is still here! Redeem your current pass before claiming another.',
    };
  }

  return {
    canClaimNew: true,
    reason: 'eligible',
    nextEligibleAtIso: null,
    remainingCooldownSeconds: 0,
    friendlyMessage: outstanding
      ? 'Your previous reward is still saved, and you are eligible to claim another!'
      : 'You are eligible to claim a new reward.',
  };
}
