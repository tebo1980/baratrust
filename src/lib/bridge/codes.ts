import crypto from 'crypto';

/**
 * BaraTrust Bridge — Cryptographic Code, Reference, Payload Hash & Session Cookie Helpers (Phase 3C)
 *
 * Security design:
 * - Uses Node's CSPRNG (`crypto.randomBytes`) exclusively — never `Math.random()`.
 * - Opaque QR references carry 128 bits of entropy (`bt_r_<22 base64url chars>`)
 *   and embed ZERO customer PII, financial values, or merchant credentials.
 * - Manual fallback codes use Crockford Base32 (no 0/O/1/I/L ambiguity) in
 *   `PREFIX-XXXX-XXXX` format (~40 bits of entropy per code) for easy cashier typing.
 * - Guest session cookies are HMAC-SHA256 signed (`<rawId>.<hmac>`) so visitors
 *   cannot forge another session; only the SHA-256 hash of `<rawId>` is stored in Postgres.
 */

export const BRIDGE_GUEST_SESSION_COOKIE = 'bt_bridge_sess';

/**
 * Resolves secure cookie options for the anonymous Bridge guest session cookie.
 * Enables `secure: true` on ALL HTTPS deployments (including Vercel Preview/Staging
 * and Production) while remaining `false` on plain local `http://127.0.0.1` test servers.
 */
export function resolveGuestSessionCookieOptions(
  env: Record<string, string | undefined> = process.env
) {
  const isHttpsDeployment =
    env.VERCEL === '1' ||
    env.VERCEL_ENV === 'production' ||
    env.VERCEL_ENV === 'preview' ||
    env.BRIDGE_RUNTIME_ENV === 'staging' ||
    env.BRIDGE_RUNTIME_ENV === 'production';

  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isHttpsDeployment,
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  };
}

const CROCKFORD_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

function randomCrockfordChars(length: number): string {
  const out: string[] = [];
  while (out.length < length) {
    const buf = crypto.randomBytes(length * 2);
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      const byte = buf[i];
      // Rejection sampling to avoid modulo bias (30 * 8 = 240)
      if (byte < 240) {
        out.push(CROCKFORD_ALPHABET[byte % CROCKFORD_ALPHABET.length]);
      }
    }
  }
  return out.join('');
}

export function generateManualRedemptionCode(prefix: string): string {
  const cleanPrefix = prefix
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6) || 'BT';
  return `${cleanPrefix}-${randomCrockfordChars(4)}-${randomCrockfordChars(4)}`;
}

export function generateOpaqueRewardReference(): string {
  return `bt_r_${crypto.randomBytes(16).toString('base64url')}`;
}

export function hashBridgeToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export interface RedemptionIdempotencyPayload {
  issuedRewardId: string;
  subtotalCents: number;
  partySize: number;
  customerType: 'new' | 'returning' | 'unknown';
  posReference: string | null;
}

/**
 * Deterministic SHA-256 fingerprint of a redemption request's business parameters.
 * Used to distinguish genuine network retries (exact match -> idempotent replay)
 * from conflicting reuse of an idempotency key (mismatch -> 409 Conflict).
 */
export function computeRedemptionPayloadHash(payload: RedemptionIdempotencyPayload): string {
  const canonical = JSON.stringify({
    issuedRewardId: payload.issuedRewardId,
    subtotalCents: payload.subtotalCents,
    partySize: payload.partySize,
    customerType: payload.customerType,
    posReference: payload.posReference ?? null,
  });
  return hashBridgeToken(`bridge-redeem-v1:${canonical}`);
}

function resolveSessionSigningSecret(): string {
  const isProdRuntime =
    process.env.VERCEL_ENV === 'production' || process.env.BRIDGE_RUNTIME_ENV === 'production';

  const dedicated = process.env.BRIDGE_SESSION_SECRET?.trim();
  if (dedicated && dedicated.length >= 32) {
    return dedicated;
  }

  if (isProdRuntime) {
    throw new Error(
      'BRIDGE_SESSION_SECRET (minimum 32 characters) is strictly required in production environments.'
    );
  }

  const nonProdFallback =
    dedicated ||
    process.env.CLERK_SECRET_KEY?.trim() ||
    process.env.CLAIM_TOKEN_SECRET?.trim();
  if (nonProdFallback && nonProdFallback.length >= 16) {
    return nonProdFallback;
  }
  return 'bridge-phase3e-local-dev-ephemeral-signing-secret-do-not-use-in-prod';
}

export const DEFAULT_GUEST_SESSION_TTL_SECONDS = 60 * 60 * 24 * 365;

