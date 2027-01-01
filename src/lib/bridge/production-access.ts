import crypto from 'node:crypto';
import type { BridgeAuthPrincipal } from '@/lib/bridge/auth';
import { isBridgeProductionRuntime } from '@/lib/bridge/production-guard';

/**
 * BaraTrust Bridge — Default-Closed Private Production Access Architecture (Phase 4B.1)
 *
 * Enforces strict server-side access gating in production runtimes so commercial Bridge
 * functionality remains inaccessible to unauthorized visitors until leadership explicitly
 * authorizes private acceptance testers, selected pilot merchants, or public campaigns.
 *
 * Hard Safety Guarantees:
 * 1. Production defaults to `'closed'` — ALL commercial Bridge customer and staff routes
 *    fail closed (`404` for customer `/play/*`, `403` for commercial staff/operator endpoints)
 *    unless explicitly enabled.
 * 2. Public BaraTrust website (`/`, `/pricing`, `/terms`, etc.) and fictional public Bridge
 *    demonstration (`/bridge`) are NEVER blocked by this module.
 * 3. `'public_campaigns'` mode REQUIRES BOTH `BRIDGE_PRODUCTION_ACCESS_MODE=public_campaigns`
 *    AND explicit leadership approval flag `BRIDGE_PUBLIC_CAMPAIGNS_APPROVED=true`.
 * 4. During `'private_allowlist'` mode:
 *    - Internal acceptance operators (`isBaratrustAdmin === true`) are explicitly authorized.
 *    - Selected pilot merchants are individually authorized via `BRIDGE_PRIVATE_ALLOWED_MERCHANT_SLUGS`
 *      (wildcards `*` are rejected; existing merchant, location, and role RBAC remains intact).
 *    - Customer `/play/[merchant]/[campaign]` access requires BOTH an authorized merchant slug
 *      AND a valid server-signed HMAC-SHA256 invite token/cookie (`bt_bridge_private_access`)
 *      scoped to that merchant/campaign and expiration timestamp.
 */

export const BRIDGE_PRIVATE_ACCESS_COOKIE = 'bt_bridge_private_access';

export type BridgeProductionAccessMode = 'closed' | 'private_allowlist' | 'public_campaigns';

export interface BridgeProductionAccessConfig {
  isProductionRuntime: boolean;
  effectiveMode: BridgeProductionAccessMode | 'non_production';
  publicCampaignsApproved: boolean;
  allowedMerchantSlugs: readonly string[];
}

export interface SignedPrivateCampaignInviteClaims {
  v: 1;
  merchantSlug: string;
  /** Exact campaign slug or '*' strictly for a single merchant's private acceptance testing */
  campaignSlug: string;
  /** Unix epoch seconds */
  exp: number;
  /** Non-PII operational label (e.g. 'internal-acceptance', 'merchant-1-dry-run') */
  lbl: string;
}

export interface PrivateInviteVerificationResult {
  valid: boolean;
  reason: 'valid' | 'missing' | 'malformed' | 'invalid_signature' | 'expired' | 'scope_mismatch';
  claims: SignedPrivateCampaignInviteClaims | null;
}

function normalizeSlug(raw: string | undefined | null): string {
  return (raw ?? '').trim().toLowerCase();
}

function parseAllowlistedSlugs(raw: string | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = normalizeSlug(part);
    // Reject empty entries and wildcards — merchants must be individually authorized
    if (!clean || clean.includes('*') || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(clean)) {
      continue;
    }
    out.add(clean);
  }
  return Array.from(out);
}

function resolvePrivateInviteSigningSecret(
  env: Record<string, string | undefined> = process.env,
  explicitSecret?: string
): string | null {
  const candidate = (explicitSecret ?? env.BRIDGE_SESSION_SECRET ?? '').trim();
  if (candidate.length >= 32) {
    return candidate;
  }
  if (!isBridgeProductionRuntime(env)) {
    return 'bridge-local-dev-private-invite-signing-secret-do-not-use-in-prod';
  }
  return null;
}

