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

test('DEF-001: GET /session pre-mints signed guest cookie & client coordinates simultaneous tabs', () => {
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
  assert.match(previewClient, /tryAcquireCrossTabClaimLock/);
  assert.match(previewClient, /BroadcastChannel/);
});

test('DEF-002: Operator redemption route supports merchant selection & /recent accepts ?merchantId= for admins only', () => {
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
  assert.match(recentRoute, /searchParams\.get\(['"]merchantId['"]\)/);
  assert.match(recentRoute, /Cross-merchant access is forbidden/);
  assert.match(redeemPage, /operatorMerchantOptions/);
  assert.match(redeemClient, /operator-redeem-merchant-select/);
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

test('DEF-007, DEF-008, DEF-009, DEF-010, DEF-011: Clipboard honesty, environment footer, HTTPS cookie flag, camera unmount cleanup, mobile Sign Out target', () => {
  // DEF-007: Clipboard catch block never claims Copied!
  const ticketSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/DigitalRewardTicket.tsx'), 'utf8');
  const copyFn = ticketSrc.match(/const handleCopyCode[\s\S]*?\};/);
  assert.ok(copyFn);
  assert.doesNotMatch(copyFn[0].split('catch')[1] || '', /setCopyStatus\(['"]copied['"]\)/);

  // DEF-008: No stale Phase 3C disclosure string; gated on isSyntheticPreview
  const previewSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/MerchantCampaignPreviewClient.tsx'), 'utf8');
  assert.doesNotMatch(previewSrc, /Phase 3C development mode/);
  assert.match(previewSrc, /\{config\.campaign\.isSyntheticPreview && \(/);

  // DEF-009: HTTPS cookie secure flag active on Vercel Preview/Staging & Production, false on plain local HTTP
  assert.equal(resolveGuestSessionCookieOptions({ VERCEL: '1', VERCEL_ENV: 'preview' }).secure, true);
  assert.equal(resolveGuestSessionCookieOptions({ BRIDGE_RUNTIME_ENV: 'staging' }).secure, true);
  assert.equal(resolveGuestSessionCookieOptions({ VERCEL_ENV: 'production' }).secure, true);
  assert.equal(resolveGuestSessionCookieOptions({ NODE_ENV: 'development' }).secure, false);

  // DEF-010: QrCameraScanner stops tracks if unmounted during getUserMedia
  const scannerSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/QrCameraScanner.tsx'), 'utf8');
  assert.match(scannerSrc, /if \(!mountedRef\.current\)/);

  // DEF-011: Cashier Sign Out button >= 40px touch target
  const redeemSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/bridge/MerchantRedeemClient.tsx'), 'utf8');
  assert.match(redeemSrc, /testId="bridge-sign-out-button"[\s\S]{0,160}min-h-\[40px\]/);
});
