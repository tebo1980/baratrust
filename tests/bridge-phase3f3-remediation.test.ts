import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  BridgeIdempotencyConflictError,
  getCustomerCampaignSessionState,
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
  reserveInventoryAndIssueReward,
} from '../src/lib/bridge/transactions';
import {
  loadMerchantDashboardAnalytics,
  loadOperatorConsoleOverview,
} from '../src/lib/bridge/analytics-ledger';
import {
  createSignedGuestSessionToken,
  hashBridgeToken,
  resolveGuestSessionCookieOptions,
} from '../src/lib/bridge/codes';
import { parseBridgeScannedInput } from '../src/lib/bridge/qr';
import {
  acquireCrossTabLock,
  decideClaimActionAfterLockFailure,
  releaseLocalStorageLock,
  renewLocalStorageLock,
  tryAcquireLocalStorageLock,
  type StorageLike,
  type WebLocksLike,
} from '../src/lib/bridge/guest-session-coordinator';
import {
  copyTextToClipboard,
  guardPendingCameraStream,
  resolveCampaignPreviewContext,
  resolveMerchantRecentScope,
} from '../src/lib/bridge/client-safety';
import { listRecentMerchantRedemptions } from '../src/lib/bridge/transactions';

/**
 * BaraTrust Bridge — Phase 3F.3 Complete Defect Remediation Regression Suite
 *
 * Covers every automatable defect from Phase 3F.2 (DEF-001 through DEF-011):
 * - DEF-001 (HIGH): Pre-mint guest cookie on GET /session + cross-tab claim coordination
 * - DEF-002 (HIGH): Operator redemption merchant scope & /api/bridge/merchant/recent ?merchantId=
 * - DEF-003 (HIGH): Reconcile voided/refunded counts across Funnel, Daily, Operator & Recent UI
 * - DEF-004 (HIGH): Atomic enforcement of campaign_issuance_cap alongside reward & exposure caps
 * - DEF-005 (MEDIUM): Conflicting reversal idempotencyKey reuse throws BridgeIdempotencyConflictError
 * - DEF-006 (HIGH): Paused & ended campaigns preserve customer pass visibility and align eligibility
 * - DEF-007 (LOW): DigitalRewardTicket never falsely claims "Copied!" on clipboard rejection
 * - DEF-008 (MEDIUM): No hardcoded Phase 3C local disclosure footer; environment-gated preview label
 * - DEF-009 (MEDIUM): Guest cookie sets secure=true on HTTPS Vercel preview/staging & production
 * - DEF-010 (MEDIUM): QrCameraScanner stops hardware stream if unmounted during getUserMedia()
 * - DEF-011 (LOW): Mobile Cashier header Sign Out touch target >= 40px
 */

const REPO_ROOT = process.cwd();
const MIG_0004 = fs.readFileSync(path.join(REPO_ROOT, 'drizzle/0004_bridge_production_foundation.sql'), 'utf8');
const MIG_0005 = fs.readFileSync(path.join(REPO_ROOT, 'drizzle/0005_bridge_phase3c_issuance_redemption.sql'), 'utf8');
const MIG_0006 = fs.readFileSync(path.join(REPO_ROOT, 'drizzle/0006_bridge_phase3d_operations_bi.sql'), 'utf8');

