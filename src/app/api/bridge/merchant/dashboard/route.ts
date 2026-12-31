import { NextResponse } from 'next/server';
import {
  BRIDGE_UUID_REGEX,
  parseJsonRequestBody,
  sanitizeBridgeApiError,
  validateRequiredUuid,
} from '@/lib/bridge/api-validation';
import {
  BridgeDateRangeValidationError,
  hasObviouslyInvertedDateRange,
  isValidStrictIsoDateOrTimestamp,
} from '@/lib/bridge/calendar';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  checkCampaignLocationScope,
  loadMerchantDashboardAnalytics,
} from '@/lib/bridge/analytics-ledger';
import { transitionCampaignLifecycle } from '@/lib/bridge/operator-service';
import { BridgeAuthorizationError } from '@/lib/bridge/transactions';
import type { FinancialModelingAssumptions } from '@/lib/bridge/financials';

export const dynamic = 'force-dynamic';

const UUID_REGEX = BRIDGE_UUID_REGEX;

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
  if (!UUID_REGEX.test(requestedMerchantId)) {
    return NextResponse.json({ error: 'Invalid merchantId format.' }, { status: 400 });
  }

  const requestedLocationId = url.searchParams.get('locationId')?.trim() || null;
  if (requestedLocationId && !UUID_REGEX.test(requestedLocationId)) {
    return NextResponse.json({ error: 'Invalid locationId format.' }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: requestedMerchantId,
    targetLocationId:
      requestedLocationId ??
      (requestedMerchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined),
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Financial dashboard access denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const campaignId = url.searchParams.get('campaignId')?.trim() || null;
  if (campaignId && !UUID_REGEX.test(campaignId)) {
    return NextResponse.json({ error: 'Invalid campaignId format.' }, { status: 400 });
  }
  const dateFromIso = url.searchParams.get('dateFrom')?.trim() || null;
  const dateToIso = url.searchParams.get('dateTo')?.trim() || null;
  if (dateFromIso && !isValidStrictIsoDateOrTimestamp(dateFromIso)) {
    return NextResponse.json({ error: 'Invalid dateFrom timestamp format.' }, { status: 400 });
  }
  if (dateToIso && !isValidStrictIsoDateOrTimestamp(dateToIso)) {
    return NextResponse.json({ error: 'Invalid dateTo timestamp format.' }, { status: 400 });
  }
  if (hasObviouslyInvertedDateRange(dateFromIso, dateToIso)) {
    return NextResponse.json({ error: 'dateTo cannot be earlier than dateFrom.' }, { status: 400 });
  }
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
    if (campaignId && authz.scopedLocationId) {
      const scopeStatus = await checkCampaignLocationScope(adapter, {
        merchantId: requestedMerchantId,
        campaignId,
        scopedLocationId: authz.scopedLocationId,
      });
      if (scopeStatus === 'forbidden_location') {
        return NextResponse.json(
          {
            error: 'Cross-location dashboard access denied for location-restricted staff.',
            reason: 'cross_location_denied',
          },
          { status: 403 }
        );
      }
    }

    const dashboard = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: requestedMerchantId,
      locationId: authz.scopedLocationId,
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

    return NextResponse.json(
      {
        viewer: {
          displayName: session.principal.displayName,
          effectiveRole: authz.effectiveRole,
          canManageStaff,
          canApproveReports: authz.effectiveRole === 'baratrust_admin',
        },
        dashboard,
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    if (err instanceof BridgeDateRangeValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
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

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;

  const merchantCheck = validateRequiredUuid(
    body.merchantId ?? session.activeMerchantId,
    'merchantId'
  );
  if (!merchantCheck.ok) {
    return NextResponse.json({ error: merchantCheck.error }, { status: 400 });
  }
  const merchantId = merchantCheck.value;

  const campaignCheck = validateRequiredUuid(body.campaignId, 'campaignId');
  if (!campaignCheck.ok) {
    return NextResponse.json({ error: campaignCheck.error }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'campaign:pause_own',
    targetMerchantId: merchantId,
    targetLocationId:
      merchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined,
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Permission denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  if (body.action !== 'pause' && body.action !== 'resume') {
    return NextResponse.json(
      { error: "Invalid campaign action. Expected 'pause' or 'resume'." },
      { status: 400 }
    );
  }

  try {
    const res = await transitionCampaignLifecycle(adapter, session.bridgeUserId, {
      campaignId: campaignCheck.value,
      merchantId,
      scopedLocationId: authz.scopedLocationId,
      action: body.action,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    return NextResponse.json({ ok: true, result: res });
  } catch (err) {
    if (err instanceof BridgeAuthorizationError) {
      return NextResponse.json(
        { error: err.message, reason: 'cross_location_denied' },
        { status: 403 }
      );
    }
    const safe = sanitizeBridgeApiError(
      err,
      'Failed to update campaign status.',
      'BRIDGE_MERCHANT_DASHBOARD_POST'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}
