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
  approveCampaignReport,
  createCampaignReportDraft,
  loadStoredCampaignReport,
  updateDraftReportCommentary,
} from '@/lib/bridge/operator-service';
import { resolveBridgeRuntimeEnvironmentMode } from '@/lib/bridge/runtime-environment';

export const dynamic = 'force-dynamic';

const UUID_REGEX = BRIDGE_UUID_REGEX;

/**
 * POST /api/bridge/operator/reports
 * Strictly restricted to BaraTrust Operators (`report:approve_human_review`).
 * Actions: create_draft | edit_draft | approve
 */
export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'report:approve_human_review',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'Only authorized BaraTrust operators may create or approve reports.' },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;
  const action = String(body.action || 'create_draft');

  try {
    if (action === 'create_draft') {
      const merchantCheck = validateRequiredUuid(body.merchantId, 'merchantId');
      if (!merchantCheck.ok) {
        return NextResponse.json({ error: merchantCheck.error }, { status: 400 });
      }
      const campaignCheck = validateRequiredUuid(body.campaignId, 'campaignId');
      if (!campaignCheck.ok) {
        return NextResponse.json({ error: campaignCheck.error }, { status: 400 });
      }
      const reportingPeriodStartIso =
        typeof body.reportingPeriodStartIso === 'string' && body.reportingPeriodStartIso.trim()
          ? body.reportingPeriodStartIso.trim()
          : undefined;
      const reportingPeriodEndIso =
        typeof body.reportingPeriodEndIso === 'string' && body.reportingPeriodEndIso.trim()
          ? body.reportingPeriodEndIso.trim()
          : undefined;
      if (reportingPeriodStartIso && !isValidStrictIsoDateOrTimestamp(reportingPeriodStartIso)) {
        return NextResponse.json(
          { error: 'Invalid reportingPeriodStartIso timestamp format.' },
          { status: 400 }
        );
      }
      if (reportingPeriodEndIso && !isValidStrictIsoDateOrTimestamp(reportingPeriodEndIso)) {
        return NextResponse.json(
          { error: 'Invalid reportingPeriodEndIso timestamp format.' },
          { status: 400 }
        );
      }
      if (hasObviouslyInvertedDateRange(reportingPeriodStartIso, reportingPeriodEndIso)) {
        return NextResponse.json(
          { error: 'Reporting period end date cannot be earlier than start date.' },
          { status: 400 }
        );
      }
      const defaultIsFictional = resolveBridgeRuntimeEnvironmentMode() !== 'production';
      const draft = await createCampaignReportDraft(adapter, session.bridgeUserId, {
        merchantId: merchantCheck.value,
        campaignId: campaignCheck.value,
        reportingPeriodStartIso,
        reportingPeriodEndIso,
        assumptionsOverride: body.assumptionsOverride as
          | Parameters<typeof createCampaignReportDraft>[2]['assumptionsOverride']
          | undefined,
        operatorCommentary: body.operatorCommentary as
          | Parameters<typeof createCampaignReportDraft>[2]['operatorCommentary']
          | undefined,
        isFictionalTestData:
          typeof body.isFictionalTestData === 'boolean'
            ? body.isFictionalTestData
            : defaultIsFictional,
        now: resolveBridgeServerClock(req),
      });
      return NextResponse.json({ ok: true, report: draft }, { status: 201 });
    }

    if (action === 'edit_draft') {
      const reportCheck = validateRequiredUuid(body.reportId, 'reportId');
      if (!reportCheck.ok) {
        return NextResponse.json({ error: reportCheck.error }, { status: 400 });
      }
      const updated = await updateDraftReportCommentary(adapter, session.bridgeUserId, {
        reportId: reportCheck.value,
        operatorCommentary: (body.operatorCommentary ?? {}) as Parameters<
          typeof updateDraftReportCommentary
        >[2]['operatorCommentary'],
      });
      return NextResponse.json({ ok: true, ...updated });
    }

    if (action === 'approve') {
      const reportCheck = validateRequiredUuid(body.reportId, 'reportId');
      if (!reportCheck.ok) {
        return NextResponse.json({ error: reportCheck.error }, { status: 400 });
      }
      if (body.confirmHumanReview !== true) {
        return NextResponse.json(
          {
            error:
              'Explicit human review confirmation (confirmHumanReview: true) is required before approving a report.',
          },
          { status: 400 }
        );
      }
      const confirmedIdCheck = validateRequiredUuid(body.confirmedReportId, 'confirmedReportId');
      if (!confirmedIdCheck.ok || confirmedIdCheck.value !== reportCheck.value) {
        return NextResponse.json(
          {
            error:
              'Human review confirmation must explicitly match the target reportId (confirmedReportId).',
          },
          { status: 400 }
        );
      }
      const approved = await approveCampaignReport(
        adapter,
        session.bridgeUserId,
        reportCheck.value,
        {
          approvedAt: resolveBridgeServerClock(req),
          confirmHumanReview: true,
          confirmedReportId: confirmedIdCheck.value,
          reviewerDisplayName:
            typeof body.reviewerDisplayName === 'string' ? body.reviewerDisplayName : undefined,
        }
      );
      return NextResponse.json({ ok: true, report: approved });
    }

    return NextResponse.json({ error: `Unsupported report action: ${action}` }, { status: 400 });
  } catch (err) {
    if (err instanceof BridgeDateRangeValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const safe = sanitizeBridgeApiError(err, 'Report action failed.', 'BRIDGE_OPERATOR_REPORTS_POST');
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}

export async function GET(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'report:approve_human_review',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'BaraTrust operator authorization required.' },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  const url = new URL(req.url);
  const reportId = url.searchParams.get('reportId')?.trim() ?? '';
  if (!reportId) {
    return NextResponse.json({ error: 'reportId query parameter required.' }, { status: 400 });
  }
  if (!UUID_REGEX.test(reportId)) {
    return NextResponse.json({ error: 'Invalid reportId format.' }, { status: 400 });
  }

  try {
    const report = await loadStoredCampaignReport(adapter, reportId, null);
    if (!report) {
      return NextResponse.json({ error: 'Report not found.' }, { status: 404 });
    }
    return NextResponse.json({ report }, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
  } catch (err) {
    console.error('[BRIDGE_OPERATOR_REPORT_GET_ERROR]', err);
    return NextResponse.json({ error: 'Failed to load campaign report.' }, { status: 500 });
  }
}
