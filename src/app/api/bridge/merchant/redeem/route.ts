import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  BridgeFinancialValidationError,
  BridgeIdempotencyConflictError,
  recordAtomicRedemptionAndTransaction,
} from '@/lib/bridge/transactions';
import { checkPublicRateLimit, getClientIpKey, readBoundedJsonBody } from '@/lib/security/public-guard';

export const dynamic = 'force-dynamic';

/**
 * STRICT schema — untrusted client-supplied `discountCents` or `physicalCogsCents`
 * are explicitly rejected via `.strict()`. All promotional discounts and physical
 * fulfillment expenses are derived strictly server-side from the issued reward snapshot.
 */
const redeemSchema = z
  .object({
    issuedRewardId: z.string().uuid(),
    campaignId: z.string().uuid(),
    locationId: z.string().uuid().optional(),
    merchantId: z.string().uuid().optional(),
    subtotalCents: z.number().int().min(0).max(10_000_000),
    idempotencyKey: z.string().trim().min(8).max(128),
    partySize: z.number().int().min(1).max(50).optional(),
    customerType: z.enum(['new', 'returning', 'unknown']).optional(),
    posReference: z.string().trim().max(80).nullable().optional(),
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
      { error: 'Authentication required to confirm merchant redemptions.' },
      { status: 401 }
    );
  }

  const rateLimit = checkPublicRateLimit({
    scope: `bridge-merchant-redeem:${staffSession.bridgeUserId}`,
    ipKey: getClientIpKey(req),
    maxRequests: 60,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { ok: false, error: 'Too many redemption attempts in a short window. Wait a moment and retry safely.' },
      { status: rateLimit.statusCode, headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) } }
    );
  }

  const bounded = await readBoundedJsonBody(req, 4_096);
  if (!bounded.ok) {
    return NextResponse.json({ error: bounded.error }, { status: bounded.status });
  }

  const parsed = redeemSchema.safeParse(bounded.body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          'Invalid redemption payload. Only pre-discount subtotal and standard checkout fields are accepted; discount and fulfillment values are server-derived.',
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }

  const targetMerchantId = parsed.data.merchantId ?? staffSession.activeMerchantId;
  const targetLocationId =
    parsed.data.locationId ??
    (targetMerchantId === staffSession.activeMerchantId ? staffSession.activeLocationId : null);

  if (!targetMerchantId || !targetLocationId) {
    return NextResponse.json(
      { error: 'Active merchant and location scope are required to redeem rewards.' },
      { status: 403 }
    );
  }

  const authz = authorizeBridgeOperation({
    principal: staffSession.principal,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId,
    targetLocationId,
  });

  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'You are not authorized to redeem rewards for this merchant or location.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const now = resolveBridgeServerClock(req);

  try {
    const result = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: targetMerchantId,
      locationId: authz.scopedLocationId ?? targetLocationId,
      campaignId: parsed.data.campaignId,
      issuedRewardId: parsed.data.issuedRewardId,
      redeemedByUserId: staffSession.bridgeUserId,
      idempotencyKey: parsed.data.idempotencyKey,
      subtotalCents: parsed.data.subtotalCents,
      partySize: parsed.data.partySize ?? 1,
      customerType: parsed.data.customerType ?? 'unknown',
      posReference: parsed.data.posReference ?? null,
      now,
      enforceRedemptionWindow: true,
    });

    if (!result.ok) {
      const status =
        result.reason === 'already_redeemed' ||
        result.reason === 'campaign_paused' ||
        result.reason === 'outside_redemption_window'
          ? 409
          : 422;
      return NextResponse.json(
        { ok: false, reason: result.reason, error: result.message },
        { status }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        receipt: result,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (error) {
    if (error instanceof BridgeIdempotencyConflictError) {
      return NextResponse.json(
        { ok: false, reason: 'idempotency_conflict', error: error.message },
        { status: 409 }
      );
    }
    if (error instanceof BridgeFinancialValidationError) {
      return NextResponse.json(
        { ok: false, reason: 'financial_validation_error', error: error.message },
        { status: 400 }
      );
    }
    console.error('[Bridge merchant redeem POST] Error:', error);
    return NextResponse.json(
      { ok: false, error: 'Unable to complete redemption right now.' },
      { status: 500 }
    );
  }
}
