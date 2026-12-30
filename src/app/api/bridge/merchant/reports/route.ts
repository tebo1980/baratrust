import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { checkCampaignLocationScope } from '@/lib/bridge/analytics-ledger';
import { listCampaignReportsForMerchant } from '@/lib/bridge/operator-service';

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/bridge/merchant/reports
 * Returns historical approved/superseded reports for the authorized merchant
 * (or includes drafts when accessed by a BaraTrust Operator).
 * Strictly blocks Counter Staff (`merchant_employee`) and cross-merchant access with 403.
 */
export async function GET(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  if (!session) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  }

  const url = new URL(req.url);
  const merchantId = url.searchParams.get('merchantId')?.trim() || session.activeMerchantId;
  if (!merchantId) {
    return NextResponse.json({ error: 'merchantId is required.' }, { status: 400 });
  }
  if (!UUID_REGEX.test(merchantId)) {
    return NextResponse.json({ error: 'Invalid merchantId format.' }, { status: 400 });
  }

  const requestedLocationId = url.searchParams.get('locationId')?.trim() || null;
  if (requestedLocationId && !UUID_REGEX.test(requestedLocationId)) {
    return NextResponse.json({ error: 'Invalid locationId format.' }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: merchantId,
    targetLocationId:
      requestedLocationId ??
      (merchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined),
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Report access denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const campaignId = url.searchParams.get('campaignId')?.trim() || null;
  if (campaignId && !UUID_REGEX.test(campaignId)) {
    return NextResponse.json({ error: 'Invalid campaignId format.' }, { status: 400 });
  }
  const includeDrafts = authz.effectiveRole === 'baratrust_admin';

  try {
    if (campaignId && authz.scopedLocationId) {
      const scopeStatus = await checkCampaignLocationScope(adapter, {
        merchantId,
        campaignId,
        scopedLocationId: authz.scopedLocationId,
      });
      if (scopeStatus === 'forbidden_location') {
        return NextResponse.json(
          {
            error: 'Cross-location report listing denied for location-restricted staff.',
            reason: 'cross_location_denied',
          },
          { status: 403 }
        );
      }
    }

    const reports = await listCampaignReportsForMerchant(adapter, merchantId, {
      campaignId,
      locationId: authz.scopedLocationId,
      includeDrafts,
    });
    return NextResponse.json(
      { reports },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    console.error('[BRIDGE_MERCHANT_REPORTS_ERROR]', err);
    return NextResponse.json({ error: 'Failed to load campaign reports.' }, { status: 500 });
  }
}
