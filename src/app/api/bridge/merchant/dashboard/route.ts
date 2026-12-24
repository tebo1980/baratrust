import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { loadMerchantDashboardAnalytics } from '@/lib/bridge/analytics-ledger';
import { transitionCampaignLifecycle } from '@/lib/bridge/operator-service';
import type { FinancialModelingAssumptions } from '@/lib/bridge/financials';

export const dynamic = 'force-dynamic';

function parseOptionalInt(val: string | null): number | undefined {
  if (val === null || val.trim() === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/**
 * GET /api/bridge/merchant/dashboard
 * Server-enforced authorization:
 * - Requires `report:view_financials` on target `merchantId`
 * - Counter staff (`merchant_employee`) strictly receive 403 Forbidden
 * - Cross-merchant queries strictly receive 403 Forbidden
 * - BaraTrust internal profitability/labor metrics are NEVER included in this response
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
  const requestedMerchantId = url.searchParams.get('merchantId')?.trim() || session.activeMerchantId;
  if (!requestedMerchantId) {
    return NextResponse.json({ error: 'merchantId is required.' }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: requestedMerchantId,
    targetLocationId: session.activeLocationId ?? undefined,
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Financial dashboard access denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const campaignId = url.searchParams.get('campaignId')?.trim() || null;
  const dateFromIso = url.searchParams.get('dateFrom')?.trim() || null;
  const dateToIso = url.searchParams.get('dateTo')?.trim() || null;
  const datasetScope =
    url.searchParams.get('datasetScope') === 'historical_baseline_only'
      ? 'historical_baseline_only'
      : 'all';

  const assumptionsOverride: Partial<FinancialModelingAssumptions> = {};
  const incBps = parseOptionalInt(url.searchParams.get('incBps'));
  const marginBps = parseOptionalInt(url.searchParams.get('marginBps'));
  const feeCents = parseOptionalInt(url.searchParams.get('feeCents'));
  const extraExpCents = parseOptionalInt(url.searchParams.get('extraExpCents'));
  const overrideCogsCents = parseOptionalInt(url.searchParams.get('overrideCogsCents'));

  if (incBps !== undefined) assumptionsOverride.incrementalityBps = incBps;
  if (marginBps !== undefined) assumptionsOverride.contributionMarginBps = marginBps;
  if (feeCents !== undefined) assumptionsOverride.campaignFeeCents = feeCents;
  if (extraExpCents !== undefined) assumptionsOverride.additionalMerchantExpensesCents = extraExpCents;
  if (overrideCogsCents !== undefined) {
    assumptionsOverride.overridePhysicalFulfillmentCostCents = overrideCogsCents;
  }

  try {
    const dashboard = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: requestedMerchantId,
      campaignId,
      dateFromIso,
      dateToIso,
      datasetScope,
      assumptionsOverride,
      now: resolveBridgeServerClock(req),
    });

    if (!dashboard) {
      return NextResponse.json({ error: 'Merchant or campaign not found.' }, { status: 404 });
    }

    const canManageStaff = authorizeBridgeOperation({
      principal: session.principal,
      permission: 'staff:manage_own',
      targetMerchantId: requestedMerchantId,
    }).allowed;

    return NextResponse.json({
      viewer: {
        displayName: session.principal.displayName,
        effectiveRole: authz.effectiveRole,
        canManageStaff,
        canApproveReports: authz.effectiveRole === 'baratrust_admin',
      },
      dashboard,
    });
  } catch (err) {
    console.error('[BRIDGE_MERCHANT_DASHBOARD_ERROR]', err);
    return NextResponse.json({ error: 'Failed to load merchant dashboard.' }, { status: 500 });
  }
}

/**
 * POST /api/bridge/merchant/dashboard
 * Allows authorized Merchant Owners / Managers / Admins to pause or resume their own campaign.
 */
export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  if (!session) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  }

  try {
    const body = await req.json();
    const merchantId = String(body.merchantId || session.activeMerchantId || '');
    const authz = authorizeBridgeOperation({
      principal: session.principal,
      permission: 'campaign:pause_own',
      targetMerchantId: merchantId,
      targetLocationId: session.activeLocationId ?? undefined,
    });
    if (!authz.allowed) {
      return NextResponse.json(
        { error: 'Permission denied.', reason: authz.reason },
        { status: authz.httpStatus }
      );
    }

    const action = body.action === 'resume' ? 'resume' : 'pause';
    const res = await transitionCampaignLifecycle(adapter, session.bridgeUserId, {
      campaignId: String(body.campaignId || ''),
      merchantId,
      action,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    return NextResponse.json({ ok: true, result: res });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to update campaign status.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
