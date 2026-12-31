import { NextResponse } from 'next/server';
import { withBridgeTransaction } from '@/db/bridge-pool';
import { BRIDGE_UUID_REGEX } from '@/lib/bridge/api-validation';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import { resolveMerchantRecentScope } from '@/lib/bridge/client-safety';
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
  const scope = resolveMerchantRecentScope({
    isBaratrustAdmin: staffSession.principal.isBaratrustAdmin,
    activeMerchantId: staffSession.activeMerchantId,
    authorizedMerchantIds: staffSession.principal.memberships
      .filter((m) => m.isActive && m.revokedAt === null)
      .map((m) => m.merchantId),
    requestedMerchantIdRaw: url.searchParams.get('merchantId'),
  });
  if (!scope.ok) {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  const targetMerchantId = scope.targetMerchantId;

  const requestedLocationId = url.searchParams.get('locationId')?.trim() || null;
  if (requestedLocationId && !BRIDGE_UUID_REGEX.test(requestedLocationId)) {
    return NextResponse.json({ error: 'Invalid locationId format.' }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: staffSession.principal,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId,
    targetLocationId:
      requestedLocationId ??
      (targetMerchantId === staffSession.activeMerchantId
        ? (staffSession.activeLocationId ?? undefined)
        : undefined),
  });

  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Forbidden.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  try {
    const [items, merchantMeta] = await Promise.all([
      listRecentMerchantRedemptions(adapter, {
        merchantId: targetMerchantId,
        locationId: authz.scopedLocationId,
        limit: 15,
      }),
      targetMerchantId === staffSession.activeMerchantId && staffSession.activeMerchantName
        ? Promise.resolve({
            merchantName: staffSession.activeMerchantName,
            locationName: staffSession.activeLocationName,
          })
        : withBridgeTransaction(adapter, async (tx) => {
            const mRes = await tx.query<{ business_name: string }>(
              `SELECT business_name FROM bridge_merchants WHERE id = $1 LIMIT 1`,
              [targetMerchantId]
            );
            return {
              merchantName: mRes.rows[0]?.business_name ?? staffSession.activeMerchantName,
              locationName:
                targetMerchantId === staffSession.activeMerchantId
                  ? staffSession.activeLocationName
                  : null,
            };
          }),
    ]);

    return NextResponse.json(
      {
        merchantName: merchantMeta.merchantName,
        locationName: merchantMeta.locationName,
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
