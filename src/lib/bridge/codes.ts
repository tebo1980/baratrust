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

export function createSignedGuestSessionToken(): {
  cookieValue: string;
  sessionTokenHash: string;
} {
  const rawId = crypto.randomBytes(18).toString('base64url');
  const sig = crypto
    .createHmac('sha256', resolveSessionSigningSecret())
    .update(`bt-sess:${rawId}`)
    .digest('base64url');
  return {
    cookieValue: `${rawId}.${sig}`,
    sessionTokenHash: hashBridgeToken(`bt-sess-hash:${rawId}`),
  };
}

export function verifySignedGuestSessionToken(
  cookieValue: string | null | undefined
): { valid: true; sessionTokenHash: string } | { valid: false } {
  if (!cookieValue || typeof cookieValue !== 'string') {
    return { valid: false };
  }
  const parts = cookieValue.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false };
  }
  const [rawId, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', resolveSessionSigningSecret())
    .update(`bt-sess:${rawId}`)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false };
  }
  return {
    valid: true,
    sessionTokenHash: hashBridgeToken(`bt-sess-hash:${rawId}`),
  };
}