export function createSignedGuestSessionToken(options?: {
  now?: Date;
  ttlSeconds?: number;
}): {
  cookieValue: string;
  sessionTokenHash: string;
  expiresAtIso: string;
} {
  const now = options?.now ?? new Date();
  const ttlSeconds = Math.max(1, Math.floor(options?.ttlSeconds ?? DEFAULT_GUEST_SESSION_TTL_SECONDS));
  const expiresAtEpochSec = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const rawId = crypto.randomBytes(18).toString('base64url');
  const sig = crypto
    .createHmac('sha256', resolveSessionSigningSecret())
    .update(`bt-sess-v2:${rawId}:${expiresAtEpochSec}`)
    .digest('base64url');
  return {
    cookieValue: `${rawId}.${expiresAtEpochSec}.${sig}`,
    sessionTokenHash: hashBridgeToken(`bt-sess-hash:${rawId}`),
    expiresAtIso: new Date(expiresAtEpochSec * 1000).toISOString(),
  };
}

export type GuestSessionVerificationResult =
  | {
      valid: true;
      sessionTokenHash: string;
      format: 'v1' | 'v2';
      expiresAtIso: string | null;
    }
  | {
      valid: false;
      reason: 'missing' | 'invalid' | 'expired';
    };

export function verifySignedGuestSessionToken(
  cookieValue: string | null | undefined,
  options?: { now?: Date }
): GuestSessionVerificationResult {
  if (!cookieValue || typeof cookieValue !== 'string' || !cookieValue.trim()) {
    return { valid: false, reason: 'missing' };
  }
  const parts = cookieValue.split('.');

  // v2 format with cryptographic expiry: <rawId>.<expiresAtEpochSec>.<hmac>
  if (parts.length === 3) {
    const [rawId, expRaw, providedSig] = parts;
    if (!rawId || !expRaw || !providedSig || !/^\d+$/.test(expRaw)) {
      return { valid: false, reason: 'invalid' };
    }
    const expectedSig = crypto
      .createHmac('sha256', resolveSessionSigningSecret())
      .update(`bt-sess-v2:${rawId}:${expRaw}`)
      .digest('base64url');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: 'invalid' };
    }
    const expSec = Number.parseInt(expRaw, 10);
    const nowMs = (options?.now ?? new Date()).getTime();
    if (!Number.isFinite(expSec) || expSec * 1000 <= nowMs) {
      return { valid: false, reason: 'expired' };
    }
    return {
      valid: true,
      sessionTokenHash: hashBridgeToken(`bt-sess-hash:${rawId}`),
      format: 'v2',
      expiresAtIso: new Date(expSec * 1000).toISOString(),
    };
  }

  // Legacy v1 format (<rawId>.<hmac>) preserved for backwards compatibility with existing issued passes
  if (parts.length === 2) {
    const [rawId, providedSig] = parts;
    if (!rawId || !providedSig) {
      return { valid: false, reason: 'invalid' };
    }
    const expectedSig = crypto
      .createHmac('sha256', resolveSessionSigningSecret())
      .update(`bt-sess:${rawId}`)
      .digest('base64url');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: 'invalid' };
    }
    return {
      valid: true,
      sessionTokenHash: hashBridgeToken(`bt-sess-hash:${rawId}`),
      format: 'v1',
      expiresAtIso: null,
    };
  }

  return { valid: false, reason: 'invalid' };
}

/**
 * Server-side enforcement guard for `POST /api/bridge/play/[merchant]/[campaign]/claim` (Phase 3F.3.2).
 * Refuses reward issuance whenever a valid, established, non-expired signed guest cookie is absent
 * so POST /claim NEVER mints a new identity and issues an orphanable reward in the same request.
 */
export function validateEstablishedGuestSessionForClaim(
  cookieValue: string | null | undefined,
  now: Date = new Date()
):
  | { ok: true; sessionTokenHash: string }
  | {
      ok: false;
      status: 412;
      reason: 'guest_session_required' | 'guest_session_expired';
      error: string;
    } {
  const verified = verifySignedGuestSessionToken(cookieValue, { now });
  if (verified.valid) {
    return { ok: true, sessionTokenHash: verified.sessionTokenHash };
  }
  if (verified.reason === 'expired') {
    return {
      ok: false,
      status: 412,
      reason: 'guest_session_expired',
      error:
        'Your browser guest session expired before your pass could be issued. Please enable cookies and tap Retry to receive your pass.',
    };
  }
  return {
    ok: false,
    status: 412,
    reason: 'guest_session_required',
    error:
      'Cookies must be enabled in this browser so your reward pass can be saved and recovered later. Please enable cookies and tap Retry.',
  };
}