/**
 * Resolves the authoritative server-side production access posture.
 * Always defaults to `'closed'` in production unless explicitly configured.
 */
export function resolveBridgeProductionAccessConfig(
  env: Record<string, string | undefined> = process.env
): BridgeProductionAccessConfig {
  if (!isBridgeProductionRuntime(env)) {
    return {
      isProductionRuntime: false,
      effectiveMode: 'non_production',
      publicCampaignsApproved: false,
      allowedMerchantSlugs: [],
    };
  }

  const allowedMerchantSlugs = parseAllowlistedSlugs(env.BRIDGE_PRIVATE_ALLOWED_MERCHANT_SLUGS);
  const publicCampaignsApproved = env.BRIDGE_PUBLIC_CAMPAIGNS_APPROVED === 'true';

  if (env.BRIDGE_PRODUCTION_DB_ENABLED !== 'true') {
    return {
      isProductionRuntime: true,
      effectiveMode: 'closed',
      publicCampaignsApproved,
      allowedMerchantSlugs,
    };
  }

  const requestedMode = (env.BRIDGE_PRODUCTION_ACCESS_MODE ?? '').trim().toLowerCase();

  if (requestedMode === 'private_allowlist') {
    return {
      isProductionRuntime: true,
      effectiveMode: 'private_allowlist',
      publicCampaignsApproved,
      allowedMerchantSlugs,
    };
  }

  if (requestedMode === 'public_campaigns' && publicCampaignsApproved) {
    return {
      isProductionRuntime: true,
      effectiveMode: 'public_campaigns',
      publicCampaignsApproved: true,
      allowedMerchantSlugs,
    };
  }

  // Default-closed for omitted, unknown, or unapproved public_campaigns modes
  return {
    isProductionRuntime: true,
    effectiveMode: 'closed',
    publicCampaignsApproved,
    allowedMerchantSlugs,
  };
}

/**
 * Mints a signed HMAC-SHA256 controlled-distribution invite token for private production
 * acceptance testing of a specific merchant campaign.
 */
export function createSignedPrivateCampaignInviteToken(params: {
  merchantSlug: string;
  campaignSlug: string;
  expiresAtIso: string;
  issuedLabel?: string;
  secret?: string;
  env?: Record<string, string | undefined>;
}): string {
  const env = params.env ?? process.env;
  const secret = resolvePrivateInviteSigningSecret(env, params.secret);
  if (!secret) {
    throw new Error('BRIDGE_SESSION_SECRET (>= 32 chars) is required to mint private invite tokens.');
  }

  const merchantSlug = normalizeSlug(params.merchantSlug);
  const campaignSlug =
    params.campaignSlug.trim() === '*' ? '*' : normalizeSlug(params.campaignSlug);
  if (!merchantSlug || merchantSlug.includes('*')) {
    throw new Error('Private invite token requires a specific non-wildcard merchantSlug.');
  }
  if (!campaignSlug) {
    throw new Error('Private invite token requires a campaignSlug.');
  }

  const expMs = Date.parse(params.expiresAtIso);
  if (!Number.isFinite(expMs)) {
    throw new Error('Private invite token requires a valid expiresAtIso timestamp.');
  }

  const claims: SignedPrivateCampaignInviteClaims = {
    v: 1,
    merchantSlug,
    campaignSlug,
    exp: Math.floor(expMs / 1000),
    lbl: (params.issuedLabel || 'private-acceptance').trim().slice(0, 48),
  };

  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`bridge-private-invite:v1:${payloadB64}`)
    .digest('base64url');

  return `v1.${payloadB64}.${sig}`;
}

/**
 * Timing-safe verification of a signed private campaign invite token/cookie.
 */
