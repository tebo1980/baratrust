import { NextResponse } from 'next/server';
import { parseJsonRequestBody, sanitizeBridgeApiError } from '@/lib/bridge/api-validation';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getGlobalBridgeEmergencyState,
  setGlobalBridgeEmergencyShutdown,
  type BridgeEmergencyExistingRewardPolicy,
} from '@/lib/bridge/emergency-shutdown';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge database is not configured.' }, { status: 503 });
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
    const state = await getGlobalBridgeEmergencyState(adapter);
    return NextResponse.json(
      { ok: true, state },
      { status: 200, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    const safe = sanitizeBridgeApiError(
      err,
      'Unable to read global emergency shutdown status.',
      'BRIDGE_OPERATOR_EMERGENCY_GET'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}

export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge database is not configured.' }, { status: 503 });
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

  const parsed = await parseJsonRequestBody(req);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }

  const body = parsed.body;
  const action = body.action === 'suspend' || body.action === 'resume' ? body.action : null;
  if (!action) {
    return NextResponse.json(
      { error: 'Invalid action. Expected "suspend" or "resume".' },
      { status: 400 }
    );
  }

  const rawPolicy = body.existingRewardPolicy;
  let existingRewardPolicy: BridgeEmergencyExistingRewardPolicy | undefined;
  if (rawPolicy !== undefined) {
    if (rawPolicy !== 'honor_issued_valid' && rawPolicy !== 'suspend_all_redemptions') {
      return NextResponse.json(
        { error: 'Invalid existingRewardPolicy.' },
        { status: 400 }
      );
    }
    existingRewardPolicy = rawPolicy;
  }

  const reason = typeof body.reason === 'string' ? body.reason : '';

  try {
    const state = await setGlobalBridgeEmergencyShutdown(adapter, session.bridgeUserId, {
      action,
      existingRewardPolicy,
      reason,
    });
    return NextResponse.json(
      { ok: true, state },
      { status: 200, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    const safe = sanitizeBridgeApiError(
      err,
      'Unable to update emergency shutdown status.',
      'BRIDGE_OPERATOR_EMERGENCY_POST'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}
