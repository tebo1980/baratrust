import type {
  BridgeParticipationPolicy,
  ParticipationPolicyConfig,
} from '@/lib/bridge/cooldown';
import { resolveBridgeRuntimeEnvironmentMode } from '@/lib/bridge/runtime-environment';
import { isBridgeStagingOrPreviewDeployment } from '@/lib/bridge/staging-guard';

/**
 * BaraTrust Bridge — Temporary Staging-Only Cooldown Override (Phase 3F.12.1)
 *
 * Allows an authorized, time-bounded (<= 48 hours), single-campaign cooldown override
 * exclusively on protected staging / non-production environments so physical acceptance
 * testing can proceed smoothly WITHOUT mutating the underlying `rolling_24h` database
 * policy, clearing cookies, or modifying historical reward/transaction records.
 *
 * Hard Safety Invariants:
 * 1. NEVER active in production (`VERCEL_ENV === 'production'`, `BRIDGE_RUNTIME_ENV === 'production'`,
 *    or `resolveBridgeRuntimeEnvironmentMode(env) === 'production'`), even if override env vars exist.
 * 2. Requires explicit opt-in (`BRIDGE_STAGING_COOLDOWN_OVERRIDE_ENABLED === 'true'`).
 * 3. Strictly targets ONE exact `(merchantSlug, campaignSlug)` pair (wildcards rejected).
 * 4. Strictly bounded to a maximum of 48 hours from `activatedAtIso`, automatically restoring
 *    the original database cooldown policy once `now >= effectiveExpiresAt` with zero manual action.
 * 5. Supports immediate early manual restoration via either:
 *    - Operator action (`staging_cooldown_override.restored` audit event in `bridge_audit_events`), or
 *    - Setting `BRIDGE_STAGING_COOLDOWN_OVERRIDE_ENABLED=false` / removing the Preview env var.
 * 6. NEVER weakens single-use redemption, duplicate rejection, one-outstanding-active-reward
 *    enforcement, inventory/exposure caps, minimum spend, eligible hours, or auth boundaries.
 */

export const STAGING_COOLDOWN_OVERRIDE_NOTICE =
  'Testing Mode — Reward Cooldown Temporarily Disabled';

export const MAX_STAGING_COOLDOWN_OVERRIDE_HOURS = 48;
export const MAX_STAGING_COOLDOWN_OVERRIDE_MS =
  MAX_STAGING_COOLDOWN_OVERRIDE_HOURS * 60 * 60 * 1000;

export const STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE =
  'staging_cooldown_override.restored';

export type StagingCooldownOverrideReason =
  | 'active'
  | 'production_blocked'
  | 'non_staging_environment'
  | 'disabled'
  | 'campaign_not_targeted'
  | 'invalid_window'
  | 'not_yet_active'
  | 'expired'
  | 'manually_restored';

export interface StagingCooldownOverrideEvaluation {
  active: boolean;
  reason: StagingCooldownOverrideReason;
  noticeText: string | null;
  merchantSlug: string | null;
  campaignSlug: string | null;
  activatedAtIso: string | null;
  expiresAtIso: string | null;
  remainingOverrideSeconds: number;
}

export interface PublicStagingCooldownOverrideSummary {
  active: true;
  noticeText: string;
  activatedAtIso: string;
  expiresAtIso: string;
  remainingOverrideSeconds: number;
  preservedPolicy: BridgeParticipationPolicy;
  preservedCooldownSeconds: number;
}

function normalizeSlug(raw: string | undefined): string {
  return (raw ?? '').trim().toLowerCase();
}

/**
 * Evaluates whether the temporary staging cooldown override is active for a specific
 * `(merchantSlug, campaignSlug)` at timestamp `now`.
 */
