import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createSignedGuestSessionToken,
  hashBridgeToken,
  validateEstablishedGuestSessionForClaim,
  verifySignedGuestSessionToken,
} from '../src/lib/bridge/codes';
import {
  acquireCrossTabLock,
  buildCampaignClaimLockKey,
  evaluatePreClaimSessionVerification,
  ORIGIN_SESSION_INIT_LOCK_KEY,
  type WebLocksLike,
} from '../src/lib/bridge/guest-session-coordinator';

/**
 * BaraTrust Bridge — Phase 3F.3.2 Guest Session Integrity & Reward Persistence Regression Suite
 *
 * Covers EDGE-2A, EDGE-2B, EDGE-2C, server-side enforcement on POST /claim,
 * universal cookie-persistence verification across all coordination modes,
 * cryptographic session expiry with legacy v1 session preservation, and
 * origin-wide vs campaign-specific lock separation.
 */

const REPO_ROOT = process.cwd();

function createMockWebLocks(): WebLocksLike {
  const held = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();

  const releaseName = (name: string) => {
    held.delete(name);
    const q = waiters.get(name);
    if (q && q.length > 0) q.shift()!();
  };

  return {
    async request<T>(
      name: string,
      options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean; signal?: AbortSignal },
      callback: (lock: { name: string; mode: string } | null) => Promise<T> | T
    ): Promise<T> {
      if (options.ifAvailable && held.has(name)) {
        return callback(null);
      }
      if (held.has(name)) {
        await new Promise<void>((resolve, reject) => {
          if (options.signal?.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          const q = waiters.get(name) ?? [];
          const wake = () => {
            options.signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = () => {
            const idx = q.indexOf(wake);
            if (idx >= 0) q.splice(idx, 1);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          q.push(wake);
          waiters.set(name, q);
          options.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      held.add(name);
      try {
        return await callback({ name, mode: options.mode ?? 'exclusive' });
      } finally {
        releaseName(name);
      }
    },
  };
}

test('Phase 3F.3.2: Signed guest session v2 expiry, legacy v1 compatibility, and server-side POST /claim refusal', () => {
  const t0 = new Date('2026-06-15T12:00:00.000Z');
  const minted = createSignedGuestSessionToken({ now: t0, ttlSeconds: 3600 });

  // Valid before expiration
  const okCheck = validateEstablishedGuestSessionForClaim(
    minted.cookieValue,
    new Date('2026-06-15T12:30:00.000Z')
  );
  assert.equal(okCheck.ok, true);
  if (okCheck.ok) {
    assert.equal(okCheck.sessionTokenHash, minted.sessionTokenHash);
  }

  // Expired at exact expiry timestamp -> HTTP 412 guest_session_expired
  const expCheck = validateEstablishedGuestSessionForClaim(
    minted.cookieValue,
    new Date('2026-06-15T13:00:00.000Z')
  );
  assert.equal(expCheck.ok, false);
  if (!expCheck.ok) {
    assert.equal(expCheck.status, 412);
    assert.equal(expCheck.reason, 'guest_session_expired');
  }

  // Missing or tampered cookie -> HTTP 412 guest_session_required
  const missingCheck = validateEstablishedGuestSessionForClaim(undefined, t0);
  assert.equal(missingCheck.ok, false);
  if (!missingCheck.ok) {
    assert.equal(missingCheck.status, 412);
    assert.equal(missingCheck.reason, 'guest_session_required');
  }

  const tamperedCheck = validateEstablishedGuestSessionForClaim(`${minted.cookieValue}x`, t0);
  assert.equal(tamperedCheck.ok, false);
  if (!tamperedCheck.ok) {
    assert.equal(tamperedCheck.status, 412);
    assert.equal(tamperedCheck.reason, 'guest_session_required');
  }

  // Legacy v1 2-part signed cookie (<rawId>.<hmac>) remains valid to preserve existing issued passes
  const rawLegacyId = 'legacyStagingGuestId01';
  const fallbackSecret =
    process.env.BRIDGE_SESSION_SECRET?.trim() ||
    process.env.CLERK_SECRET_KEY?.trim() ||
    process.env.CLAIM_TOKEN_SECRET?.trim() ||
    'bridge-phase3e-local-dev-ephemeral-signing-secret-do-not-use-in-prod';
  const legacySig = crypto
    .createHmac('sha256', fallbackSecret)
    .update(`bt-sess:${rawLegacyId}`)
    .digest('base64url');
  const legacyVerified = verifySignedGuestSessionToken(`${rawLegacyId}.${legacySig}`, { now: t0 });
  assert.equal(legacyVerified.valid, true);
  if (legacyVerified.valid) {
    assert.equal(legacyVerified.format, 'v1');
    assert.equal(legacyVerified.sessionTokenHash, hashBridgeToken(`bt-sess-hash:${rawLegacyId}`));
  }

  // Source verification: POST /claim enforces validateEstablishedGuestSessionForClaim and never mints cookies
  const claimRoute = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/api/bridge/play/[merchant]/[campaign]/claim/route.ts'),
    'utf8'
  );
  assert.match(claimRoute, /validateEstablishedGuestSessionForClaim/);
  assert.doesNotMatch(claimRoute, /createSignedGuestSessionToken/);
  assert.doesNotMatch(claimRoute, /res\.cookies\.set/);
});

test('Phase 3F.3.2: Universal pre-claim cookie verification decision matrix across all modes', () => {
  // Interrupted verification request fails closed
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: false,
      hasActiveReward: false,
      guestCookieEstablished: false,
      alreadyAttemptedReinit: false,
    }),
    'block_verify_error'
  );

  // Existing reward restored cleanly
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: true,
      guestCookieEstablished: true,
      alreadyAttemptedReinit: false,
    }),
    'restore_existing'
  );

  // Established cookie verified on fresh read-only probe -> proceed
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: false,
      guestCookieEstablished: true,
      alreadyAttemptedReinit: false,
    }),
    'proceed_to_claim'
  );

  // Cookie absent on first probe -> try one origin-locked re-init + re-verify
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: false,
      guestCookieEstablished: false,
      alreadyAttemptedReinit: false,
    }),
    'reinit_and_reverify'
  );

  // Cookie still absent after re-init -> fail closed (cookies blocked)
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: false,
      guestCookieEstablished: false,
      alreadyAttemptedReinit: true,
    }),
    'block_cookies_required'
  );
});

