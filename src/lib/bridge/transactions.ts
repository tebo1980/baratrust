import {
  withBridgeTransaction,
  type BridgeSqlRunner,
  type BridgeTransactionAdapter,
} from '@/db/bridge-pool';

export interface ReserveAndIssueRewardInput {
  merchantId: string;
  campaignId: string;
  rewardDefinitionId: string;
  sessionId: string;
  manualCode: string;
  qrTokenHash: string;
  expiresAtIso: string;
  businessTimezone: string;
}

export interface ReservedIssuedRewardRow {
  issuedRewardId: string;
  manualCode: string;
  issuedCountAfter: number;
  maxInventory: number;
  snapshotTitle: string;
  snapshotMinSpendCents: number;
}

export interface AtomicRedemptionInput {
  merchantId: string;
  locationId: string;
  campaignId: string;
  issuedRewardId: string;
  redeemedByUserId: string;
  idempotencyKey: string;
  subtotalCents: number;
  discountCents: number;
  physicalCogsCents: number;
  partySize: number;
  customerType: 'new' | 'returning' | 'unknown';
  posReference?: string | null;
}

export interface AtomicRedemptionResult {
  ok: true;
  idempotentReplay: boolean;
  redemptionId: string;
  transactionId: string;
  netPaidCents: number;
}

export interface AtomicReversalInput {
  merchantId: string;
  transactionId: string;
  reversalType: 'void_recoverable' | 'refund_cogs_incurred';
  reason: string;
  actorUserId: string;
  idempotencyKey: string;
}

/**
 * Appends an immutable security/operational audit record inside an active transaction.
 */
export async function appendBridgeAuditEventTx(
  tx: BridgeSqlRunner,
  event: {
    merchantId: string | null;
    actorUserId: string | null;
    eventType: string;
    entityType: string;
    entityId: string;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO bridge_audit_events (merchant_id, actor_user_id, event_type, entity_type, entity_id, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      event.merchantId,
      event.actorUserId,
      event.eventType,
      event.entityType,
      event.entityId,
      JSON.stringify(event.metadata ?? {}),
    ]
  );
}

/**
 * Atomically reserves 1 unit of reward inventory and inserts an issued reward row
 * capturing an IMMUTABLE SNAPSHOT of the reward's current terms & unit economics.
 *
 * Returns `null` if inventory is exhausted (`issued_count >= max_inventory`) or inactive.
 */
export async function reserveInventoryAndIssueReward(
  adapter: BridgeTransactionAdapter,
  input: ReserveAndIssueRewardInput
): Promise<ReservedIssuedRewardRow | null> {
  return withBridgeTransaction(adapter, async (tx) => {
    const reserved = await tx.query<{
      id: string;
      title: string;
      subtitle: string;
      is_price_discount: boolean;
      retail_value_cents: number;
      discount_cents: number;
      physical_cogs_cents: number;
      min_spend_cents: number;
      terms_json: string[];
      issued_count: number;
      max_inventory: number;
    }>(
      `UPDATE bridge_reward_definitions
          SET issued_count = issued_count + 1,
              updated_at = NOW()
        WHERE id = $1
          AND campaign_id = $2
          AND merchant_id = $3
          AND is_active = true
          AND issued_count < max_inventory
      RETURNING id, title, subtitle, is_price_discount, retail_value_cents,
                discount_cents, physical_cogs_cents, min_spend_cents,
                terms_json, issued_count, max_inventory`,
      [input.rewardDefinitionId, input.campaignId, input.merchantId]
    );

    const def = reserved.rows[0];
    if (!def) {
      return null;
    }

    const issued = await tx.query<{ id: string }>(
      `INSERT INTO bridge_issued_rewards (
         campaign_id, merchant_id, reward_definition_id, session_id,
         manual_code, qr_token_hash, status,
         snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
         snapshot_retail_value_cents, snapshot_discount_cents,
         snapshot_physical_cogs_cents, snapshot_min_spend_cents,
         snapshot_business_timezone, snapshot_terms_json,
         expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'issued',
               $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16::timestamptz)
       RETURNING id`,
      [
        input.campaignId,
        input.merchantId,
        input.rewardDefinitionId,
        input.sessionId,
        input.manualCode,
        input.qrTokenHash,
        def.title,
        def.subtitle,
        def.is_price_discount,
        def.retail_value_cents,
        def.discount_cents,
        def.physical_cogs_cents,
        def.min_spend_cents,
        input.businessTimezone,
        JSON.stringify(def.terms_json ?? []),
        input.expiresAtIso,
      ]
    );

    const issuedRewardId = issued.rows[0].id;
    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId: null,
      eventType: 'reward.issued',
      entityType: 'bridge_issued_rewards',
      entityId: issuedRewardId,
      metadata: {
        campaignId: input.campaignId,
        rewardDefinitionId: input.rewardDefinitionId,
        issuedCountAfter: def.issued_count,
      },
    });

    return {
      issuedRewardId,
      manualCode: input.manualCode,
      issuedCountAfter: def.issued_count,
      maxInventory: def.max_inventory,
      snapshotTitle: def.title,
      snapshotMinSpendCents: def.min_spend_cents,
    };
  });
}

