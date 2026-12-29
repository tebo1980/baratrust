/**
 * BaraTrust Bridge — First-Time Anonymous Guest Session & Cross-Tab Coordinator (DEF-001 / Phase 3F.3.1)
 *
 * Coordinates first-time guest cookie initialization (`GET /session`) and reward claims (`POST /claim`)
 * across multiple tabs in the same browser without requiring customer accounts.
 *
 * Security & reliability guarantees:
 * 1. Primary mutex: W3C Web Locks API (`navigator.locks`) — atomic, crash-safe, automatically
 *    released on tab close/refresh, and operational even when `localStorage` throws or is full.
 * 2. Secondary mutex: `localStorage` write-and-verify lease lock with short TTL + active heartbeat
 *    renewal (so active slow-3G claims are never stolen, while crashed/abandoned tabs expire cleanly)
 *    plus `pagehide`/`beforeunload` release and `storage`/`BroadcastChannel` wakeups.
 * 3. Fail-honest outcomes:
 *    - Never returns `acquired: true` when browser storage throws an exception.
 *    - Never silently falls through to claiming when lock acquisition times out under contention.
 *    - Distinguishes `contended_timeout` (another tab holds lock — hard stop) from
 *      `storage_unavailable` (no cross-tab lock mechanism works — requires verified cookie round-trip
 *      and fails closed if cookies are also blocked).
 */

export const DEFAULT_LOCK_LEASE_TTL_MS = 3_000;
export const DEFAULT_LOCK_HEARTBEAT_MS = 900;
export const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 6_000;
export const DEFAULT_LOCK_POLL_INTERVAL_MS = 100;

/**
 * Origin-wide lock key for anonymous guest cookie initialization (`GET /session`).
 * Because `bt_bridge_sess` is origin-scoped (`path: '/'`), serializing first-time
 * cookie minting across ALL `/play/*` campaigns on the origin prevents cross-campaign
 * tabs from overwriting one another's guest session cookie (Phase 3F.3.2 / EDGE-2C).
 */
export const ORIGIN_SESSION_INIT_LOCK_KEY = 'bt_bridge_guest_session_init';
export const ORIGIN_SESSION_INIT_SYNC_CHANNEL = 'bt_bridge_guest_session_sync';

/**
 * Campaign-specific lock key for reward issuance (`POST /claim`), kept separate from
 * origin-wide session initialization so unrelated campaigns do not block each other's
 * claims once the browser's guest cookie is established.
 */
export function buildCampaignClaimLockKey(merchantSlug: string, campaignSlug: string): string {
  return `bt_bridge_claim_coord:${merchantSlug}:${campaignSlug}`;
}

export type CrossTabLockMechanism = 'web_locks' | 'local_storage';

export interface CrossTabLockHandle {
  acquired: true;
  mechanism: CrossTabLockMechanism;
  waitedForPeer: boolean;
  release: () => void;
}

export interface CrossTabLockFailure {
  acquired: false;
  reason: 'contended_timeout' | 'storage_unavailable';
}

export type CrossTabLockOutcome = CrossTabLockHandle | CrossTabLockFailure;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebLocksLike {
  request<T>(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: { name: string; mode: string } | null) => Promise<T> | T
  ): Promise<T>;
}

export interface AcquireCrossTabLockOptions {
  lockKey: string;
  ownerId: string;
  waitTimeoutMs?: number;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  locks?: WebLocksLike | null;
  storage?: StorageLike | null;
  syncChannelName?: string;
}

export type LocalStorageLockAttempt =
  | { ok: true }
  | { ok: false; reason: 'held_by_other' | 'storage_unavailable' };

interface StoredLockPayload {
  ownerId?: string;
  expiresAt?: number;
}

/**
 * Attempts a single non-blocking write-and-verify acquisition of a `localStorage` lease lock.
 *
 * CRITICAL (DEF-001): If browser storage throws (e.g., SecurityError, QuotaExceededError,
 * disabled storage), this NEVER returns `{ ok: true }`. It explicitly returns
 * `{ ok: false, reason: 'storage_unavailable' }`.
 */
