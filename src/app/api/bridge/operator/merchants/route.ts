import { NextResponse } from 'next/server';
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

  try {
    const body = await req.json();
    if (body?.action === 'add_location') {
      const loc = await createMerchantLocation(adapter, session.bridgeUserId, body);
      return NextResponse.json({ ok: true, location: loc }, { status: 201 });
    }
    const created = await createMerchantWithLocation(adapter, session.bridgeUserId, body);
    return NextResponse.json({ ok: true, merchant: created }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid merchant payload.';
    return NextResponse.json({ error: message }, { status: 400 });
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

  try {
    const body = await req.json();
    const updated = await updateMerchantRecord(adapter, session.bridgeUserId, body);
    return NextResponse.json({ ok: true, merchant: updated });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to update merchant.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