/**
 * Atomically locks a single-use issued reward (`status = 'issued' -> 'redeemed'`),
 * records the redemption + Refined Option A integer-cent transaction, and writes
 * an audit event. Safe under concurrent requests and idempotent on network retries.
 */
export async function recordAtomicRedemptionAndTransaction(
  adapter: BridgeTransactionAdapter,
  input: AtomicRedemptionInput
): Promise<AtomicRedemptionResult | { ok: false; reason: 'already_redeemed_or_ineligible' }> {
  if (
    !Number.isInteger(input.subtotalCents) ||
    !Number.isInteger(input.discountCents) ||
    !Number.isInteger(input.physicalCogsCents) ||
    input.subtotalCents < 0 ||
    input.discountCents < 0 ||
    input.discountCents > input.subtotalCents ||
    input.physicalCogsCents < 0
  ) {
    throw new Error('Invalid integer-cent financial values for Bridge transaction.');
  }

  const netPaidCents = input.subtotalCents - input.discountCents;

  return withBridgeTransaction(adapter, async (tx) => {
    // 1. Check idempotent retry first
    const existing = await tx.query<{
      redemption_id: string;
      transaction_id: string;
      net_paid_cents: number;
    }>(
      `SELECT r.id AS redemption_id, t.id AS transaction_id, t.net_paid_cents
         FROM bridge_redemptions r
         JOIN bridge_transactions t ON t.redemption_id = r.id AND t.merchant_id = r.merchant_id
        WHERE r.merchant_id = $1 AND r.idempotency_key = $2`,
      [input.merchantId, input.idempotencyKey]
    );

    if (existing.rows[0]) {
      return {
        ok: true,
        idempotentReplay: true,
        redemptionId: existing.rows[0].redemption_id,
        transactionId: existing.rows[0].transaction_id,
        netPaidCents: existing.rows[0].net_paid_cents,
      };
    }

    // 2. Atomically lock issued reward (single winner only!)
    const locked = await tx.query<{
      id: string;
      snapshot_is_price_discount: boolean;
      snapshot_min_spend_cents: number;
    }>(
      `UPDATE bridge_issued_rewards
          SET status = 'redeemed',
              redeemed_at = NOW()
        WHERE id = $1
          AND merchant_id = $2
          AND campaign_id = $3
          AND status = 'issued'
          AND expires_at > NOW()
      RETURNING id, snapshot_is_price_discount, snapshot_min_spend_cents`,
      [input.issuedRewardId, input.merchantId, input.campaignId]
    );

    const rewardRow = locked.rows[0];
    if (!rewardRow) {
      return { ok: false, reason: 'already_redeemed_or_ineligible' };
    }

    if (input.subtotalCents < rewardRow.snapshot_min_spend_cents) {
      throw new Error('Qualifying pre-discount subtotal is below reward minimum spend.');
    }

    // Refined Option A: pure bill discounts always have 0 physical COGS
    const enforcedPhysicalCogsCents = rewardRow.snapshot_is_price_discount
      ? 0
      : input.physicalCogsCents;

    const redemptionInsert = await tx.query<{ id: string }>(
      `INSERT INTO bridge_redemptions (issued_reward_id, merchant_id, location_id, redeemed_by_user_id, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        input.issuedRewardId,
        input.merchantId,
        input.locationId,
        input.redeemedByUserId,
        input.idempotencyKey,
      ]
    );

    const redemptionId = redemptionInsert.rows[0].id;

    const txInsert = await tx.query<{ id: string }>(
      `INSERT INTO bridge_transactions (
         redemption_id, campaign_id, merchant_id, location_id,
         subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
         party_size, customer_type, pos_reference, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'completed')
       RETURNING id`,
      [
        redemptionId,
        input.campaignId,
        input.merchantId,
        input.locationId,
        input.subtotalCents,
        input.discountCents,
        netPaidCents,
        enforcedPhysicalCogsCents,
        input.partySize,
        input.customerType,
        input.posReference ?? null,
      ]
    );

    const transactionId = txInsert.rows[0].id;

    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId: input.redeemedByUserId,
      eventType: 'reward.redeemed',
      entityType: 'bridge_transactions',
      entityId: transactionId,
      metadata: {
        redemptionId,
        subtotalCents: input.subtotalCents,
        discountCents: input.discountCents,
        netPaidCents,
        physicalCogsCents: enforcedPhysicalCogsCents,
      },
    });

    return {
      ok: true,
      idempotentReplay: false,
      redemptionId,
      transactionId,
      netPaidCents,
    };
  });
}

/**
 * Atomically records a transaction reversal distinguishing pre-fulfillment voids
 * (recoverable physical COGS) from post-consumption refunds (incurred physical COGS).
 */
export async function recordTransactionReversal(
  adapter: BridgeTransactionAdapter,
  input: AtomicReversalInput
): Promise<{ reversalId: string; newStatus: 'voided' | 'refunded'; recoveredCogsCents: number; incurredCogsCents: number }> {
  return withBridgeTransaction(adapter, async (tx) => {
    const txRows = await tx.query<{
      id: string;
      status: string;
      physical_cogs_cents: number;
    }>(
      `SELECT id, status, physical_cogs_cents
         FROM bridge_transactions
        WHERE id = $1 AND merchant_id = $2
        FOR UPDATE`,
      [input.transactionId, input.merchantId]
    );

    const row = txRows.rows[0];
    if (!row) {
      throw new Error('Transaction not found for merchant.');
    }
    if (row.status !== 'completed') {
      throw new Error(`Cannot reverse transaction in status '${row.status}'.`);
    }

    const isVoid = input.reversalType === 'void_recoverable';
    const newStatus: 'voided' | 'refunded' = isVoid ? 'voided' : 'refunded';
    const recoveredCogsCents = isVoid ? row.physical_cogs_cents : 0;
    const incurredCogsCents = isVoid ? 0 : row.physical_cogs_cents;

    await tx.query(
      `UPDATE bridge_transactions SET status = $1 WHERE id = $2 AND merchant_id = $3`,
      [newStatus, input.transactionId, input.merchantId]
    );

    const revInsert = await tx.query<{ id: string }>(
      `INSERT INTO bridge_transaction_reversals (
         transaction_id, merchant_id, reversal_type,
         recovered_cogs_cents, incurred_cogs_cents,
         reason, actor_user_id, idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        input.transactionId,
        input.merchantId,
        input.reversalType,
        recoveredCogsCents,
        incurredCogsCents,
        input.reason,
        input.actorUserId,
        input.idempotencyKey,
      ]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId: input.actorUserId,
      eventType: isVoid ? 'transaction.voided' : 'transaction.refunded',
      entityType: 'bridge_transaction_reversals',
      entityId: revInsert.rows[0].id,
      metadata: {
        transactionId: input.transactionId,
        recoveredCogsCents,
        incurredCogsCents,
      },
    });

    return {
      reversalId: revInsert.rows[0].id,
      newStatus,
      recoveredCogsCents,
      incurredCogsCents,
    };
  });
}