export function tryAcquireLocalStorageLock(
  storage: StorageLike | null | undefined,
  lockKey: string,
  ownerId: string,
  leaseTtlMs = DEFAULT_LOCK_LEASE_TTL_MS,
  nowMs = Date.now()
): LocalStorageLockAttempt {
  if (!storage) {
    return { ok: false, reason: 'storage_unavailable' };
  }

  try {
    const raw = storage.getItem(lockKey);
    if (raw) {
      let parsed: StoredLockPayload | null = null;
      try {
        parsed = JSON.parse(raw) as StoredLockPayload;
      } catch {
        // Corrupt lock payload is treated as expired/abandoned and overwritten below.
        parsed = null;
      }
      if (
        parsed?.ownerId &&
        parsed.ownerId !== ownerId &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > nowMs
      ) {
        return { ok: false, reason: 'held_by_other' };
      }
    }

    const nextPayload = JSON.stringify({
      ownerId,
      expiresAt: nowMs + leaseTtlMs,
    });
    storage.setItem(lockKey, nextPayload);

    // Re-read immediately to detect simultaneous-tab overwrite races.
    const verifyRaw = storage.getItem(lockKey);
    if (!verifyRaw) {
      return { ok: false, reason: 'storage_unavailable' };
    }
    const verify = JSON.parse(verifyRaw) as StoredLockPayload;
    if (verify.ownerId === ownerId) {
      return { ok: true };
    }
    return { ok: false, reason: 'held_by_other' };
  } catch {
    return { ok: false, reason: 'storage_unavailable' };
  }
}

export function renewLocalStorageLock(
  storage: StorageLike | null | undefined,
  lockKey: string,
  ownerId: string,
  leaseTtlMs = DEFAULT_LOCK_LEASE_TTL_MS,
  nowMs = Date.now()
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(lockKey);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as StoredLockPayload;
    if (parsed.ownerId !== ownerId) return false;
    storage.setItem(
      lockKey,
      JSON.stringify({
        ownerId,
        expiresAt: nowMs + leaseTtlMs,
      })
    );
    return true;
  } catch {
    return false;
  }
}

export function releaseLocalStorageLock(
  storage: StorageLike | null | undefined,
  lockKey: string,
  ownerId: string
): void {
  if (!storage) return;
  try {
    const raw = storage.getItem(lockKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as StoredLockPayload;
    if (parsed.ownerId === ownerId) {
      storage.removeItem(lockKey);
    }
  } catch {
    // Ignore storage errors during best-effort release
  }
}

function getDefaultWebLocks(): WebLocksLike | null {
  if (typeof navigator === 'undefined') return null;
  try {
    const locks = (navigator as Navigator & { locks?: WebLocksLike }).locks;
    return locks && typeof locks.request === 'function' ? locks : null;
  } catch {
    return null;
  }
}

function getDefaultLocalStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

async function tryAcquireViaWebLocks(
  locks: WebLocksLike,
  lockKey: string,
  waitTimeoutMs: number
): Promise<CrossTabLockOutcome | null> {
  // First probe non-blockingly so we accurately know whether we waited for a sibling tab.
  let waitedForPeer = false;
  let releaseLockFn: (() => void) | null = null;
  let released = false;

  const buildRelease = () => {
    if (released) return;
    released = true;
    if (releaseLockFn) {
      const fn = releaseLockFn;
      releaseLockFn = null;
      fn();
    }
  };

  try {
    let immediatelyAcquired = false;
    let holdPromiseStarted: (() => void) | null = null;
    const acquiredReady = new Promise<void>((resolve) => {
      holdPromiseStarted = resolve;
    });

    const probePromise = locks.request(
      lockKey,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (!lock) {
          if (holdPromiseStarted) holdPromiseStarted();
          return;
        }
        immediatelyAcquired = true;
        await new Promise<void>((resolveHold) => {
          releaseLockFn = resolveHold;
          if (holdPromiseStarted) holdPromiseStarted();
        });
      }
    );

    // Avoid unhandled rejection if probePromise rejects asynchronously
    probePromise.catch(() => {});
    await Promise.race([acquiredReady, probePromise]);

    if (immediatelyAcquired) {
      return {
        acquired: true,
        mechanism: 'web_locks',
        waitedForPeer: false,
        release: buildRelease,
      };
    }

    // Lock was held by another tab — now wait up to `waitTimeoutMs` using AbortController.
    waitedForPeer = true;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    let acquiredAfterWait = false;
    let waitReadyResolve: (() => void) | null = null;
    const waitReady = new Promise<void>((resolve) => {
      waitReadyResolve = resolve;
    });

    if (controller) {
      timerId = setTimeout(() => {
        controller.abort();
      }, waitTimeoutMs);
    }

    const waitPromise = locks.request(
      lockKey,
      controller ? { mode: 'exclusive', signal: controller.signal } : { mode: 'exclusive' },
      async (lock) => {
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (!lock) {
          if (waitReadyResolve) waitReadyResolve();
          return;
        }
        acquiredAfterWait = true;
        await new Promise<void>((resolveHold) => {
          releaseLockFn = resolveHold;
          if (waitReadyResolve) waitReadyResolve();
        });
      }
    );

    try {
      await Promise.race([waitReady, waitPromise]);
    } catch (err) {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
      const name = err instanceof Error ? err.name : '';
      if (name === 'AbortError') {
        return { acquired: false, reason: 'contended_timeout' };
      }
      // SecurityError / NotSupportedError -> let caller fall back to localStorage
      return null;
    }

    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }

    if (acquiredAfterWait) {
      waitPromise.catch(() => {});
      return {
        acquired: true,
        mechanism: 'web_locks',
        waitedForPeer,
        release: buildRelease,
      };
    }

    return { acquired: false, reason: 'contended_timeout' };
  } catch {
    // Web Locks threw (e.g., SecurityError in opaque origin / sandboxed context) -> fall back
    return null;
  }
}