export function resolveTemporaryStagingCooldownOverride(params: {
  merchantSlug: string;
  campaignSlug: string;
  now?: Date;
  manuallyRestoredAtIso?: string | null;
  env?: Record<string, string | undefined>;
}): StagingCooldownOverrideEvaluation {
  const env = params.env ?? process.env;
  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  const inactive = (
    reason: Exclude<StagingCooldownOverrideReason, 'active'>,
    extra?: {
      merchantSlug?: string | null;
      campaignSlug?: string | null;
      activatedAtIso?: string | null;
      expiresAtIso?: string | null;
    }
  ): StagingCooldownOverrideEvaluation => ({
    active: false,
    reason,
    noticeText: null,
    merchantSlug: extra?.merchantSlug ?? null,
    campaignSlug: extra?.campaignSlug ?? null,
    activatedAtIso: extra?.activatedAtIso ?? null,
    expiresAtIso: extra?.expiresAtIso ?? null,
    remainingOverrideSeconds: 0,
  });

  // 1. Absolute production hard-block (cannot ever operate in production)
  if (
    env.VERCEL_ENV === 'production' ||
    env.BRIDGE_RUNTIME_ENV === 'production' ||
    resolveBridgeRuntimeEnvironmentMode(env) === 'production'
  ) {
    return inactive('production_blocked');
  }

  // 2. Allow ONLY on protected staging/preview deployments OR explicit local test/sandbox runs
  const isAllowedNonProdRuntime =
    isBridgeStagingOrPreviewDeployment(env) ||
    env.NODE_ENV === 'test' ||
    env.BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true';
  if (!isAllowedNonProdRuntime) {
    return inactive('non_staging_environment');
  }

  // 3. Explicit opt-in flag required
  if (env.BRIDGE_STAGING_COOLDOWN_OVERRIDE_ENABLED !== 'true') {
    return inactive('disabled');
  }

  // 4. Strict single-campaign slug targeting (no empty strings, no wildcards)
  const targetMerchant = normalizeSlug(env.BRIDGE_STAGING_COOLDOWN_OVERRIDE_MERCHANT_SLUG);
  const targetCampaign = normalizeSlug(env.BRIDGE_STAGING_COOLDOWN_OVERRIDE_CAMPAIGN_SLUG);
  if (
    !targetMerchant ||
    !targetCampaign ||
    targetMerchant.includes('*') ||
    targetCampaign.includes('*')
  ) {
    return inactive('campaign_not_targeted');
  }

  if (
    normalizeSlug(params.merchantSlug) !== targetMerchant ||
    normalizeSlug(params.campaignSlug) !== targetCampaign
  ) {
    return inactive('campaign_not_targeted');
  }

  // 5. Strict 48-hour bounded automatic expiration window
  const activatedRaw = (env.BRIDGE_STAGING_COOLDOWN_OVERRIDE_ACTIVATED_AT ?? '').trim();
  const expiresRaw = (env.BRIDGE_STAGING_COOLDOWN_OVERRIDE_EXPIRES_AT ?? '').trim();
  const activatedMs = Date.parse(activatedRaw);
  const requestedExpiresMs = Date.parse(expiresRaw);

  if (!activatedRaw || !expiresRaw || !Number.isFinite(activatedMs) || !Number.isFinite(requestedExpiresMs)) {
    return inactive('invalid_window', {
      merchantSlug: targetMerchant,
      campaignSlug: targetCampaign,
    });
  }

  // Hard cap: override duration can NEVER exceed 48 hours from activatedAt
  const cappedExpiresMs = Math.min(
    requestedExpiresMs,
    activatedMs + MAX_STAGING_COOLDOWN_OVERRIDE_MS
  );
  if (cappedExpiresMs <= activatedMs) {
    return inactive('invalid_window', {
      merchantSlug: targetMerchant,
      campaignSlug: targetCampaign,
    });
  }

  const activatedAtIso = new Date(activatedMs).toISOString();
  const expiresAtIso = new Date(cappedExpiresMs).toISOString();

  if (nowMs < activatedMs) {
    return inactive('not_yet_active', {
      merchantSlug: targetMerchant,
      campaignSlug: targetCampaign,
      activatedAtIso,
      expiresAtIso,
    });
  }

  if (nowMs >= cappedExpiresMs) {
    return inactive('expired', {
      merchantSlug: targetMerchant,
      campaignSlug: targetCampaign,
      activatedAtIso,
      expiresAtIso,
    });
  }

  // 6. Early manual restoration check (recorded in bridge_audit_events at or after activatedAt)
  if (params.manuallyRestoredAtIso) {
    const restoredMs = Date.parse(params.manuallyRestoredAtIso);
    if (Number.isFinite(restoredMs) && restoredMs >= activatedMs && restoredMs <= nowMs) {
      return inactive('manually_restored', {
        merchantSlug: targetMerchant,
        campaignSlug: targetCampaign,
        activatedAtIso,
        expiresAtIso,
      });
    }
  }

  return {
    active: true,
    reason: 'active',
    noticeText: STAGING_COOLDOWN_OVERRIDE_NOTICE,
    merchantSlug: targetMerchant,
    campaignSlug: targetCampaign,
    activatedAtIso,
    expiresAtIso,
    remainingOverrideSeconds: Math.max(0, Math.ceil((cappedExpiresMs - nowMs) / 1000)),
  };
}

/**
 * Derives the effective runtime participation policy while preserving the original DB config
 * and keeping `allowMultipleOutstanding` (one active pass per session) strictly intact.
 */
export function applyTemporaryStagingCooldownOverrideToPolicy(
  originalConfig: ParticipationPolicyConfig,
  override: StagingCooldownOverrideEvaluation
): {
  effectivePolicyConfig: ParticipationPolicyConfig;
  ignoreStoredNextEligibleAt: boolean;
} {
  if (!override.active) {
    return {
      effectivePolicyConfig: originalConfig,
      ignoreStoredNextEligibleAt: false,
    };
  }

  return {
    effectivePolicyConfig: {
      policy: 'custom_cooldown',
      cooldownSeconds: 0,
      businessTimezone: originalConfig.businessTimezone,
      // Explicitly preserve one-outstanding-active-reward-per-session protection!
      allowMultipleOutstanding: originalConfig.allowMultipleOutstanding,
    },
    ignoreStoredNextEligibleAt: true,
  };
}

export function buildPublicStagingCooldownOverrideSummary(
  override: StagingCooldownOverrideEvaluation,
  originalConfig: ParticipationPolicyConfig
): PublicStagingCooldownOverrideSummary | null {
  if (!override.active || !override.noticeText || !override.activatedAtIso || !override.expiresAtIso) {
    return null;
  }
  return {
    active: true,
    noticeText: override.noticeText,
    activatedAtIso: override.activatedAtIso,
    expiresAtIso: override.expiresAtIso,
    remainingOverrideSeconds: override.remainingOverrideSeconds,
    preservedPolicy: originalConfig.policy,
    preservedCooldownSeconds: originalConfig.cooldownSeconds,
  };
}
