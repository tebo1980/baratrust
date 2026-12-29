import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  buildBusinessPulseHandoffExport,
  loadMerchantDashboardAnalytics,
} from '@/lib/bridge/analytics-ledger';

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/bridge/merchant/pulse-export
 * Returns read-only structured JSON suitable for eventual Business Pulse / Hunter review.
 * Never writes to Business Pulse or Hunter.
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
  const campaignId = url.searchParams.get('campaignId')?.trim() || null;

  if (!merchantId) {
    return NextResponse.json({ error: 'merchantId is required.' }, { status: 400 });
  }
  if (!UUID_REGEX.test(merchantId)) {
    return NextResponse.json({ error: 'Invalid merchantId format.' }, { status: 400 });
  }
  if (campaignId && !UUID_REGEX.test(campaignId)) {
    return NextResponse.json({ error: 'Invalid campaignId format.' }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: merchantId,
    targetLocationId:
      merchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined,
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Export access denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  try {
    const dashboard = await loadMerchantDashboardAnalytics(adapter, {
      merchantId,
      campaignId,
      now: resolveBridgeServerClock(req),
    });
    if (!dashboard) {
      return NextResponse.json({ error: 'Merchant or campaign not found.' }, { status: 404 });
    }

    const handoff = buildBusinessPulseHandoffExport(dashboard);
    return NextResponse.json(handoff, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error('[BRIDGE_MERCHANT_PULSE_EXPORT_ERROR]', err);
    return NextResponse.json(
      { error: 'Failed to generate Business Pulse export.' },
      { status: 500 }
    );
  }
}