/**
 * Acquires an exclusive cross-tab coordination lock for first-time guest session setup or claiming.
 *
 * - Prefers `navigator.locks` (works even when `localStorage` is disabled/full).
 * - Falls back to `localStorage` lease lock with heartbeat renewal and unload cleanup.
 * - NEVER fakes success on storage exceptions or lock contention timeouts.
 */
export async function acquireCrossTabLock(
  options: AcquireCrossTabLockOptions
): Promise<CrossTabLockOutcome> {
  const {
    lockKey,
    ownerId,
    waitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
    leaseTtlMs = DEFAULT_LOCK_LEASE_TTL_MS,
    heartbeatMs = DEFAULT_LOCK_HEARTBEAT_MS,
    pollIntervalMs = DEFAULT_LOCK_POLL_INTERVAL_MS,
    now = () => Date.now(),
    syncChannelName,
  } = options;

  const locks = options.locks !== undefined ? options.locks : getDefaultWebLocks();
  if (locks) {
    const webLockResult = await tryAcquireViaWebLocks(locks, lockKey, waitTimeoutMs);
    if (webLockResult !== null) {
      return webLockResult;
    }
  }

  const storage = options.storage !== undefined ? options.storage : getDefaultLocalStorage();

  const wrapAcquiredLocalStorageLock = (waitedForPeer: boolean): CrossTabLockHandle => {
    let released = false;
    const heartbeatId = setInterval(() => {
      if (!released) {
        renewLocalStorageLock(storage, lockKey, ownerId, leaseTtlMs, now());
      }
    }, heartbeatMs);

    const onUnload = () => {
      if (!released) {
        released = true;
        clearInterval(heartbeatId);
        releaseLocalStorageLock(storage, lockKey, ownerId);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onUnload);
      window.addEventListener('beforeunload', onUnload);
    }

    const release = () => {
      if (released) return;
      released = true;
      clearInterval(heartbeatId);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onUnload);
        window.removeEventListener('beforeunload', onUnload);
      }
      releaseLocalStorageLock(storage, lockKey, ownerId);
    };

    return {
      acquired: true,
      mechanism: 'local_storage',
      waitedForPeer,
      release,
    };
  };

  const firstAttempt = tryAcquireLocalStorageLock(storage, lockKey, ownerId, leaseTtlMs, now());
  if (firstAttempt.ok) {
    return wrapAcquiredLocalStorageLock(false);
  }
  if (firstAttempt.reason === 'storage_unavailable') {
    return { acquired: false, reason: 'storage_unavailable' };
  }

  // Contended in localStorage — wait up to waitTimeoutMs, waking early on storage/BroadcastChannel events.
  const deadline = now() + waitTimeoutMs;
  while (now() < deadline) {
    const remainingMs = Math.max(1, deadline - now());
    const sleepMs = Math.min(pollIntervalMs, remainingMs);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        if (typeof window !== 'undefined') {
          window.removeEventListener('storage', onStorage);
        }
        if (ch) {
          try {
            ch.close();
          } catch {
            // ignore
          }
        }
        resolve();
      };

      const t = setTimeout(finish, sleepMs);
      const onStorage = (ev: StorageEvent) => {
        if (ev.key === lockKey || (syncChannelName && ev.key === syncChannelName)) {
          finish();
        }
      };
      if (typeof window !== 'undefined') {
        window.addEventListener('storage', onStorage);
      }
      let ch: BroadcastChannel | null = null;
      if (syncChannelName && typeof BroadcastChannel !== 'undefined') {
        try {
          ch = new BroadcastChannel(syncChannelName);
          ch.onmessage = () => finish();
        } catch {
          ch = null;
        }
      }
    });

    const retry = tryAcquireLocalStorageLock(storage, lockKey, ownerId, leaseTtlMs, now());
    if (retry.ok) {
      return wrapAcquiredLocalStorageLock(true);
    }
    if (retry.reason === 'storage_unavailable') {
      return { acquired: false, reason: 'storage_unavailable' };
    }
  }

  return { acquired: false, reason: 'contended_timeout' };
}

