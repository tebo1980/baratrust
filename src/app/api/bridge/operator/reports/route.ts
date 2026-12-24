import { NextResponse } from 'next/server';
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

export const dynamic = 'force-dynamic';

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

  try {
    const body = await req.json();
    const action = String(body?.action || 'create_draft');

    if (action === 'create_draft') {
      const draft = await createCampaignReportDraft(adapter, session.bridgeUserId, {
        merchantId: String(body.merchantId || ''),
        campaignId: String(body.campaignId || ''),
        reportingPeriodStartIso: body.reportingPeriodStartIso,
        reportingPeriodEndIso: body.reportingPeriodEndIso,
        assumptionsOverride: body.assumptionsOverride,
        operatorCommentary: body.operatorCommentary,
        isFictionalTestData: body.isFictionalTestData ?? true,
        now: resolveBridgeServerClock(req),
      });
      return NextResponse.json({ ok: true, report: draft }, { status: 201 });
    }

    if (action === 'edit_draft') {
      const updated = await updateDraftReportCommentary(adapter, session.bridgeUserId, {
        reportId: String(body.reportId || ''),
        operatorCommentary: body.operatorCommentary ?? {},
      });
      return NextResponse.json({ ok: true, ...updated });
    }

    if (action === 'approve') {
      const approved = await approveCampaignReport(
        adapter,
        session.bridgeUserId,
        String(body.reportId || ''),
        {
          approvedAt: resolveBridgeServerClock(req),
          reviewerDisplayName:
            typeof body.reviewerDisplayName === 'string' ? body.reviewerDisplayName : undefined,
        }
      );
      return NextResponse.json({ ok: true, report: approved });
    }

    return NextResponse.json({ error: `Unsupported report action: ${action}` }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Report action failed.';
    return NextResponse.json({ error: message }, { status: 400 });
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
  const reportId = url.searchParams.get('reportId');
  if (!reportId) {
    return NextResponse.json({ error: 'reportId query parameter required.' }, { status: 400 });
  }

  const report = await loadStoredCampaignReport(adapter, reportId, null);
  if (!report) {
    return NextResponse.json({ error: 'Report not found.' }, { status: 404 });
  }
  return NextResponse.json({ report });
}