export function verifySignedPrivateCampaignInviteToken(
  rawToken: string | undefined | null,
  params: {
    merchantSlug: string;
    campaignSlug?: string | null;
    now?: Date;
    secret?: string;
    env?: Record<string, string | undefined>;
  }
): PrivateInviteVerificationResult {
  const token = (rawToken ?? '').trim();
  if (!token) {
    return { valid: false, reason: 'missing', claims: null };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
    return { valid: false, reason: 'malformed', claims: null };
  }

  const secret = resolvePrivateInviteSigningSecret(params.env ?? process.env, params.secret);
  if (!secret) {
    return { valid: false, reason: 'invalid_signature', claims: null };
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`bridge-private-invite:v1:${parts[1]}`)
    .digest('base64url');

  const actualBuf = Buffer.from(parts[2], 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'invalid_signature', claims: null };
  }

  let claims: SignedPrivateCampaignInviteClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as SignedPrivateCampaignInviteClaims;
  } catch {
    return { valid: false, reason: 'malformed', claims: null };
  }

  if (
    !claims ||
    claims.v !== 1 ||
    typeof claims.merchantSlug !== 'string' ||
    typeof claims.campaignSlug !== 'string' ||
    typeof claims.exp !== 'number'
  ) {
    return { valid: false, reason: 'malformed', claims: null };
  }

  const nowSec = Math.floor((params.now ?? new Date()).getTime() / 1000);
  if (nowSec >= claims.exp) {
    return { valid: false, reason: 'expired', claims };
  }

  const targetMerchant = normalizeSlug(params.merchantSlug);
  if (claims.merchantSlug !== targetMerchant) {
    return { valid: false, reason: 'scope_mismatch', claims };
  }

  if (params.campaignSlug) {
    const targetCampaign = normalizeSlug(params.campaignSlug);
    if (claims.campaignSlug !== '*' && claims.campaignSlug !== targetCampaign) {
      return { valid: false, reason: 'scope_mismatch', claims };
    }
  }

  return { valid: true, reason: 'valid', claims };
}

export function resolvePrivateAccessCookieOptions(
  expiresAtEpochSec: number,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env
) {
  const maxAge = Math.max(60, Math.min(7 * 24 * 60 * 60, expiresAtEpochSec - Math.floor(now.getTime() / 1000)));
  return {
    httpOnly: true,
    secure: isBridgeProductionRuntime(env) || env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge,
  };
}

/**
 * Authoritative server-side customer campaign gate for `/play/*` and `/api/bridge/play/*`.
 * Unauthorized visitors receive `404` so private production acceptance routes do not leak existence.
 */
export function evaluateProductionCustomerCampaignAccess(params: {
  merchantSlug: string;
  campaignSlug?: string | null;
  privateInviteToken?: string | null;
  now?: Date;
  env?: Record<string, string | undefined>;
}): {
  allowed: boolean;
  httpStatus: 200 | 404;
  reason:
    | 'non_production'
    | 'production_access_closed'
    | 'merchant_not_allowlisted'
    | 'private_invite_required'
    | 'private_invite_authorized'
    | 'public_campaigns_approved';
} {
  const env = params.env ?? process.env;
  const cfg = resolveBridgeProductionAccessConfig(env);

  if (!cfg.isProductionRuntime) {
    return { allowed: true, httpStatus: 200, reason: 'non_production' };
  }

  if (cfg.effectiveMode === 'closed') {
    return { allowed: false, httpStatus: 404, reason: 'production_access_closed' };
  }

  const merchantSlug = normalizeSlug(params.merchantSlug);

  if (cfg.effectiveMode === 'private_allowlist') {
    if (!cfg.allowedMerchantSlugs.includes(merchantSlug)) {
      return { allowed: false, httpStatus: 404, reason: 'merchant_not_allowlisted' };
    }
    const check = verifySignedPrivateCampaignInviteToken(params.privateInviteToken, {
      merchantSlug,
      campaignSlug: params.campaignSlug,
      now: params.now,
      env,
    });
    if (!check.valid) {
      return { allowed: false, httpStatus: 404, reason: 'private_invite_required' };
    }
    return { allowed: true, httpStatus: 200, reason: 'private_invite_authorized' };
  }

  // effectiveMode === 'public_campaigns' (only reachable when BRIDGE_PUBLIC_CAMPAIGNS_APPROVED === 'true')
  if (cfg.allowedMerchantSlugs.length > 0 && !cfg.allowedMerchantSlugs.includes(merchantSlug)) {
    return { allowed: false, httpStatus: 404, reason: 'merchant_not_allowlisted' };
  }
  return { allowed: true, httpStatus: 200, reason: 'public_campaigns_approved' };
}

