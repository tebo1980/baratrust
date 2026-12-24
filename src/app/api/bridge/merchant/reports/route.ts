import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { listCampaignReportsForMerchant } from '@/lib/bridge/operator-service';

export const dynamic = 'force-dynamic';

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

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: merchantId,
    targetLocationId: session.activeLocationId ?? undefined,
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Report access denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const campaignId = url.searchParams.get('campaignId')?.trim() || null;
  const includeDrafts = authz.effectiveRole === 'baratrust_admin';

  const reports = await listCampaignReportsForMerchant(adapter, merchantId, {
    campaignId,
    includeDrafts,
  });
  return NextResponse.json({ reports });
}