test('Phase 3F.3.2: Origin-wide session init lock serializes cross-campaign init while keeping campaign claim locks independent', async () => {
  const claimKeyA = buildCampaignClaimLockKey('fairway-pines-golf', 'tuesday-bay-pass');
  const claimKeyB = buildCampaignClaimLockKey('riverbend-goods', 'midweek-shop-perk');
  assert.notEqual(claimKeyA, claimKeyB);
  assert.notEqual(ORIGIN_SESSION_INIT_LOCK_KEY, claimKeyA);
  assert.notEqual(ORIGIN_SESSION_INIT_LOCK_KEY, claimKeyB);

  const mockLocks = createMockWebLocks();

  // Cross-campaign session init serializes on ORIGIN_SESSION_INIT_LOCK_KEY
  const initOrder: string[] = [];
  const initA = await acquireCrossTabLock({
    lockKey: ORIGIN_SESSION_INIT_LOCK_KEY,
    ownerId: 'tab-fairway',
    locks: mockLocks,
    storage: null,
    waitTimeoutMs: 500,
  });
  assert.equal(initA.acquired, true);
  initOrder.push('fairway-acquired');

  const initBPromise = acquireCrossTabLock({
    lockKey: ORIGIN_SESSION_INIT_LOCK_KEY,
    ownerId: 'tab-riverbend',
    locks: mockLocks,
    storage: null,
    waitTimeoutMs: 500,
  }).then((handle) => {
    initOrder.push('riverbend-acquired');
    return handle;
  });

  setTimeout(() => {
    initOrder.push('fairway-releasing');
    if (initA.acquired) initA.release();
  }, 30);

  const initB = await initBPromise;
  assert.equal(initB.acquired, true);
  if (initB.acquired) {
    assert.equal(initB.waitedForPeer, true);
    initB.release();
  }
  assert.deepEqual(initOrder, ['fairway-acquired', 'fairway-releasing', 'riverbend-acquired']);

  // Campaign-specific claim locks do NOT block unrelated campaigns concurrently
  const claimA = await acquireCrossTabLock({
    lockKey: claimKeyA,
    ownerId: 'tab-fairway',
    locks: mockLocks,
    storage: null,
    waitTimeoutMs: 200,
  });
  const claimB = await acquireCrossTabLock({
    lockKey: claimKeyB,
    ownerId: 'tab-riverbend',
    locks: mockLocks,
    storage: null,
    waitTimeoutMs: 200,
  });
  assert.equal(claimA.acquired, true);
  assert.equal(claimB.acquired, true);
  if (claimA.acquired) assert.equal(claimA.waitedForPeer, false);
  if (claimB.acquired) assert.equal(claimB.waitedForPeer, false);
  if (claimA.acquired) claimA.release();
  if (claimB.acquired) claimB.release();

  // Source verification: client uses origin init lock, universal verification, and Retry button
  const clientSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/bridge/MerchantCampaignPreviewClient.tsx'),
    'utf8'
  );
  assert.match(clientSrc, /ORIGIN_SESSION_INIT_LOCK_KEY/);
  assert.match(clientSrc, /buildCampaignClaimLockKey/);
  assert.match(clientSrc, /evaluatePreClaimSessionVerification/);
  assert.match(clientSrc, /bridge-cookies-retry-btn/);
  assert.match(clientSrc, /bridge-session-verify-error/);
  assert.doesNotMatch(clientSrc, /guestCookieEstablishedRef/);
});
