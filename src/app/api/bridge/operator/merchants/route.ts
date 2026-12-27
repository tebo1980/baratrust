import { NextResponse } from 'next/server';
import {
  parseJsonRequestBody,
  sanitizeBridgeApiError,
  validateRequiredUuid,
} from '@/lib/bridge/api-validation';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  createMerchantLocation,
  createMerchantWithLocation,
  updateMerchantRecord,
} from '@/lib/bridge/operator-service';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'merchant:manage_all',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'BaraTrust operator authorization required.' },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;

  try {
    if (body.action === 'add_location') {
      const merchCheck = validateRequiredUuid(body.merchantId, 'merchantId');
      if (!merchCheck.ok) {
        return NextResponse.json({ error: merchCheck.error }, { status: 400 });
      }
      const loc = await createMerchantLocation(
        adapter,
        session.bridgeUserId,
        body as Parameters<typeof createMerchantLocation>[2]
      );
      return NextResponse.json({ ok: true, location: loc }, { status: 201 });
    }
    const created = await createMerchantWithLocation(
      adapter,
      session.bridgeUserId,
      body as Parameters<typeof createMerchantWithLocation>[2]
    );
    return NextResponse.json({ ok: true, merchant: created }, { status: 201 });
  } catch (err) {
    const safe = sanitizeBridgeApiError(
      err,
      'Invalid merchant payload.',
      'BRIDGE_OPERATOR_MERCHANTS_POST'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}

export async function PATCH(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'merchant:manage_all',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'BaraTrust operator authorization required.' },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;
  const merchCheck = validateRequiredUuid(body.merchantId, 'merchantId');
  if (!merchCheck.ok) {
    return NextResponse.json({ error: merchCheck.error }, { status: 400 });
  }

  try {
    const updated = await updateMerchantRecord(
      adapter,
      session.bridgeUserId,
      body as Parameters<typeof updateMerchantRecord>[2]
    );
    return NextResponse.json({ ok: true, merchant: updated });
  } catch (err) {
    const safe = sanitizeBridgeApiError(
      err,
      'Failed to update merchant.',
      'BRIDGE_OPERATOR_MERCHANTS_PATCH'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}
