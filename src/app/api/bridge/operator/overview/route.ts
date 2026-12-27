import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { loadOperatorConsoleOverview } from '@/lib/bridge/analytics-ledger';

export const dynamic = 'force-dynamic';

/**
 * GET /api/bridge/operator/overview
 * Strictly restricted to verified BaraTrust Operators (`baratrust_admin`).
 * Returns multi-merchant overview, campaigns, staff, redemptions needing review,
 * internal $499 economics, delivery time logs, reports, and audit history.
 */
export async function GET(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json(
      { error: 'Bridge local database is not configured.' },
      { status: 503 }
    );
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'merchant:manage_all',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'BaraTrust operator authorization required.', reason: authz.allowed ? 'unauthenticated' : authz.reason },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  try {
    const overview = await loadOperatorConsoleOverview(adapter, resolveBridgeServerClock(req));
    return NextResponse.json(
      {
        operator: {
          displayName: session.principal.displayName,
          email: session.principal.email,
        },
        ...overview,
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    console.error('[BRIDGE_OPERATOR_OVERVIEW_ERROR]', err);
    return NextResponse.json(
      { error: 'Failed to load operator overview.' },
      { status: 500 }
    );
  }
}
