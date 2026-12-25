import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { listRecentMerchantRedemptions } from '@/lib/bridge/transactions';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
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

  const url = new URL(req.url);
  const requestedMerchantIdRaw = url.searchParams.get('merchantId')?.trim() || null;
  const requestedMerchantId =
    requestedMerchantIdRaw && /^[0-9a-f-]{36}$/i.test(requestedMerchantIdRaw)
      ? requestedMerchantIdRaw
      : null;

  // Non-admins can NEVER override their assigned merchant; verified BaraTrust Operators
  // can scope to a specific merchant via `?merchantId=` (DEF-002).
  if (
    requestedMerchantId &&
    !staffSession.principal.isBaratrustAdmin &&
    requestedMerchantId !== staffSession.activeMerchantId
  ) {
    return NextResponse.json(
      { error: 'Cross-merchant access is forbidden.' },
      { status: 403 }
    );
  }

  const targetMerchantId =
    (staffSession.principal.isBaratrustAdmin ? requestedMerchantId : null) ??
    staffSession.activeMerchantId;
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
    targetLocationId: staffSession.activeLocationId ?? undefined,
  });

  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Forbidden.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  try {
    const items = await listRecentMerchantRedemptions(adapter, {
      merchantId: targetMerchantId,
      locationId: authz.scopedLocationId,
      limit: 15,
    });

    return NextResponse.json(
      {
        merchantName: staffSession.activeMerchantName,
        locationName: staffSession.activeLocationName,
        effectiveRole: authz.effectiveRole,
        items,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (error) {
    console.error('[Bridge merchant recent GET] Error:', error);
    return NextResponse.json(
      { error: 'Unable to load recent redemptions.' },
      { status: 500 }
    );
  }
}
