import { NextResponse } from 'next/server';
import { z } from 'zod';
import { sanitizeBridgeApiError } from '@/lib/bridge/api-validation';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  BridgeAuthorizationError,
  BridgeIdempotencyConflictError,
  recordTransactionReversal,
} from '@/lib/bridge/transactions';
import { readBoundedJsonBody } from '@/lib/security/public-guard';

export const dynamic = 'force-dynamic';

const reverseSchema = z
  .object({
    transactionId: z.string().uuid(),
    reversalType: z.enum(['void_recoverable', 'refund_cogs_incurred']),
    reason: z.string().trim().min(3).max(240),
    idempotencyKey: z.string().trim().min(8).max(128),
    merchantId: z.string().uuid().optional(),
  })
  .strict();

export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json(
      { error: 'Bridge local database is not configured.' },
      { status: 503 }
    );
  }

  const staffSession = await resolveServerBridgeStaffSession(adapter, req);
  if (!staffSession) {
    return NextResponse.json(
      { error: 'Authentication required.' },
      { status: 401 }
    );
  }

  const bounded = await readBoundedJsonBody(req, 4_096);
  if (!bounded.ok) {
    return NextResponse.json({ error: bounded.error }, { status: bounded.status });
  }

  const parsed = reverseSchema.safeParse(bounded.body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid reversal payload.', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const targetMerchantId = parsed.data.merchantId ?? staffSession.activeMerchantId;
  if (!targetMerchantId) {
    return NextResponse.json(
      { error: 'Target merchant is required.' },
      { status: 403 }
    );
  }

  // Strictly enforces elevated permission (`merchant_owner`, `merchant_manager`, or `baratrust_admin`)
  // and preserves location isolation for location-restricted memberships.
  const authz = authorizeBridgeOperation({
    principal: staffSession.principal,
    permission: 'transaction:reverse',
    targetMerchantId,
    targetLocationId:
      targetMerchantId === staffSession.activeMerchantId
        ? (staffSession.activeLocationId ?? undefined)
        : undefined,
  });

  if (!authz.allowed) {
    return NextResponse.json(
      {
        error: 'Financial reversals require Merchant Owner or BaraTrust Administrator access.',
        reason: authz.reason,
      },
      { status: authz.httpStatus }
    );
  }

  try {
    const reversal = await recordTransactionReversal(adapter, {
      merchantId: targetMerchantId,
      scopedLocationId: authz.scopedLocationId,
      transactionId: parsed.data.transactionId,
      reversalType: parsed.data.reversalType,
      reason: parsed.data.reason,
      actorUserId: staffSession.bridgeUserId,
      actorRole: authz.effectiveRole,
      idempotencyKey: parsed.data.idempotencyKey,
    });

    return NextResponse.json({ ok: true, reversal }, { status: 200 });
  } catch (error) {
    if (error instanceof BridgeAuthorizationError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 403 });
    }
    if (error instanceof BridgeIdempotencyConflictError) {
      return NextResponse.json(
        { ok: false, reason: 'idempotency_conflict', error: error.message },
        { status: 409 }
      );
    }
    const safe = sanitizeBridgeApiError(
      error,
      'Unable to reverse transaction.',
      'BRIDGE_MERCHANT_REVERSE_POST'
    );
    return NextResponse.json({ ok: false, error: safe.error }, { status: safe.status });
  }
}