/**
 * Universal pre-claim verification decision helper (Phase 3F.3.2 / EDGE-2A & EDGE-2B,
 * refined in Phase 3F.9.2 for legitimate post-cooldown repeat claims).
 *
 * Applies identically across ALL coordination modes (Web Locks, localStorage fallback,
 * storage unavailable, and previously established sessions) without trusting a cached boolean.
 *
 * CRITICAL (Phase 3F.9.2):
 * - When `hasActiveReward` is true AND `canClaimAnother` is NOT true (e.g., an unredeemed
 *   available reward exists, cooldown is active, campaign is unavailable, or one-per-campaign
 *   limit was reached), returns `'restore_existing'` so duplicate claims never occur.
 * - When `canClaimAnother` is explicitly `true` (server-authoritative `claimAvailability.canClaim`
 *   confirms prior reward is terminal/non-blocking, cooldown expired, campaign is active, and
 *   inventory is available), a terminal prior reward MUST NOT trap the customer in a
 *   `'restore_existing'` reload loop — cookie verification proceeds normally to `'proceed_to_claim'`.
 */
export function evaluatePreClaimSessionVerification(input: {
  probeSucceeded: boolean;
  hasActiveReward: boolean;
  canClaimAnother?: boolean;
  guestCookieEstablished: boolean;
  alreadyAttemptedReinit: boolean;
}):
  | 'block_verify_error'
  | 'restore_existing'
  | 'proceed_to_claim'
  | 'reinit_and_reverify'
  | 'block_cookies_required' {
  if (!input.probeSucceeded) {
    return 'block_verify_error';
  }
  if (input.hasActiveReward && !input.canClaimAnother) {
    return 'restore_existing';
  }
  if (input.guestCookieEstablished) {
    return 'proceed_to_claim';
  }
  if (!input.alreadyAttemptedReinit) {
    return 'reinit_and_reverify';
  }
  return 'block_cookies_required';
}

/**
 * Pure decision helper when cross-tab lock acquisition fails during Claim:
 * - On `contended_timeout`: NEVER proceed to POST /claim (another tab owns the lock).
 * - On `storage_unavailable`: Proceed ONLY if cookie persistence was verified on a fresh
 *   read-only round-trip (`guestCookieEstablished === true`), otherwise fail closed so
 *   passes are never orphaned.
 */
export function decideClaimActionAfterLockFailure(input: {
  failureReason: CrossTabLockFailure['reason'];
  probeSucceeded?: boolean;
  hasActiveRewardAfterSessionCheck: boolean;
  canClaimAnother?: boolean;
  guestCookieEstablished: boolean;
}):
  | 'restore_existing'
  | 'block_contended'
  | 'block_verify_error'
  | 'block_cookies_required'
  | 'proceed_cookie_verified_fallback' {
  if (input.probeSucceeded === false) {
    return 'block_verify_error';
  }
  if (input.hasActiveRewardAfterSessionCheck && !input.canClaimAnother) {
    return 'restore_existing';
  }
  if (input.failureReason === 'contended_timeout') {
    return 'block_contended';
  }
  if (!input.guestCookieEstablished) {
    return 'block_cookies_required';
  }
  return 'proceed_cookie_verified_fallback';
}