async function createSeededPglite() {
  const db = new PGlite();
  await db.exec(MIG_0004);
  await db.exec(MIG_0005);
  await db.exec(MIG_0006);
  const adapter: BridgeTransactionAdapter = {
    executeInTransaction: async <T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> => {
      return db.transaction(async (pgTx) => {
        const runner: BridgeSqlRunner = {
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await pgTx.query<R>(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        };
        return fn(runner);
      });
    },
  };
  return { db, adapter };
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createThrowingStorage(): StorageLike {
  const err = () => {
    throw new Error('SecurityError: storage unavailable');
  };
  return {
    getItem: err,
    setItem: err,
    removeItem: err,
  };
}

function createMockWebLocks(): WebLocksLike {
  const held = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();

  const releaseName = (name: string) => {
    held.delete(name);
    const q = waiters.get(name);
    if (q && q.length > 0) {
      const next = q.shift()!;
      next();
    }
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
            const abortErr = new Error('Lock wait aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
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
            const abortErr = new Error('Lock wait aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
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

test('DEF-001 (source + behavioral): GET /session cookie init, readonly guard, and fail-honest cross-tab lock coordination', async () => {
  // Retain source-level assertions
  const sessionRoute = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/api/bridge/play/[merchant]/[campaign]/session/route.ts'),
    'utf8'
  );
  const previewClient = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/bridge/MerchantCampaignPreviewClient.tsx'),
    'utf8'
  );
  assert.match(sessionRoute, /createSignedGuestSessionToken/);
  assert.match(sessionRoute, /resolveGuestSessionCookieOptions/);
  assert.match(sessionRoute, /isReadOnlyCheck/);
  assert.match(sessionRoute, /guestCookieEstablished/);
  assert.match(previewClient, /acquireCrossTabLock/);
  assert.match(previewClient, /decideClaimActionAfterLockFailure/);
  assert.match(previewClient, /BroadcastChannel/);

  // Behavioral 1: localStorage throwing NEVER returns ok=true
  const throwingStorage = createThrowingStorage();
  const brokenAttempt = tryAcquireLocalStorageLock(throwingStorage, 'k1', 'tab-a', 3000, 1000);
  assert.deepEqual(brokenAttempt, { ok: false, reason: 'storage_unavailable' });

  // Behavioral 2: localStorage write/contention, heartbeat renewal, and abandoned-lock expiry
  const mem = createMemoryStorage();
  assert.deepEqual(tryAcquireLocalStorageLock(mem, 'k2', 'tab-a', 3000, 1000), { ok: true });
  assert.deepEqual(tryAcquireLocalStorageLock(mem, 'k2', 'tab-b', 3000, 2000), {
    ok: false,
    reason: 'held_by_other',
  });
  // Active heartbeat extends lease past original 4000ms expiry
  assert.equal(renewLocalStorageLock(mem, 'k2', 'tab-a', 3000, 3500), true);
  assert.deepEqual(tryAcquireLocalStorageLock(mem, 'k2', 'tab-b', 3000, 5000), {
    ok: false,
    reason: 'held_by_other',
  });
  // Abandoned lock (no further heartbeat) expires cleanly at t=6600 -> tab-b safely takes over
  assert.deepEqual(tryAcquireLocalStorageLock(mem, 'k2', 'tab-b', 3000, 6600), { ok: true });
  releaseLocalStorageLock(mem, 'k2', 'tab-b');
  assert.equal(mem.getItem('k2'), null);

  // Behavioral 3: Web Locks coordinates simultaneous tabs even when localStorage throws!
  const mockLocks = createMockWebLocks();
  const h1 = await acquireCrossTabLock({
    lockKey: 'wl-1',
    ownerId: 'tab-1',
    locks: mockLocks,
    storage: throwingStorage,
    waitTimeoutMs: 500,
  });
  assert.equal(h1.acquired, true);
  assert.equal(h1.mechanism, 'web_locks');
  assert.equal(h1.waitedForPeer, false);

  // Contending tab times out cleanly when holder does not release (never silently proceeds!)
  const timedOut = await acquireCrossTabLock({
    lockKey: 'wl-1',
    ownerId: 'tab-2',
    locks: mockLocks,
    storage: throwingStorage,
    waitTimeoutMs: 40,
  });
  assert.deepEqual(timedOut, { acquired: false, reason: 'contended_timeout' });

  // Releasing h1 allows waiting tab-3 to acquire cleanly with waitedForPeer=true
  const waitP = acquireCrossTabLock({
    lockKey: 'wl-1',
    ownerId: 'tab-3',
    locks: mockLocks,
    storage: throwingStorage,
    waitTimeoutMs: 500,
  });
  setTimeout(() => h1.release(), 25);
  const h3 = await waitP;
  assert.equal(h3.acquired, true);
  assert.equal(h3.mechanism, 'web_locks');
  assert.equal(h3.waitedForPeer, true);
  h3.release();

  // Behavioral 4: localStorage fallback when Web Locks is absent -> contention timeout returns contended_timeout
  const mem2 = createMemoryStorage();
  const ls1 = await acquireCrossTabLock({
    lockKey: 'ls-1',
    ownerId: 'tab-1',
    locks: null,
    storage: mem2,
    waitTimeoutMs: 100,
    leaseTtlMs: 3000,
    heartbeatMs: 200,
    pollIntervalMs: 15,
  });
  assert.equal(ls1.acquired, true);
  assert.equal(ls1.mechanism, 'local_storage');
  const lsTimeout = await acquireCrossTabLock({
    lockKey: 'ls-1',
    ownerId: 'tab-2',
    locks: null,
    storage: mem2,
    waitTimeoutMs: 50,
    leaseTtlMs: 3000,
    pollIntervalMs: 15,
  });
  assert.deepEqual(lsTimeout, { acquired: false, reason: 'contended_timeout' });
  ls1.release();

  // Behavioral 5: Both Web Locks and localStorage unavailable -> explicitly returns storage_unavailable
  const bothBroken = await acquireCrossTabLock({
    lockKey: 'broken-1',
    ownerId: 'tab-1',
    locks: null,
    storage: throwingStorage,
    waitTimeoutMs: 50,
  });
  assert.deepEqual(bothBroken, { acquired: false, reason: 'storage_unavailable' });

  // Behavioral 6: Fail-honest claim decision matrix
  assert.equal(
    decideClaimActionAfterLockFailure({
      failureReason: 'contended_timeout',
      hasActiveRewardAfterSessionCheck: false,
      guestCookieEstablished: true,
    }),
    'block_contended'
  );
  assert.equal(
    decideClaimActionAfterLockFailure({
      failureReason: 'contended_timeout',
      hasActiveRewardAfterSessionCheck: true,
      guestCookieEstablished: true,
    }),
    'restore_existing'
  );
  assert.equal(
    decideClaimActionAfterLockFailure({
      failureReason: 'storage_unavailable',
      hasActiveRewardAfterSessionCheck: false,
      guestCookieEstablished: false,
    }),
    'block_cookies_required'
  );
  assert.equal(
    decideClaimActionAfterLockFailure({
      failureReason: 'storage_unavailable',
      hasActiveRewardAfterSessionCheck: false,
      guestCookieEstablished: true,
    }),
    'proceed_cookie_verified_fallback'
  );
});

test('DEF-002 (source + behavioral): Operator redemption scope, RBAC isolation, end-to-end DB redemption, and merchant switch clearing', async () => {
  // Retain source-level assertions
  const recentRoute = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/api/bridge/merchant/recent/route.ts'),
    'utf8'
  );
  const redeemPage = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/merchant/redeem/page.tsx'),
    'utf8'
  );
  const redeemClient = fs.readFileSync(
    path.join(REPO_ROOT, 'src/components/bridge/MerchantRedeemClient.tsx'),
    'utf8'
  );
  assert.match(recentRoute, /resolveMerchantRecentScope/);
  assert.match(redeemPage, /operatorMerchantOptions/);
  assert.match(redeemClient, /operator-redeem-merchant-select/);
  assert.match(redeemClient, /handleOperatorMerchantSwitch/);
  assert.match(redeemClient, /setRecentItems\(\[\]\)/);

  // Behavioral 1: resolveMerchantRecentScope RBAC matrix
  const merchantA = '11111111-1111-4111-8111-111111111111';
  const merchantB = '22222222-2222-4222-8222-222222222222';
  assert.deepEqual(
    resolveMerchantRecentScope({
      isBaratrustAdmin: true,
      activeMerchantId: null,
      requestedMerchantIdRaw: merchantB,
    }),
    { ok: true, targetMerchantId: merchantB }
  );
  assert.deepEqual(
    resolveMerchantRecentScope({
      isBaratrustAdmin: false,
      activeMerchantId: merchantA,
      requestedMerchantIdRaw: merchantB,
    }),
    { ok: false, status: 403, error: 'Cross-merchant access is forbidden.' }
  );
  assert.deepEqual(
    resolveMerchantRecentScope({
      isBaratrustAdmin: false,
      activeMerchantId: merchantA,
      requestedMerchantIdRaw: null,
    }),
    { ok: true, targetMerchantId: merchantA }
  );

  // Behavioral 2: Full PGlite operator redemption on Merchant B while Merchant A stays isolated at $0
  const { db, adapter } = await createSeededPglite();
  try {
    const mA = (await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
       VALUES ('def2-alpha', 'Alpha Golf', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
    )).rows[0];
    const mB = (await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
       VALUES ('def2-beta', 'Beta Goods', 'QA', '#7C2D12', '#D97706', '#FAF7F0', 'active') RETURNING id`
    )).rows[0];
    const lB = (await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, 'Main St', '2 St', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
      [mB.id]
    )).rows[0];
    const opUser = (await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('clerk_def2_operator', 'operator@example.test', 'BaraTrust Operator', true) RETURNING id`
    )).rows[0];
    const cB = (await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
       VALUES ($1, $2, 'beta-offer', 'Beta Offer', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000) RETURNING id`,
      [mB.id, lB.id]
    )).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, service_fee_cents, default_incrementality_bps, default_margin_bps)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'Beta', 'Sub', 'Claim', 'rolling_24h', 86400, false, 49900, 6000, 6500)`,
      [cB.id, mB.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
       VALUES ($1, $2, 'BT', '$8 Off $40+', true, 800, 800, 0, 4000, 20)`,
      [cB.id, mB.id]
    );

    const now = new Date('2026-06-15T18:00:00Z');
    const issued = await issueServerReward(adapter, {
      merchantSlug: 'def2-beta',
      campaignSlug: 'beta-offer',
      sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash,
      now,
    });
    assert.ok(issued.ok);

    // Operator looks up Merchant B reward under Merchant B scope -> valid_and_eligible
    const lookupB = await lookupRewardForMerchant(adapter, {
      merchantId: mB.id,
      locationId: null,
      parsedInput: parseBridgeScannedInput(issued.reward.manualCode),
      now,
    });
    assert.equal(lookupB.canRedeem, true);

    // Operator completes redemption on Merchant B ($50 subtotal - $8 discount = $42 net paid)
    const redeemB = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: mB.id,
      locationId: lB.id,
      campaignId: cB.id,
      issuedRewardId: issued.reward.issuedRewardId,
      redeemedByUserId: opUser.id,
      idempotencyKey: 'def2-op-redeem-1',
      subtotalCents: 5000,
      now,
    });
    assert.ok(redeemB.ok);
    assert.equal(redeemB.netPaidCents, 4200);
    assert.equal(redeemB.discountCents, 800);

    // Merchant B Recent + Dashboard show exact $42.00 net paid; Merchant A Recent has 0 rows
    const recentB = await listRecentMerchantRedemptions(adapter, { merchantId: mB.id, limit: 10 });
    const recentA = await listRecentMerchantRedemptions(adapter, { merchantId: mA.id, limit: 10 });
    assert.equal(recentB.length, 1);
    assert.equal(recentB[0].manualCode, issued.reward.manualCode);
    assert.equal(recentB[0].netPaidCents, 4200);
    assert.equal(recentA.length, 0);

    const dashB = await loadMerchantDashboardAnalytics(adapter, { merchantId: mB.id, campaignId: cB.id, now });
    assert.equal(dashB?.financials.recorded.completedTransactionCount, 1);
    assert.equal(dashB?.financials.recorded.preDiscountSubtotalCents, 5000);
    assert.equal(dashB?.financials.recorded.customerBillDiscountsCents, 800);
    assert.equal(dashB?.financials.recorded.actualNetPaidCents, 4200);
  } finally {
    await db.close();
  }
});

test('DEF-003: Voided and refunded transactions are excluded from active redeemed counts while preserving audit history', async () => {
  const { db, adapter } = await createSeededPglite();
  try {
    const m = (await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
       VALUES ('def3-shop', 'DEF3 Bistro', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
    )).rows[0];
    const l = (await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, 'Main', '1 St', 'New Albany', 'IN', '47150', 'America/Kentucky/Louisville', true) RETURNING id`,
      [m.id]
    )).rows[0];
    const u = (await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('clerk_def3_owner', 'def3@example.test', 'Owner', false) RETURNING id`
    )).rows[0];
    const c = (await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
       VALUES ($1, $2, 'def3-camp', 'DEF3 Offer', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000) RETURNING id`,
      [m.id, l.id]
    )).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, service_fee_cents, default_incrementality_bps, default_margin_bps)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'DEF3', 'Sub', 'Claim', 'rolling_24h', 86400, false, 49900, 6000, 6500)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
       VALUES ($1, $2, 'DF3', 'Free App ($3.50 COGS)', false, 900, 0, 350, 2500, 20)`,
      [c.id, m.id]
    );

    const now = new Date('2026-06-15T18:00:00Z');
    const iss1 = await issueServerReward(adapter, { merchantSlug: 'def3-shop', campaignSlug: 'def3-camp', sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash, now });
    const iss2 = await issueServerReward(adapter, { merchantSlug: 'def3-shop', campaignSlug: 'def3-camp', sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash, now });
    const iss3 = await issueServerReward(adapter, { merchantSlug: 'def3-shop', campaignSlug: 'def3-camp', sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash, now });
    assert.ok(iss1.ok && iss2.ok && iss3.ok);

    const r1 = await recordAtomicRedemptionAndTransaction(adapter, { merchantId: m.id, locationId: l.id, campaignId: c.id, issuedRewardId: iss1.reward.issuedRewardId, redeemedByUserId: u.id, idempotencyKey: 'def3-r1', subtotalCents: 4000, now });
    const r2 = await recordAtomicRedemptionAndTransaction(adapter, { merchantId: m.id, locationId: l.id, campaignId: c.id, issuedRewardId: iss2.reward.issuedRewardId, redeemedByUserId: u.id, idempotencyKey: 'def3-r2', subtotalCents: 4000, now });
    const r3 = await recordAtomicRedemptionAndTransaction(adapter, { merchantId: m.id, locationId: l.id, campaignId: c.id, issuedRewardId: iss3.reward.issuedRewardId, redeemedByUserId: u.id, idempotencyKey: 'def3-r3', subtotalCents: 4000, now });
    assert.ok(r1.ok && r2.ok && r3.ok);

    await recordTransactionReversal(adapter, { merchantId: m.id, transactionId: r2.transactionId, reversalType: 'void_recoverable', reason: 'Void test', actorUserId: u.id, actorRole: 'merchant_owner', idempotencyKey: 'def3-v2' });
    await recordTransactionReversal(adapter, { merchantId: m.id, transactionId: r3.transactionId, reversalType: 'refund_cogs_incurred', reason: 'Refund test', actorUserId: u.id, actorRole: 'merchant_owner', idempotencyKey: 'def3-f3' });

    const dash = await loadMerchantDashboardAnalytics(adapter, { merchantId: m.id, campaignId: c.id, now });
    const op = await loadOperatorConsoleOverview(adapter, now);
    const opCamp = op.campaigns.find((x) => x.id === c.id);

    assert.equal(dash?.financials.recorded.completedTransactionCount, 1);
    assert.equal(dash?.financials.recorded.voidedTransactionCount, 1);
    assert.equal(dash?.financials.recorded.refundedTransactionCount, 1);
    assert.equal(dash?.financials.recorded.recordedPhysicalFulfillmentCostCents, 700); // 350 completed + 350 refund incurred; void = 0
    assert.equal(dash?.funnel.rewardsRedeemed, 1);
    assert.equal(dash?.funnel.rewardsReversed, 2);
    assert.equal(dash?.inventory.rewards[0].redeemedCount, 1);
    assert.equal(dash?.inventory.rewards[0].reversedCount, 2);
    assert.equal(opCamp?.redeemedCount, 1);
    assert.equal(opCamp?.reversedCount, 2);
    assert.equal(dash?.dailyPerformance.reduce((s, d) => s + d.redemptionCount, 0), 1);

    const redeemClient = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/MerchantRedeemClient.tsx'), 'utf8');
    assert.match(redeemClient, /recent-tx-status-/);
  } finally {
    await db.close();
  }
});

test('DEF-004 (HIGH): campaign_issuance_cap is atomically enforced by issueServerReward, getCustomerCampaignSessionState, and reserveInventoryAndIssueReward', async () => {
  const { db, adapter } = await createSeededPglite();
  try {
    const m = (await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
       VALUES ('def4-shop', 'DEF4 Shop', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
    )).rows[0];
    const l = (await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, 'Main', '1 St', 'New Albany', 'IN', '47150', 'America/Kentucky/Louisville', true) RETURNING id`,
      [m.id]
    )).rows[0];
    const c = (await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents, campaign_issuance_cap)
       VALUES ($1, $2, 'def4-camp', 'DEF4 Cap 3', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000, 3) RETURNING id`,
      [m.id, l.id]
    )).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, service_fee_cents, default_incrementality_bps, default_margin_bps)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'DEF4', 'Sub', 'Claim', 'rolling_24h', 86400, false, 49900, 6000, 6500)`,
      [c.id, m.id]
    );
    const rd = (await db.query<{ id: string }>(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
       VALUES ($1, $2, 'DF4', '$5 Off $25+', true, 500, 500, 0, 2500, 20) RETURNING id`,
      [c.id, m.id]
    )).rows[0];

    const now = new Date('2026-06-15T18:00:00Z');
    let issued = 0;
    let exhausted = 0;
    for (let i = 0; i < 6; i++) {
      const res = await issueServerReward(adapter, {
        merchantSlug: 'def4-shop',
        campaignSlug: 'def4-camp',
        sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash,
        now,
      });
      if (res.ok && res.newlyIssued) issued++;
      else if (!res.ok && res.reason === 'inventory_exhausted') exhausted++;
    }
    assert.equal(issued, 3);
    assert.equal(exhausted, 3);

    const sessState = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'def4-shop',
      campaignSlug: 'def4-camp',
      sessionTokenHash: null,
      now,
    });
    assert.ok(sessState.found);
    assert.equal(sessState.inventoryExhausted, true);

    // Low-level helper must also refuse once campaign_issuance_cap is reached
    const sRow = (await db.query<{ id: string }>(
      `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash) VALUES ($1, $2, $3) RETURNING id`,
      [c.id, m.id, hashBridgeToken('def4-lowlevel')]
    )).rows[0];
    const lowLevel = await reserveInventoryAndIssueReward(adapter, {
      merchantId: m.id,
      campaignId: c.id,
      rewardDefinitionId: rd.id,
      sessionId: sRow.id,
      manualCode: 'DF4-9999-9999',
      qrTokenHash: hashBridgeToken('bt_r_def4_lowlevel'),
      expiresAtIso: '2026-06-30T23:59:59Z',
      businessTimezone: 'America/Kentucky/Louisville',
    });
    assert.equal(lowLevel, null);
  } finally {
    await db.close();
  }
});

test('DEF-005: Conflicting reversal idempotencyKey reuse throws BridgeIdempotencyConflictError without mutating unrelated transaction', async () => {
  const { db, adapter } = await createSeededPglite();
  try {
    const m = (await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
       VALUES ('def5-shop', 'DEF5 Shop', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
    )).rows[0];
    const l = (await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, 'Main', '1 St', 'New Albany', 'IN', '47150', 'America/Kentucky/Louisville', true) RETURNING id`,
      [m.id]
    )).rows[0];
    const u = (await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('clerk_def5_owner', 'def5@example.test', 'Owner', false) RETURNING id`
    )).rows[0];
    const c = (await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
       VALUES ($1, $2, 'def5-camp', 'DEF5 Offer', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000) RETURNING id`,
      [m.id, l.id]
    )).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, service_fee_cents, default_incrementality_bps, default_margin_bps)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'DEF5', 'Sub', 'Claim', 'rolling_24h', 86400, false, 49900, 6000, 6500)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
       VALUES ($1, $2, 'DF5', '$10 Off $50+', true, 1000, 1000, 0, 5000, 20)`,
      [c.id, m.id]
    );

    const now = new Date('2026-06-15T18:00:00Z');
    const i1 = await issueServerReward(adapter, { merchantSlug: 'def5-shop', campaignSlug: 'def5-camp', sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash, now });
    const i2 = await issueServerReward(adapter, { merchantSlug: 'def5-shop', campaignSlug: 'def5-camp', sessionTokenHash: createSignedGuestSessionToken().sessionTokenHash, now });
    assert.ok(i1.ok && i2.ok);
    const r1 = await recordAtomicRedemptionAndTransaction(adapter, { merchantId: m.id, locationId: l.id, campaignId: c.id, issuedRewardId: i1.reward.issuedRewardId, redeemedByUserId: u.id, idempotencyKey: 'def5-r1', subtotalCents: 6000, now });
    const r2 = await recordAtomicRedemptionAndTransaction(adapter, { merchantId: m.id, locationId: l.id, campaignId: c.id, issuedRewardId: i2.reward.issuedRewardId, redeemedByUserId: u.id, idempotencyKey: 'def5-r2', subtotalCents: 6000, now });
    assert.ok(r1.ok && r2.ok);

    const first = await recordTransactionReversal(adapter, { merchantId: m.id, transactionId: r1.transactionId, reversalType: 'void_recoverable', reason: 'First reversal', actorUserId: u.id, actorRole: 'merchant_owner', idempotencyKey: 'shared-rev-key' });
    assert.equal(first.idempotentReplay, false);

    // Same tx + same type => idempotent replay
    const validReplay = await recordTransactionReversal(adapter, { merchantId: m.id, transactionId: r1.transactionId, reversalType: 'void_recoverable', reason: 'Retry', actorUserId: u.id, actorRole: 'merchant_owner', idempotencyKey: 'shared-rev-key' });
    assert.equal(validReplay.idempotentReplay, true);

    // Different tx => MUST throw BridgeIdempotencyConflictError and leave r2 completed!
    await assert.rejects(
      () => recordTransactionReversal(adapter, { merchantId: m.id, transactionId: r2.transactionId, reversalType: 'void_recoverable', reason: 'Conflict', actorUserId: u.id, actorRole: 'merchant_owner', idempotencyKey: 'shared-rev-key' }),
      BridgeIdempotencyConflictError
    );

    // Same tx + DIFFERENT reversalType => MUST ALSO throw BridgeIdempotencyConflictError!
    await assert.rejects(
      () => recordTransactionReversal(adapter, { merchantId: m.id, transactionId: r1.transactionId, reversalType: 'refund_cogs_incurred', reason: 'Type mismatch', actorUserId: u.id, actorRole: 'merchant_owner', idempotencyKey: 'shared-rev-key' }),
      BridgeIdempotencyConflictError
    );

    const r2Row = (await db.query<{ status: string }>(`SELECT status FROM bridge_transactions WHERE id = $1`, [r2.transactionId])).rows[0];
    assert.equal(r2Row.status, 'completed');
  } finally {
    await db.close();
  }
});

test('DEF-006: Paused & ended campaigns preserve customer pass visibility and align ticket/register eligibility', async () => {
  const playPage = fs.readFileSync(path.join(REPO_ROOT, 'src/app/play/[merchant]/[campaign]/page.tsx'), 'utf8');
  assert.match(playPage, /c\.status IN \('active', 'paused', 'ended'\)/);

  const { db, adapter } = await createSeededPglite();
  try {
    const m = (await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, tagline, primary_color, accent_color, surface_color, status)
       VALUES ('def6-shop', 'DEF6 Shop', 'QA', '#143B2E', '#D97706', '#FAF7F0', 'active') RETURNING id`
    )).rows[0];
    const l = (await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, 'Main', '1 St', 'New Albany', 'IN', '47150', 'America/Kentucky/Louisville', true) RETURNING id`,
      [m.id]
    )).rows[0];
    const c = (await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents, existing_reward_policy_on_stop)
       VALUES ($1, $2, 'def6-camp', 'DEF6 Offer', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000, 'honor_issued_valid') RETURNING id`,
      [m.id, l.id]
    )).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, service_fee_cents, default_incrementality_bps, default_margin_bps)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'DEF6', 'Sub', 'Claim', 'rolling_24h', 86400, false, 49900, 6000, 6500)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
       VALUES ($1, $2, 'DF6', '$10 Off $50+', true, 1000, 1000, 0, 5000, 20)`,
      [c.id, m.id]
    );

    const now = new Date('2026-06-15T18:00:00Z');
    const guest = createSignedGuestSessionToken();
    const iss = await issueServerReward(adapter, { merchantSlug: 'def6-shop', campaignSlug: 'def6-camp', sessionTokenHash: guest.sessionTokenHash, now });
    assert.ok(iss.ok);

    // Pause campaign -> customer still sees pass with effectiveStatus='temporarily_unavailable'; register blocks
    await db.query(`UPDATE bridge_campaigns SET status = 'paused' WHERE id = $1`, [c.id]);
    const pausedState = await getCustomerCampaignSessionState(adapter, { merchantSlug: 'def6-shop', campaignSlug: 'def6-camp', sessionTokenHash: guest.sessionTokenHash, now });
    assert.ok(pausedState.found && pausedState.activeReward);
    assert.equal(pausedState.activeReward.effectiveStatus, 'temporarily_unavailable');

    // End campaign early with honor_issued_valid -> unexpired pass stays available & redeemable at register
    await db.query(`UPDATE bridge_campaigns SET status = 'ended' WHERE id = $1`, [c.id]);
    const endedHonoredState = await getCustomerCampaignSessionState(adapter, { merchantSlug: 'def6-shop', campaignSlug: 'def6-camp', sessionTokenHash: guest.sessionTokenHash, now });
    assert.ok(endedHonoredState.found && endedHonoredState.activeReward);
    assert.equal(endedHonoredState.activeReward.effectiveStatus, 'available');
    const endedLookup = await lookupRewardForMerchant(adapter, { merchantId: m.id, locationId: l.id, parsedInput: parseBridgeScannedInput(iss.reward.qrPayload), now });
    assert.equal(endedLookup.canRedeem, true);

    // End campaign with suspend_all_redemptions policy -> customer ticket aligns as 'expired' and register blocks
    await db.query(`UPDATE bridge_campaigns SET existing_reward_policy_on_stop = 'suspend_all_redemptions' WHERE id = $1`, [c.id]);
    const endedBlockedState = await getCustomerCampaignSessionState(adapter, { merchantSlug: 'def6-shop', campaignSlug: 'def6-camp', sessionTokenHash: guest.sessionTokenHash, now });
    assert.ok(endedBlockedState.found && endedBlockedState.activeReward);
    assert.equal(endedBlockedState.activeReward.effectiveStatus, 'expired');
    const blockedLookup = await lookupRewardForMerchant(adapter, { merchantId: m.id, locationId: l.id, parsedInput: parseBridgeScannedInput(iss.reward.qrPayload), now });
    assert.equal(blockedLookup.canRedeem, false);
  } finally {
    await db.close();
  }
});

test('DEF-007, DEF-008, DEF-009, DEF-010, DEF-011 (source + behavioral): Clipboard honesty, environment footer, HTTPS cookie flag, camera unmount cleanup, mobile Sign Out target', async () => {
  // DEF-007: Source-level + behavioral clipboard rejection & unavailable handling
  const ticketSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/DigitalRewardTicket.tsx'), 'utf8');
  assert.match(ticketSrc, /copyTextToClipboard/);
  assert.match(ticketSrc, /Copy Unavailable/);
  assert.equal(
    await copyTextToClipboard({ writeText: async () => {} }, 'FP-1234-5678'),
    'copied'
  );
  assert.equal(
    await copyTextToClipboard(
      {
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      },
      'FP-1234-5678'
    ),
    'failed'
  );
  assert.equal(await copyTextToClipboard(null, 'FP-1234-5678'), 'failed');

  // DEF-008: Source-level + behavioral environment disclosure gating (no stale Phase 3C text)
  const previewSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/MerchantCampaignPreviewClient.tsx'), 'utf8');
  assert.doesNotMatch(previewSrc, /Phase 3C development mode/);
  assert.match(previewSrc, /\{config\.campaign\.isSyntheticPreview && \(/);
  assert.deepEqual(
    resolveCampaignPreviewContext({ isStagingOrPreview: false, isLocalSandbox: false }),
    { isSyntheticPreview: false, previewEnvironment: 'production' }
  );
  assert.deepEqual(
    resolveCampaignPreviewContext({ isStagingOrPreview: true, isLocalSandbox: false }),
    { isSyntheticPreview: true, previewEnvironment: 'staging' }
  );
  assert.deepEqual(
    resolveCampaignPreviewContext({ isStagingOrPreview: false, isLocalSandbox: true }),
    { isSyntheticPreview: true, previewEnvironment: 'local' }
  );

  // DEF-009: HTTPS cookie secure flag active on Vercel Preview/Staging & Production, false on plain local HTTP
  const previewOpts = resolveGuestSessionCookieOptions({ VERCEL: '1', VERCEL_ENV: 'preview' });
  assert.equal(previewOpts.secure, true);
  assert.equal(previewOpts.httpOnly, true);
  assert.equal(previewOpts.sameSite, 'lax');
  assert.equal(resolveGuestSessionCookieOptions({ BRIDGE_RUNTIME_ENV: 'staging' }).secure, true);
  assert.equal(resolveGuestSessionCookieOptions({ VERCEL_ENV: 'production' }).secure, true);
  assert.equal(resolveGuestSessionCookieOptions({ NODE_ENV: 'development' }).secure, false);

  // DEF-010: Source-level + behavioral QrCameraScanner unmount-during-getUserMedia cleanup
  const scannerSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/QrCameraScanner.tsx'), 'utf8');
  assert.match(scannerSrc, /guardPendingCameraStream/);
  let stoppedCount = 0;
  const fakeStream = {
    getTracks: () => [
      { stop: () => { stoppedCount += 1; } },
      { stop: () => { stoppedCount += 1; } },
    ],
  };
  assert.deepEqual(guardPendingCameraStream(fakeStream, true), {
    attached: true,
    stoppedTracksCount: 0,
  });
  assert.equal(stoppedCount, 0);
  assert.deepEqual(guardPendingCameraStream(fakeStream, false), {
    attached: false,
    stoppedTracksCount: 2,
  });
  assert.equal(stoppedCount, 2);

  // DEF-011: Cashier Sign Out button >= 40px touch target & sandbox controls >= 36px (measured live in UI-TOUCH-02)
  const redeemSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/MerchantRedeemClient.tsx'), 'utf8');
  assert.match(redeemSrc, /testId="bridge-sign-out-button"[\s\S]{0,160}min-h-\[40px\]/);
});
