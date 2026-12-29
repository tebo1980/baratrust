import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  loadStoredCampaignReport,
  recordReportPdfExportFailureAudit,
} from '@/lib/bridge/operator-service';
import {
  BridgePdfRenderError,
  generateMerchantReportPdfBuffer,
  renderMerchantReportHtml,
} from '@/lib/bridge/report-pdf';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/bridge/reports/[reportId]/pdf?format=pdf|html
 * Serves an immutable HTML preview or full Letter-size Chromium PDF download from a stored
 * campaign report snapshot. Strictly enforces tenant isolation, blocks counter staff,
 * prevents merchants from viewing unapproved drafts, and NEVER silently falls back to
 * an abbreviated PDF when rendering fails.
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  req: Request,
  context: { params: { reportId: string } }
) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  if (!session) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  }

  const reportId = context.params.reportId?.trim() ?? '';
  if (!UUID_REGEX.test(reportId)) {
    return NextResponse.json({ error: 'Report not found or access denied.' }, { status: 404 });
  }

  const isAdmin = session.principal.isBaratrustAdmin;
  if (!isAdmin && !session.activeMerchantId) {
    return NextResponse.json(
      { error: 'Financial report access denied.', reason: 'no_active_membership' },
      { status: 403 }
    );
  }

  let report;
  try {
    report = await loadStoredCampaignReport(adapter, reportId, null);
  } catch (err) {
    console.error('[Bridge PDF report load error]', err);
    return NextResponse.json({ error: 'Failed to load campaign report.' }, { status: 500 });
  }

  if (!report) {
    return NextResponse.json({ error: 'Report not found or access denied.' }, { status: 404 });
  }

  // Enforce strict tenant isolation before revealing existence of another merchant's report
  if (
    !isAdmin &&
    !session.principal.memberships.some(
      (m) => m.isActive && m.merchantId === report.merchantId
    )
  ) {
    return NextResponse.json({ error: 'Report not found or access denied.' }, { status: 404 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: report.merchantId,
    targetLocationId:
      report.merchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined,
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Financial report access denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  if (report.status === 'draft' && authz.effectiveRole !== 'baratrust_admin') {
    return NextResponse.json(
      { error: 'Unapproved draft reports are restricted to BaraTrust operators.' },
      { status: 403 }
    );
  }

  const url = new URL(req.url);
  const format = url.searchParams.get('format') || 'pdf';

  if (format === 'html') {
    const html = renderMerchantReportHtml(report);
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  try {
    const { pdfBuffer } = await generateMerchantReportPdfBuffer(report);
    const safeSlug = report.frozenSnapshot.merchant.slug.replace(/[^a-z0-9-]/gi, '');
    const filename = `baratrust-bridge-${safeSlug}-v${report.versionNumber}-${report.status}.pdf`;

    return new Response(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    const renderErr =
      err instanceof BridgePdfRenderError
        ? err
        : new BridgePdfRenderError(
            'PDF_RENDER_FAILED',
            'Unable to render the approved PDF report right now.',
            'Your approved report snapshot remains intact. Please retry PDF export or open the HTML Preview.'
          );

    // Record a sanitized audit event (NO PII, NO filesystem paths, NO secrets)
    await recordReportPdfExportFailureAudit(adapter, {
      merchantId: report.merchantId,
      actorUserId: session.bridgeUserId,
      reportId: report.id,
      versionNumber: report.versionNumber,
      errorCode: renderErr.code,
    }).catch(() => {});

    console.error(
      `[Bridge PDF export failed] reportId=${report.id} version=${report.versionNumber} code=${renderErr.code}`
    );

    return NextResponse.json(
      {
        error: 'Unable to generate the complete PDF report right now.',
        code: renderErr.code,
        retryable: renderErr.retryable,
        snapshotPreserved: true,
        guidance: renderErr.actionableGuidance,
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
