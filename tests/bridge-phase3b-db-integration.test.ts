import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  BridgeIdempotencyConflictError,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
  reserveInventoryAndIssueReward,
} from '../src/lib/bridge/transactions';

// =============================================================================
// REAL DISPOSABLE LOCAL POSTGRESQL INTEGRATION TESTS (@electric-sql/pglite)
// Executes actual DDL migrations 0004 + 0005 + constraints + composite tenant FKs +
// atomic transactions + rollback migrations 100% locally (ZERO Neon connection).
// =============================================================================

const UP_0004_PATH = path.resolve(
  process.cwd(),
  'drizzle',
  '0004_bridge_production_foundation.sql'
);
const UP_0005_PATH = path.resolve(
  process.cwd(),
  'drizzle',
  '0005_bridge_phase3c_issuance_redemption.sql'
);
const DOWN_0005_PATH = path.resolve(
  process.cwd(),
  'drizzle',
  '0005_bridge_phase3c_issuance_redemption_rollback.sql'
);
const DOWN_0004_PATH = path.resolve(
  process.cwd(),
  'drizzle',
  '0004_bridge_production_foundation_rollback.sql'
);

function createPgliteAdapter(db: PGlite): BridgeTransactionAdapter {
  return {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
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
}

test('Phase 3B/3C Real Local PostgreSQL — Migrations 0004+0005, composite tenant isolation, inventory caps, immutable snapshots, server-derived redemption, reversals & rollback', async () => {
  const db = new PGlite();
  try {
    const up0004 = fs.readFileSync(UP_0004_PATH, 'utf8');
    const up0005 = fs.readFileSync(UP_0005_PATH, 'utf8');
    const down0005 = fs.readFileSync(DOWN_0005_PATH, 'utf8');
    const down0004 = fs.readFileSync(DOWN_0004_PATH, 'utf8');

    // 1. Apply real SQL migrations 0004 + 0005
    await db.exec(up0004);
    await db.exec(up0005);

    const tablesRes = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'bridge_%'
        ORDER BY table_name`
    );
    assert.equal(tablesRes.rows.length, 13);

    // 2. Seed two isolated synthetic merchants (Merchant A & Merchant B)
    const mA = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name) VALUES ('merchant-a', 'Merchant A LLC') RETURNING id`
      )
    ).rows[0].id;
    const mB = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name) VALUES ('merchant-b', 'Merchant B LLC') RETURNING id`
      )
    ).rows[0].id;

    const locA = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone)
         VALUES ($1, 'Location A1', 'America/Kentucky/Louisville') RETURNING id`,
        [mA]
      )
    ).rows[0].id;
    const locB = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone)
         VALUES ($1, 'Location B1', 'America/Kentucky/Louisville') RETURNING id`,
        [mB]
      )
    ).rows[0].id;

    const staffUserId = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name)
         VALUES ('clerk_staff_a', 'staff@merchanta.example', 'Staff A') RETURNING id`
      )
    ).rows[0].id;

    // 3. COMPOSITE TENANT ISOLATION FK CHECK: Merchant A campaign CANNOT reference Merchant B's location!
    await assert.rejects(
      () =>
        db.query(
          `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, starts_at, ends_at)
           VALUES ($1, $2, 'bad-cross-tenant', 'Cross Tenant', 'guaranteed-offer', 'active', NOW() - INTERVAL '1 day', NOW() + INTERVAL '14 days')`,
          [mA, locB]
        ),
      /bridge_campaigns_location_tenant_fk/
    );

    // 4. DATE VALIDATION CHECK: ends_at <= starts_at rejected by DB
    await assert.rejects(
      () =>
        db.query(
          `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, starts_at, ends_at)
           VALUES ($1, $2, 'bad-dates', 'Bad Dates', 'guaranteed-offer', 'draft', NOW() + INTERVAL '5 days', NOW() + INTERVAL '1 day')`,
          [mA, locA]
        ),
      /bridge_campaigns_dates_check/
    );

    // Create valid active campaign for Merchant A
    const campA = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'tuesday-pass', 'Tuesday Pass', 'guaranteed-offer', 'active', NOW() - INTERVAL '1 day', NOW() + INTERVAL '28 days', 5000)
         RETURNING id`,
        [mA, locA]
      )
    ).rows[0].id;

    // 5. REFINED OPTION A CHECK: Price discount with physical_cogs_cents > 0 rejected by PostgreSQL
    await assert.rejects(
      () =>
        db.query(
          `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, title, is_price_discount, discount_cents, physical_cogs_cents, max_inventory)
           VALUES ($1, $2, 'Invalid Discount', true, 500, 250, 10)`,
          [campA, mA]
        ),
      /bridge_reward_definitions_discount_cogs_check/
    );

    // Create valid physical reward with max_inventory = 1 to test strict inventory cap!
    const rewardDefA = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory, terms_json)
         VALUES ($1, $2, 'MA', 'Free Appetizer', 'Original terms v1', false, 1100, 0, 250, 1800, 1, '["Min $18"]'::jsonb)
         RETURNING id`,
        [campA, mA]
      )
    ).rows[0].id;

    const sess1 = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash)
         VALUES ($1, $2, 'hash-sess-1') RETURNING id`,
        [campA, mA]
      )
    ).rows[0].id;
    const sess2 = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash)
         VALUES ($1, $2, 'hash-sess-2') RETURNING id`,
        [campA, mA]
      )
    ).rows[0].id;

    const adapter = createPgliteAdapter(db);
    const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    // 6. ATOMIC INVENTORY RESERVATION: 1st claim succeeds, 2nd claim sees exhausted inventory (returns null)
    const firstIssued = await reserveInventoryAndIssueReward(adapter, {
      merchantId: mA,
      campaignId: campA,
      rewardDefinitionId: rewardDefA,
      sessionId: sess1,
      manualCode: 'MA-7K9M-4P2W',
      qrTokenHash: 'qr-hash-1',
      expiresAtIso: futureExpiry,
      businessTimezone: 'America/Kentucky/Louisville',
    });
    assert.ok(firstIssued);
    assert.equal(firstIssued.issuedCountAfter, 1);
    assert.equal(firstIssued.snapshotTitle, 'Free Appetizer');
    assert.equal(firstIssued.snapshotMinSpendCents, 1800);

    const secondIssued = await reserveInventoryAndIssueReward(adapter, {
      merchantId: mA,
      campaignId: campA,
      rewardDefinitionId: rewardDefA,
      sessionId: sess2,
      manualCode: 'MA-9X2P-8Q4R',
      qrTokenHash: 'qr-hash-2',
      expiresAtIso: futureExpiry,
      businessTimezone: 'America/Kentucky/Louisville',
    });
    assert.equal(secondIssued, null);

    // 7. IMMUTABLE ISSUED-REWARD SNAPSHOT PRESERVATION: Editing reward definition later MUST NOT alter issued reward snapshot!
    await db.query(
      `UPDATE bridge_reward_definitions SET title = 'Edited Later Title', min_spend_cents = 9900, physical_cogs_cents = 999 WHERE id = $1`,
      [rewardDefA]
    );
    const snapCheck = await db.query<{ snapshot_title: string; snapshot_min_spend_cents: number }>(
      `SELECT snapshot_title, snapshot_min_spend_cents FROM bridge_issued_rewards WHERE id = $1`,
      [firstIssued.issuedRewardId]
    );
    assert.equal(snapCheck.rows[0].snapshot_title, 'Free Appetizer');
    assert.equal(snapCheck.rows[0].snapshot_min_spend_cents, 1800);

    // 8. ATOMIC REDEMPTION + SERVER-DERIVED DISCOUNT/COGS + IDEMPOTENCY + CONFLICT REJECTION + DUPLICATE PREVENTION
    const firstRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: mA,
      locationId: locA,
      campaignId: campA,
      issuedRewardId: firstIssued.issuedRewardId,
      redeemedByUserId: staffUserId,
      idempotencyKey: 'idem-redeem-001',
      subtotalCents: 4500,
      partySize: 2,
      customerType: 'new',
      posReference: 'CHK-101',
    });
    assert.equal(firstRedeem.ok, true);
    if (!firstRedeem.ok) throw new Error('Expected redemption to succeed');
    assert.equal(firstRedeem.idempotentReplay, false);
    assert.equal(firstRedeem.discountCents, 0);
    assert.equal(firstRedeem.physicalCogsCents, 250); // Derived from original snapshot (NOT edited 999!)
    assert.equal(firstRedeem.netPaidCents, 4500);

    // Exact idempotent retry returns same redemption/transaction IDs without double-counting
    const replayRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: mA,
      locationId: locA,
      campaignId: campA,
      issuedRewardId: firstIssued.issuedRewardId,
      redeemedByUserId: staffUserId,
      idempotencyKey: 'idem-redeem-001',
      subtotalCents: 4500,
      partySize: 2,
      customerType: 'new',
      posReference: 'CHK-101',
    });
    assert.equal(replayRedeem.ok, true);
    if (replayRedeem.ok) {
      assert.equal(replayRedeem.idempotentReplay, true);
      assert.equal(replayRedeem.transactionId, firstRedeem.transactionId);
    }

    // Reusing SAME idempotencyKey with DIFFERENT subtotal throws BridgeIdempotencyConflictError (409)
    await assert.rejects(
      () =>
        recordAtomicRedemptionAndTransaction(adapter, {
          merchantId: mA,
          locationId: locA,
          campaignId: campA,
          issuedRewardId: firstIssued.issuedRewardId,
          redeemedByUserId: staffUserId,
          idempotencyKey: 'idem-redeem-001',
          subtotalCents: 6000,
          partySize: 2,
          customerType: 'new',
          posReference: 'CHK-101',
        }),
      BridgeIdempotencyConflictError
    );

    // Second redemption attempt with DIFFERENT idempotency key is blocked (single-use!)
    const dupRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: mA,
      locationId: locA,
      campaignId: campA,
      issuedRewardId: firstIssued.issuedRewardId,
      redeemedByUserId: staffUserId,
      idempotencyKey: 'idem-redeem-002',
      subtotalCents: 4500,
      partySize: 2,
      customerType: 'new',
    });
    assert.equal(dupRedeem.ok, false);

    // 9. TRANSACTION CONSISTENCY DB CHECK: net_paid_cents != subtotal - discount rejected by PostgreSQL
    await assert.rejects(
      () =>
        db.query(
          `UPDATE bridge_transactions SET net_paid_cents = 9999 WHERE id = $1`,
          [firstRedeem.transactionId]
        ),
      /bridge_transactions_money_consistency_check/
    );

    // 10. REFUND REVERSAL (COGS INCURRED) + APPEND-ONLY AUDIT TRAIL
    const refund = await recordTransactionReversal(adapter, {
      merchantId: mA,
      transactionId: firstRedeem.transactionId,
      reversalType: 'refund_cogs_incurred',
      reason: 'Guest unhappy after consuming appetizer',
      actorUserId: staffUserId,
      actorRole: 'merchant_owner',
      idempotencyKey: 'idem-rev-001',
    });
    assert.equal(refund.newStatus, 'refunded');
    assert.equal(refund.recoveredCogsCents, 0);
    assert.equal(refund.incurredCogsCents, 250);

    const auditCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM bridge_audit_events WHERE merchant_id = $1`,
      [mA]
    );
    assert.equal(Number(auditCount.rows[0].cnt), 3); // reward.issued + reward.redeemed + transaction.refunded

    // 11. ROLLBACK TRANSACTION ATOMICITY: Failure mid-transaction rolls back preceding writes
    await assert.rejects(() =>
      adapter.executeInTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO bridge_audit_events (merchant_id, actor_user_id, event_type, entity_type, entity_id)
           VALUES ($1, $2, 'should.rollback', 'test', 'tx-rollback-test')`,
          [mA, staffUserId]
        );
        throw new Error('Simulated mid-transaction failure');
      })
    );
    const rolledBackAudit = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM bridge_audit_events WHERE event_type = 'should.rollback'`
    );
    assert.equal(Number(rolledBackAudit.rows[0].cnt), 0);

    // 12. ROLLBACK MIGRATIONS 0005 + 0004 CLEAN TEARDOWN
    await db.exec(down0005);
    await db.exec(down0004);
    const remainingTables = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'bridge_%'`
    );
    assert.equal(remainingTables.rows.length, 0);
  } finally {
    await db.close();
  }
});
