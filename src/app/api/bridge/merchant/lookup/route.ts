import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import { parseBridgeScannedInput } from '@/lib/bridge/qr';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { lookupRewardForMerchant } from '@/lib/bridge/transactions';
import { checkPublicRateLimit, getClientIpKey, readBoundedJsonBody } from '@/lib/security/public-guard';

export const dynamic = 'force-dynamic';

const lookupSchema = z
  .object({
    input: z.string().trim().min(1).max(512),
    merchantId: z.string().uuid().optional(),
    locationId: z.string().uuid().optional(),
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
      { error: 'Authentication required to verify merchant rewards.' },
      { status: 401 }
    );
  }

  const rateLimit = checkPublicRateLimit({
    scope: `bridge-merchant-lookup:${staffSession.bridgeUserId}`,
    ipKey: getClientIpKey(req),
    maxRequests: 120,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many verification requests. Wait a moment and try again.' },
      { status: rateLimit.statusCode, headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) } }
    );
  }

  const bounded = await readBoundedJsonBody(req, 4_096);
  if (!bounded.ok) {
    return NextResponse.json({ error: bounded.error }, { status: bounded.status });
  }

  const parsedBody = lookupSchema.safeParse(bounded.body);
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: 'Please provide a QR code or manual redemption code.' },
      { status: 400 }
    );
  }

  const targetMerchantId = parsedBody.data.merchantId ?? staffSession.activeMerchantId;
  const targetLocationId =
    parsedBody.data.locationId ??
    (targetMerchantId === staffSession.activeMerchantId ? staffSession.activeLocationId : null);

  if (!targetMerchantId) {
    return NextResponse.json(
      { error: 'No active merchant assignment found for this staff account.' },
      { status: 403 }
    );
  }

  const authz = authorizeBridgeOperation({
    principal: staffSession.principal,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId,
    targetLocationId: targetLocationId ?? undefined,
  });

  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'You are not authorized to verify rewards for this merchant or location.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const parsedScan = parseBridgeScannedInput(parsedBody.data.input);
  const now = resolveBridgeServerClock(req);

  try {
    const lookup = await lookupRewardForMerchant(adapter, {
      merchantId: targetMerchantId,
      locationId: authz.scopedLocationId,
      parsedInput: parsedScan,
      now,
    });

    return NextResponse.json(
      {
        serverNowIso: now.toISOString(),
        parsedKind: parsedScan.kind,
        lookup,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (error) {
    console.error('[Bridge merchant lookup POST] Error:', error);
    return NextResponse.json(
      { error: 'Unable to verify reward code right now.' },
      { status: 500 }
    );
  }
}