/**
 * Authoritative server-side staff/operator access gate for `/merchant/*`, `/internal/bridge`,
 * and all commercial Bridge APIs in production.
 * Preserves existing merchant, location, and role isolation without weakening RBAC.
 */
export function evaluateProductionStaffConsoleAccess(params: {
  principal: BridgeAuthPrincipal | null | undefined;
  activeMerchantSlugs: readonly string[];
  env?: Record<string, string | undefined>;
}): {
  allowed: boolean;
  httpStatus: 200 | 401 | 403;
  reason:
    | 'non_production'
    | 'unauthenticated'
    | 'production_access_closed'
    | 'operator_authorized'
    | 'merchant_allowlisted'
    | 'merchant_not_authorized_for_private_pilot'
    | 'public_campaigns_approved';
  authorizedMerchantSlugs: readonly string[] | null;
} {
  const env = params.env ?? process.env;
  const cfg = resolveBridgeProductionAccessConfig(env);

  if (!cfg.isProductionRuntime) {
    return {
      allowed: true,
      httpStatus: 200,
      reason: 'non_production',
      authorizedMerchantSlugs: null,
    };
  }

  if (!params.principal) {
    return {
      allowed: false,
      httpStatus: 401,
      reason: 'unauthenticated',
      authorizedMerchantSlugs: [],
    };
  }

  if (cfg.effectiveMode === 'closed') {
    return {
      allowed: false,
      httpStatus: 403,
      reason: 'production_access_closed',
      authorizedMerchantSlugs: [],
    };
  }

  // Authorized BaraTrust internal acceptance operators are explicitly permitted once mode is active
  if (params.principal.isBaratrustAdmin) {
    return {
      allowed: true,
      httpStatus: 200,
      reason: 'operator_authorized',
      authorizedMerchantSlugs: null,
    };
  }

  if (cfg.effectiveMode === 'private_allowlist') {
    const matched = params.activeMerchantSlugs
      .map((s) => normalizeSlug(s))
      .filter((s) => cfg.allowedMerchantSlugs.includes(s));
    if (matched.length === 0) {
      return {
        allowed: false,
        httpStatus: 403,
        reason: 'merchant_not_authorized_for_private_pilot',
        authorizedMerchantSlugs: [],
      };
    }
    return {
      allowed: true,
      httpStatus: 200,
      reason: 'merchant_allowlisted',
      authorizedMerchantSlugs: matched,
    };
  }

  // effectiveMode === 'public_campaigns'
  if (cfg.allowedMerchantSlugs.length > 0) {
    const matched = params.activeMerchantSlugs
      .map((s) => normalizeSlug(s))
      .filter((s) => cfg.allowedMerchantSlugs.includes(s));
    if (matched.length === 0) {
      return {
        allowed: false,
        httpStatus: 403,
        reason: 'merchant_not_authorized_for_private_pilot',
        authorizedMerchantSlugs: [],
      };
    }
    return {
      allowed: true,
      httpStatus: 200,
      reason: 'public_campaigns_approved',
      authorizedMerchantSlugs: matched,
    };
  }

  return {
    allowed: true,
    httpStatus: 200,
    reason: 'public_campaigns_approved',
    authorizedMerchantSlugs: null,
  };
}
