import {
  withBridgeTransaction,
  type BridgeSqlRunner,
  type BridgeTransactionAdapter,
} from '@/db/bridge-pool';

/**
 * BaraTrust Bridge — Database-Backed Real-Time Emergency Shutdown Mechanism (Phase 4B.1)
 *
 * Why database-backed instead of environment variables:
 * Changing a Vercel environment variable does NOT affect an already-running deployment until
 * a full rebuild/redeploy completes. Storing global suspension state in PostgreSQL
 * (`bridge_audit_events`, zero schema migrations required) makes emergency shutdown and
 * recovery take effect IMMEDIATELY on the very next request across all serverless instances.
 *
 * Guarantees:
 * - Zero new tables or database migrations (`entity_type = 'bridge_system'`, `entity_id = 'global'`).
 * - Preserves 100% of existing rewards, sessions, and historical financial transactions.
 * - Supports explicit treatment of already-issued passes:
 *   1. `honor_issued_valid`: Halts ALL new customer claims globally while permitting
 *      already-issued valid rewards to remain visible and redeemable.
 *   2. `suspend_all_redemptions`: Halts BOTH all new customer claims AND all counter
 *      redemptions globally until an authorized BaraTrust Operator resumes service.
 * - Leaves the public BaraTrust website (`/`) and fictional Bridge demo (`/bridge`) online.
 * - Leaves `/internal/bridge` and `/api/bridge/operator/*` accessible to authorized Operators.
 */

export const BRIDGE_EMERGENCY_ENTITY_TYPE = 'bridge_system';
export const BRIDGE_EMERGENCY_ENTITY_ID = 'global';
export const BRIDGE_EMERGENCY_SUSPEND_EVENT = 'bridge_system.emergency_suspended';
export const BRIDGE_EMERGENCY_RESUME_EVENT = 'bridge_system.emergency_resumed';

export type BridgeEmergencyExistingRewardPolicy =
  | 'honor_issued_valid'
  | 'suspend_all_redemptions';

export interface GlobalBridgeEmergencyState {
  suspended: boolean;
  existingRewardPolicy: BridgeEmergencyExistingRewardPolicy | null;
  reason: string | null;
  updatedAtIso: string | null;
  updatedByUserId: string | null;
}

const INACTIVE_STATE: GlobalBridgeEmergencyState = {
  suspended: false,
  existingRewardPolicy: null,
  reason: null,
  updatedAtIso: null,
  updatedByUserId: null,
};

/**
 * Reads the latest global Bridge emergency shutdown state inside an active SQL transaction.
 * Fails closed to `suspend_all_redemptions` only if a recorded suspension event lacks a valid policy.
 */
export async function loadGlobalBridgeEmergencyStateTx(
  tx: BridgeSqlRunner
): Promise<GlobalBridgeEmergencyState> {
  const res = await tx.query<{
    event_type: string;
    actor_user_id: string | null;
    metadata_json: Record<string, unknown> | null;
    created_at: Date | string;
  }>(
    `SELECT event_type, actor_user_id, metadata_json, created_at
       FROM bridge_audit_events
      WHERE merchant_id IS NULL
        AND entity_type = $1
        AND entity_id = $2
        AND event_type IN ($3, $4)
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [
      BRIDGE_EMERGENCY_ENTITY_TYPE,
      BRIDGE_EMERGENCY_ENTITY_ID,
      BRIDGE_EMERGENCY_SUSPEND_EVENT,
      BRIDGE_EMERGENCY_RESUME_EVENT,
    ]
  );

  const row = res.rows[0];
  if (!row) {
    return INACTIVE_STATE;
  }

  const meta = row.metadata_json && typeof row.metadata_json === 'object' ? row.metadata_json : {};
  const reason = typeof meta.reason === 'string' && meta.reason.trim() ? meta.reason.trim() : null;
  const updatedAtIso = new Date(row.created_at).toISOString();

  if (row.event_type === BRIDGE_EMERGENCY_RESUME_EVENT) {
    return {
      suspended: false,
      existingRewardPolicy: null,
      reason,
      updatedAtIso,
      updatedByUserId: row.actor_user_id ?? null,
    };
  }

  const rawPolicy = meta.existingRewardPolicy;
  const existingRewardPolicy: BridgeEmergencyExistingRewardPolicy =
    rawPolicy === 'honor_issued_valid' ? 'honor_issued_valid' : 'suspend_all_redemptions';

  return {
    suspended: true,
    existingRewardPolicy,
    reason,
    updatedAtIso,
    updatedByUserId: row.actor_user_id ?? null,
  };
}

export async function getGlobalBridgeEmergencyState(
  adapter: BridgeTransactionAdapter
): Promise<GlobalBridgeEmergencyState> {
  return withBridgeTransaction(adapter, async (tx) => loadGlobalBridgeEmergencyStateTx(tx));
}

/**
 * Triggers or lifts a global Bridge emergency shutdown immediately via PostgreSQL audit ledger.
 * Must ONLY be invoked after server-side `merchant:manage_all` (BaraTrust Operator) authorization.
 */
export async function setGlobalBridgeEmergencyShutdown(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    action: 'suspend' | 'resume';
    existingRewardPolicy?: BridgeEmergencyExistingRewardPolicy;
    reason: string;
    now?: Date;
  }
): Promise<GlobalBridgeEmergencyState> {
  const cleanReason = params.reason.trim().slice(0, 300);
  if (cleanReason.length < 5) {
    throw new Error('Emergency shutdown or reactivation requires an operational reason (>= 5 characters).');
  }

  const eventType =
    params.action === 'suspend' ? BRIDGE_EMERGENCY_SUSPEND_EVENT : BRIDGE_EMERGENCY_RESUME_EVENT;
  const policy: BridgeEmergencyExistingRewardPolicy | null =
    params.action === 'suspend'
      ? params.existingRewardPolicy === 'honor_issued_valid'
        ? 'honor_issued_valid'
        : 'suspend_all_redemptions'
      : null;

  const timestampIso = (params.now ?? new Date()).toISOString();

  return withBridgeTransaction(adapter, async (tx) => {
    await tx.query(
      `INSERT INTO bridge_audit_events (
         merchant_id, actor_user_id, event_type, entity_type, entity_id, metadata_json, created_at
       )
       VALUES (NULL, $1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
      [
        actorUserId,
        eventType,
        BRIDGE_EMERGENCY_ENTITY_TYPE,
        BRIDGE_EMERGENCY_ENTITY_ID,
        JSON.stringify({
          action: params.action,
          existingRewardPolicy: policy,
          reason: cleanReason,
        }),
        timestampIso,
      ]
    );

    return {
      suspended: params.action === 'suspend',
      existingRewardPolicy: policy,
      reason: cleanReason,
      updatedAtIso: timestampIso,
      updatedByUserId: actorUserId,
    };
  });
}
