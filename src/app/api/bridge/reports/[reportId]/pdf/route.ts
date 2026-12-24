import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { loadStoredCampaignReport } from '@/lib/bridge/operator-service';
import {
  generateMerchantReportPdfBuffer,
  renderMerchantReportHtml,
} from '@/lib/bridge/report-pdf';

export const dynamic = 'force-dynamic';

/**
 * GET /api/bridge/reports/[reportId]/pdf?format=pdf|html
 * Serves an immutable HTML preview or real Letter-size PDF download from a stored
 * campaign report snapshot. Strictly enforces tenant isolation, blocks counter staff,
 * and prevents merchants from viewing unapproved drafts.
 */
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

  const reportId = context.params.reportId;
  const isAdmin = session.principal.isBaratrustAdmin;
  const report = await loadStoredCampaignReport(
    adapter,
    reportId,
    isAdmin ? null : session.activeMerchantId
  );

  if (!report) {
    return NextResponse.json({ error: 'Report not found or access denied.' }, { status: 404 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'report:view_financials',
    targetMerchantId: report.merchantId,
    targetLocationId: session.activeLocationId ?? undefined,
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
}
