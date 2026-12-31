import fs from 'node:fs';
import {
  buildBreakEvenCeilingExplanation,
  formatMoneyCents,
} from '@/lib/bridge/financials';
import { formatPluralCount } from '@/lib/bridge/runtime-environment';
import type { MerchantDashboardAnalyticsPayload } from '@/lib/bridge/analytics-ledger';
import {
  formatBusinessObjectiveLabel,
  formatCampaignStatusLabel,
  formatLoyaltyModeLabel,
  type BiCampaignAssessment,
} from '@/lib/bridge/intelligence';

/**
 * BaraTrust Bridge — Human-Reviewed Merchant Report Snapshot & PDF Engine (Phase 3D.1)
 *
 * Guarantees:
 * - Approved reports freeze their exact ledger snapshot (`frozen_snapshot_json`),
 *   BI assessment (`bi_assessment_json`), locked financial assumptions, and reviewer identity
 *   so later transactions or assumption edits NEVER alter an already-approved report.
 * - ZERO SILENT PDF DEGRADATION: If headless Chromium rendering is unavailable or fails,
 *   `generateMerchantReportPdfBuffer` throws a structured `BridgePdfRenderError` with
 *   actionable operator instructions rather than silently returning a truncated fallback PDF.
 *   Approved database snapshots remain completely intact and retryable.
 * - Page 1 is designed as a standalone Executive Decision Summary for a busy small-business owner.
 * - Customer-facing HTML/PDF output contains ZERO raw database field names, debug tokens,
 *   or internal BaraTrust profitability metrics.
 *
 * Production Rendering Requirements:
 * - Local / self-hosted Node environments use local Chromium/Edge via `BRIDGE_PDF_CHROMIUM_PATH`
 *   or Playwright's managed Chromium binary.
 * - Serverless production deployments (e.g., Vercel) require a production-compatible Chromium
 *   runtime (`@sparticuz/chromium` + `playwright-core`) or a dedicated internal PDF rendering
 *   service. Never fall back to abbreviated text-only PDFs for approved merchant reports.
 */

export type BridgePdfRenderErrorCode =
  | 'CHROMIUM_UNAVAILABLE'
  | 'PDF_RENDER_FAILED'
  | 'PDF_CONTENT_INVALID';

export class BridgePdfRenderError extends Error {
  readonly code: BridgePdfRenderErrorCode;
  readonly retryable = true;
  readonly actionableGuidance: string;

  constructor(code: BridgePdfRenderErrorCode, message: string, actionableGuidance: string) {
    super(message);
    this.name = 'BridgePdfRenderError';
    this.code = code;
    this.actionableGuidance = actionableGuidance;
  }
}

export type BridgeReportApprovalKind = 'human_verified' | 'synthetic_test';

/**
 * Resolves a customer-facing reviewer/preparer display name while enforcing
 * authenticated attribution on real merchant reports and explicit synthetic
 * labeling on non-commercial staging/demo/QA reports.
 */
export function resolveCustomerFacingReviewerName(
  rawDisplayName: string | null | undefined,
  options: { isFictionalTestData: boolean; configuredDisplayName?: string | null }
): string | null {
  const raw = rawDisplayName?.trim() || '';
  const configured = options.configuredDisplayName?.trim() || '';

  if (!options.isFictionalTestData) {
    // Genuine merchant reports strictly attribute to the authenticated account identity
    // (never allowing arbitrary client-supplied reviewerDisplayName overrides).
    if (!raw) return null;
    if (
      /^baratrust local admin$/i.test(raw) ||
      /^local admin$/i.test(raw) ||
      /local test/i.test(raw)
    ) {
      return 'BaraTrust Review Team';
    }
    return raw;
  }

  // Synthetic / fictional test reports always carry explicit non-commercial test labeling.
  const base = configured || raw;
  if (!base) return null;
  if (
    /^baratrust local admin$/i.test(base) ||
    /^local admin$/i.test(base) ||
    /local test/i.test(base)
  ) {
    return 'BaraTrust Demo Review Team (Fictional Sample)';
  }
  if (/synthetic|fictional|demo|sample|qa/i.test(base)) {
    return base;
  }
  return `Synthetic Test Reviewer (${base})`;
}

export interface OperatorReportCommentary {
  executiveSummaryNote: string;
  customRecommendationsNote: string;
  merchantQuestionsNote: string;
  limitationsDisclosure: string;
  /** Optional customer-facing display name for report preparer. */
  preparedByDisplayName?: string;
  /** Optional customer-facing display name for synthetic test runs (ignored on real reports). */
  reviewerDisplayName?: string;
  /** Explicitly recorded when an operator confirms human review prior to approval. */
  humanReviewConfirmed?: boolean;
  /** Distinguishes genuine paying-merchant human approval from synthetic QA/staging approval. */
  approvalKind?: BridgeReportApprovalKind;
  /** Authenticated operator account display name captured server-side at approval time. */
  authenticatedReviewerName?: string;
}

export interface StoredBridgeCampaignReport {
  id: string;
  merchantId: string;
  campaignId: string;
  campaignLocationId?: string | null;
  versionNumber: number;
  status: 'draft' | 'approved' | 'superseded';
  reportingPeriodStartIso: string;
  reportingPeriodEndIso: string;
  isFictionalTestData: boolean;
  createdByName: string;
  approvedByName: string | null;
  approvedAtIso: string | null;
  approvalKind?: BridgeReportApprovalKind | null;
  humanReviewConfirmed?: boolean;
  createdAtIso: string;
  updatedAtIso: string;
  frozenSnapshot: MerchantDashboardAnalyticsPayload;
  biAssessment: BiCampaignAssessment;
  operatorCommentary: OperatorReportCommentary;
}

function esc(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDateShort(iso: string, timeZone = 'America/Kentucky/Louisville'): string {
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: timeZone || 'America/Kentucky/Louisville',
    });
  } catch {
    return iso;
  }
}

function formatExpenseSummaryLine(
  customerDiscountsCents: number,
  physicalFulfillmentCents: number,
  campaignFeeCents: number,
  additionalMerchantExpensesCents: number
): string {
  const parts: string[] = [];
  if (customerDiscountsCents > 0) {
    parts.push(`Discounts ${formatMoneyCents(customerDiscountsCents)}`);
  }
  parts.push(`Rewards ${formatMoneyCents(physicalFulfillmentCents)}`);
  parts.push(`Fee ${formatMoneyCents(campaignFeeCents)}`);
  parts.push(`Extra ${formatMoneyCents(additionalMerchantExpensesCents)}`);
  return parts.join(' + ');
}

/**
 * Renders a self-contained, print-optimized HTML document from an immutable report snapshot.
 * Page 1 serves as a standalone Executive Decision Summary; Pages 2–3 present supporting
 * verified evidence, reward performance, modeled scenarios, customer insights, and next steps.
 */
export function renderMerchantReportHtml(report: StoredBridgeCampaignReport): string {
  const snap = report.frozenSnapshot;
  const bi = report.biAssessment;
  const fin = snap.financials;
  const rec = fin.recorded;
  const active = fin.activeModel;
  const scenA = fin.scenarios.scenarioA;
  const scenB = fin.scenarios.scenarioB;
  const scenC = fin.scenarios.scenarioC;
  const structural = active.structuralBreakEvenAnalysis;
  const comm = report.operatorCommentary;
  const isInsufficient = !bi.sufficientEvidence;

  const objectiveLabel = formatBusinessObjectiveLabel(snap.scope.businessObjective);
  const statusLabel = formatCampaignStatusLabel(snap.scope.campaignStatus);
  const sameBrowserRepeatCount = snap.loyalty.sameBrowserRepeatRedemptionsCount ?? 0;
  const sameBrowserRepeatRevCents = snap.loyalty.sameBrowserRepeatRevenueCents ?? 0;
  const verifiedLinkedAvailable =
    snap.loyalty.verifiedLinkedRepeatTrackingAvailable ??
    (snap.loyalty.loyaltyMode !== 'none' || snap.loyalty.confirmedSubsequentVisitsCount > 0);
  const verifiedLinkedLine = verifiedLinkedAvailable
    ? `${snap.loyalty.confirmedSubsequentVisitsCount} visit${snap.loyalty.confirmedSubsequentVisitsCount === 1 ? '' : 's'} linked to an earlier campaign visit (${formatMoneyCents(snap.loyalty.confirmedSubsequentVisitsRevenueCents)} net sales).`
    : 'Unavailable (anonymous participation — no verified customer identity linkage enabled).';
  const sameBrowserCaveat =
    snap.loyalty.sameBrowserRepeatCaveatNote ||
    'Same-Browser Repeat Redemptions counts second and subsequent completed redemptions sharing an anonymous browser session. Shared devices, cleared browser storage, private browsing, or switching devices can affect this figure; it does not prove verified individual identity or incremental revenue.';

  const loyaltyModeLabel = formatLoyaltyModeLabel(snap.loyalty.loyaltyMode);
  const reportTimezone = snap.scope.businessTimezone || 'America/Kentucky/Louisville';

  const effectiveApprovalKind: BridgeReportApprovalKind | null =
    report.status === 'draft'
      ? null
      : report.isFictionalTestData
        ? 'synthetic_test'
        : report.approvalKind ?? comm.approvalKind ?? 'human_verified';

  const statusBadge =
    report.status === 'approved'
      ? effectiveApprovalKind === 'synthetic_test'
        ? '<span class="badge badge-synthetic-approved">SYNTHETIC TEST APPROVAL — NON-COMMERCIAL QA</span>'
        : '<span class="badge badge-approved">HUMAN-REVIEWED &amp; APPROVED</span>'
      : report.status === 'superseded'
        ? '<span class="badge badge-superseded">SUPERSEDED VERSION</span>'
        : '<span class="badge badge-draft">UNAPPROVED DRAFT — INTERNAL ONLY</span>';

  const verdictToneClass =
    bi.verdict === 'discontinue_or_redesign'
      ? 'verdict-danger'
      : bi.verdict === 'insufficient_evidence' || bi.verdict === 'pause_and_investigate'
        ? 'verdict-warn'
        : 'verdict-good';

  const fictionalBanner = report.isFictionalTestData
    ? `<div class="fictional-banner">FICTIONAL SAMPLE REPORT — Synthetic campaign records generated for evaluation only. Not real merchant sales or live client approval.</div>`
    : '';

  const expenseBreakdownLine = formatExpenseSummaryLine(
    active.customerBillDiscountsCents ?? 0,
    active.assumptions.physicalFulfillmentCostCents,
    active.assumptions.campaignFeeCents,
    active.assumptions.additionalMerchantExpensesCents
  );

  // Page 1 KPI #4 adapts clearly for Insufficient Evidence vs Structural Loss vs Normal Baseline
  let outcomeCardLabel = `Estimated Outcome (${active.assumptions.incrementalityPercent}% Add'l)*`;
  let outcomeCardValue = formatMoneyCents(active.estimatedCampaignProfitCents);
  let outcomeCardSub = `${active.estimatedRoiPercent !== null ? `${active.estimatedRoiPercent}% modeled return` : 'Return N/A'} · Break-even ${active.breakEvenIncrementalityPercent !== null ? `${active.breakEvenIncrementalityPercent}%` : 'N/A'}`;
  let outcomeCardTone = active.estimatedCampaignProfitCents >= 0 ? 'kpi-positive' : 'kpi-negative';

  if (isInsufficient) {
    outcomeCardLabel = 'Financial Verdict';
    outcomeCardValue = 'Too Early';
    outcomeCardSub = `${rec.completedTransactionCount} of ${bi.minimumRedemptionsForActionableReview} review-guideline visits · Scenarios on Page 2 are illustrative`;
    outcomeCardTone = 'kpi-warn';
  } else if (structural) {
    outcomeCardLabel = 'Ceiling at 100% New Sales*';
    outcomeCardValue = formatMoneyCents(structural.modeledProfitAt100PctCents);
    outcomeCardSub = `Cannot break even at current volume · 60% baseline: ${formatMoneyCents(scenB.estimatedCampaignProfitCents)}`;
    outcomeCardTone = 'kpi-negative';
  }

  const rewardRowsHtml =
    snap.inventory.rewards.length > 0
      ? snap.inventory.rewards
          .map(
            (r) => `
          <tr>
            <td><strong>${esc(r.title)}</strong><div class="sub">${r.isPriceDiscount ? 'Customer Bill Discount' : 'Complimentary Item'} · Min. purchase ${esc(formatMoneyCents(r.minSpendCents))}</div></td>
            <td class="num">${r.maxInventory}</td>
            <td class="num">${r.issuedCount}</td>
            <td class="num">${r.redeemedCount}</td>
            <td class="num">${r.remainingIssuanceCapacity}</td>
            <td class="num">${esc(formatMoneyCents(r.actualPhysicalFulfillmentCostCents))}</td>
            <td class="num">${esc(formatMoneyCents(r.actualCustomerDiscountCents))}</td>
            <td class="num">${esc(formatMoneyCents(r.associatedNetPaidRevenueCents))}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="8" class="empty">No reward definitions recorded for this reporting scope.</td></tr>';

  const eligibleLoyaltyLine =
    snap.loyalty.invitations === 0
      ? 'No loyalty invitations were presented during this period'
      : snap.loyalty.eligibleNonMembers > 0 && snap.loyalty.eligibleEnrollmentRatePercent !== null
        ? `<strong>${snap.loyalty.accepted} of ${snap.loyalty.eligibleNonMembers}</strong> eligible non-members enrolled (<strong>${snap.loyalty.eligibleEnrollmentRatePercent}%</strong>)`
        : `<strong>0 eligible non-members</strong> available to enroll (all invited guests were already existing members)`;

  const overallLoyaltyLine =
    snap.loyalty.invitations > 0 && snap.loyalty.overallInvitationConversionPercent !== null
      ? `<strong>${snap.loyalty.accepted} of ${snap.loyalty.invitations}</strong> total invitations resulted in enrollment (<strong>${snap.loyalty.overallInvitationConversionPercent}%</strong>)`
      : `0 invitations recorded (N/A)`;

  const mostImportantText =
    bi.mostImportantFinding ||
    bi.verifiedObservations[0]?.detail ||
    bi.verdictSummary;

  const primaryRecText =
    bi.primaryRecommendation ||
    bi.recommendedNextActions[0] ||
    bi.verdictSummary;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>BaraTrust Bridge Campaign Performance Report — ${esc(snap.merchant.businessName)}</title>
<style>
  @page {
    size: Letter;
    margin: 0.6in 0.5in 0.6in 0.5in;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif;
    color: #16231D;
    background: #FFFFFF;
    font-size: 9.9px;
    line-height: 1.41;
  }
  .fictional-banner {
    background: #FFFBEB;
    border: 1px solid #D97706;
    color: #78350F;
    font-weight: 700;
    font-size: 9.4px;
    padding: 6px 11px;
    border-radius: 6px;
    margin-bottom: 10px;
    text-align: center;
  }
  .header {
    background: #10251C;
    color: #F4F7F4;
    padding: 16px 20px;
    border-radius: 10px;
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
  }
  .brand { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.14em; color: #7BE0B8; font-weight: 700; }
  .header h1 { margin: 4px 0 5px; font-size: 20px; font-weight: 800; color: #FFFFFF; line-height: 1.2; }
  .header .meta { font-size: 10px; color: #D4E4DC; line-height: 1.45; }
  .header .meta strong { color: #FFFFFF; }
  .badge {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.05em;
    white-space: nowrap;
  }
  .badge-approved { background: #10B981; color: #052E16; }
  .badge-synthetic-approved { background: #FDE68A; color: #78350F; border: 1px solid #D97706; }
  .badge-draft { background: #F59E0B; color: #451A03; }
  .badge-superseded { background: #94A3B8; color: #0F172A; }

  .objective-strip {
    margin-top: 10px;
    padding: 8px 13px;
    background: #F4F8F6;
    border: 1px solid #D5E2DB;
    border-radius: 8px;
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: 10px;
    color: #264035;
  }
  .objective-strip strong { color: #10251C; }

  h2 {
    margin: 11px 0 5px;
    font-size: 12px;
    font-weight: 800;
    color: #10251C;
    border-bottom: 1.5px solid #D5E2DB;
    padding-bottom: 3px;
    break-after: avoid;
    page-break-after: avoid;
  }
  h3 {
    margin: 0 0 4px;
    font-size: 10.2px;
    font-weight: 800;
    color: #163A2C;
    break-after: avoid;
    page-break-after: avoid;
  }

  .verdict-box {
    border-left: 4px solid #143B2E;
    background: #F2F8F5;
    padding: 11px 14px;
    border-radius: 0 8px 8px 0;
    margin: 10px 0 12px;
    break-inside: avoid;
  }
  .verdict-box.verdict-danger { border-left-color: #B91C1C; background: #FEF2F2; }
  .verdict-box.verdict-warn { border-left-color: #B45309; background: #FFFBEB; }
  .verdict-box .v-eyebrow { font-size: 8.8px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #466055; }
  .verdict-box.verdict-danger .v-eyebrow { color: #991B1B; }
  .verdict-box.verdict-warn .v-eyebrow { color: #92400E; }
  .verdict-box strong { font-size: 13px; color: #10251C; display: block; margin: 2px 0 4px; }
  .verdict-box.verdict-danger strong { color: #7F1D1D; }
  .verdict-box.verdict-warn strong { color: #78350F; }

  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 9px;
    margin: 10px 0 13px;
    break-inside: avoid;
  }
  .kpi-card {
    border: 1px solid #D5E2DB;
    background: #F8FBF9;
    border-radius: 8px;
    padding: 10px 11px;
  }
  .kpi-card.kpi-positive { border-color: #86EFAC; background: #F0FDF4; }
  .kpi-card.kpi-negative { border-color: #FECACA; background: #FEF2F2; }
  .kpi-card.kpi-warn { border-color: #FDE68A; background: #FFFBEB; }
  .kpi-label { font-size: 8.6px; text-transform: uppercase; letter-spacing: 0.06em; color: #4C6358; font-weight: 800; }
  .kpi-val { font-size: 16.5px; font-weight: 800; color: #10251C; margin-top: 3px; }
  .kpi-card.kpi-negative .kpi-val { color: #991B1B; }
  .kpi-card.kpi-warn .kpi-val { color: #92400E; }
  .kpi-sub { font-size: 8.8px; color: #475E54; margin-top: 3px; line-height: 1.35; }

  .exec-brief-stack {
    display: flex;
    flex-direction: column;
    gap: 9px;
    margin-top: 10px;
  }
  .brief-card {
    border: 1px solid #D5E2DB;
    background: #FAFDFB;
    border-radius: 8px;
    padding: 10px 13px;
    break-inside: avoid;
  }
  .brief-card.brief-action {
    border-color: #143B2E;
    background: #F3F8F5;
  }
  .brief-label {
    font-size: 8.8px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #1F6B50;
    margin-bottom: 3px;
  }

  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .four-col { display: grid; grid-template-columns: repeat(4, 1fr); gap: 7px; }
  table { width: 100%; border-collapse: collapse; margin: 4px 0 9px; font-size: 9.3px; }
  th {
    background: #EDF4F0;
    color: #10251C;
    text-align: left;
    padding: 5px 7px;
    border-bottom: 1.5px solid #B7CCC1;
    font-weight: 800;
  }
  td { padding: 4.5px 7px; border-bottom: 1px solid #E5ECE8; vertical-align: top; }
  th.num, td.num { text-align: right; white-space: nowrap; }
  .sub { font-size: 8.3px; color: #556A60; margin-top: 1px; }
  .empty { text-align: center; color: #64748B; padding: 10px; }

  .tag-verified { display: inline-block; background: #DCFCE7; color: #166534; font-size: 7.8px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-right: 4px; vertical-align: middle; }
  .tag-modeled { display: inline-block; background: #FEF3C7; color: #92400E; font-size: 7.8px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-right: 4px; vertical-align: middle; }
  .tag-hyp { display: inline-block; background: #E0F2FE; color: #075985; font-size: 7.8px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-right: 4px; vertical-align: middle; }

  ul.clean { margin: 3px 0 5px; padding-left: 15px; }
  ul.clean li { margin-bottom: 3px; }
  .note-box {
    border: 1px solid #D5E2DB;
    background: #FAFDFB;
    padding: 8px 10px;
    border-radius: 7px;
    margin: 5px 0 8px;
    break-inside: avoid;
  }
  .structural-alert {
    border: 1px solid #FCA5A5;
    background: #FEF2F2;
    border-radius: 7px;
    padding: 8px 11px;
    margin: 6px 0 9px;
    break-inside: avoid;
  }
  .structural-alert h3 { color: #991B1B; margin-bottom: 3px; }
  .mini-stat {
    background: #FFFFFF;
    border: 1px solid #FECACA;
    border-radius: 6px;
    padding: 6px 7px;
    margin-top: 6px;
  }
  .mini-stat .ms-label { font-size: 7.8px; text-transform: uppercase; font-weight: 700; color: #7F1D1D; }
  .mini-stat .ms-val { font-size: 11.5px; font-weight: 800; color: #10251C; margin-top: 1px; }
  .mini-stat .ms-sub { font-size: 7.8px; color: #64748B; margin-top: 1px; }

  .insufficient-alert {
    border: 1px solid #FCD34D;
    background: #FFFBEB;
    border-radius: 7px;
    padding: 8px 11px;
    margin: 6px 0 9px;
    break-inside: avoid;
  }
  .insufficient-alert h3 { color: #92400E; margin-bottom: 3px; }

  .disclosure {
    margin-top: 7px;
    padding: 7px 10px;
    background: #F8FAFC;
    border: 1px solid #CBD5E1;
    border-radius: 6px;
    font-size: 8.5px;
    color: #475569;
    break-inside: avoid;
  }
  .footer-signoff {
    margin-top: 8px;
    padding: 8px 10px;
    border: 1px solid #CBD5E1;
    background: #F8FBF9;
    border-radius: 7px;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 5px 14px;
    font-size: 8.8px;
    color: #334155;
    break-inside: avoid;
  }
  .section-block { break-inside: avoid; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  .page-break-after { page-break-after: always; break-after: page; }
</style>
</head>
<body>
  <!-- ===================================================================== -->
  <!-- PAGE 1: STANDALONE EXECUTIVE DECISION SUMMARY                         -->
  <!-- ===================================================================== -->
  <div class="page-break-after">
    ${fictionalBanner}
    <div class="header">
      <div>
        <div class="brand">BaraTrust Bridge · Merchant Performance Report</div>
        <h1>${esc(snap.merchant.businessName)}</h1>
        <div class="meta">
          Campaign: <strong>${esc(snap.scope.campaignName)}</strong> · ${esc(statusLabel)}<br/>
          Reporting Period: <strong>${esc(fmtDateShort(report.reportingPeriodStartIso, reportTimezone))} – ${esc(fmtDateShort(report.reportingPeriodEndIso, reportTimezone))}</strong> · Report Version v${report.versionNumber}
        </div>
      </div>
      <div style="text-align:right">
        ${statusBadge}
        <div class="meta" style="margin-top:6px">
          Data Snapshot: ${esc(fmtDateShort(snap.generatedAtIso, reportTimezone))}<br/>
          ${report.approvedAtIso ? `Reviewed: ${esc(fmtDateShort(report.approvedAtIso, reportTimezone))}` : 'Pending Review'}
        </div>
      </div>
    </div>

    <div class="objective-strip">
      <div><strong>Campaign Objective:</strong> ${esc(objectiveLabel)}</div>
      <div><strong>Accounting Basis:</strong> Counterfactual pre-discount contribution (deducts 100% of discounts once)</div>
    </div>

    <div class="verdict-box ${verdictToneClass}">
      <div class="v-eyebrow">Overall Assessment</div>
      <strong>${esc(bi.verdictLabel)}</strong>
      <div>${esc(bi.verdictSummary)}</div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Verified Visits</div>
        <div class="kpi-val">${rec.completedTransactionCount}</div>
        <div class="kpi-sub">${rec.completedTransactionCount} of ${snap.funnel.rewardsIssued} claimed passes completed${snap.funnel.completedVisitRatePercent !== null && snap.funnel.completedVisitRatePercent !== undefined ? ` (${snap.funnel.completedVisitRatePercent}%)` : snap.funnel.redemptionRatePercent !== null ? ` (${snap.funnel.redemptionRatePercent}%)` : ''}${snap.funnel.rewardsRedeemed !== rec.completedTransactionCount ? ` · ${snap.funnel.rewardsRedeemed} scanned incl. voids/refunds` : ''}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Recorded Sales (Net Paid)</div>
        <div class="kpi-val">${esc(formatMoneyCents(rec.actualNetPaidCents))}</div>
        <div class="kpi-sub">${esc(formatMoneyCents(rec.preDiscountSubtotalCents))} subtotals − ${esc(formatMoneyCents(rec.customerBillDiscountsCents))} bill discounts</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Campaign Expenses</div>
        <div class="kpi-val">${esc(formatMoneyCents(active.totalCampaignCostCents))}</div>
        <div class="kpi-sub">${esc(expenseBreakdownLine)}</div>
      </div>
      <div class="kpi-card ${outcomeCardTone}">
        <div class="kpi-label">${esc(outcomeCardLabel)}</div>
        <div class="kpi-val">${esc(outcomeCardValue)}</div>
        <div class="kpi-sub">${esc(outcomeCardSub)}</div>
      </div>
    </div>

    <div class="exec-brief-stack">
      <div class="brief-card">
        <div class="brief-label">Most Important Finding</div>
        <div>${esc(mostImportantText)}</div>
      </div>

      <div class="brief-card">
        <div class="brief-label">Primary Recommendation</div>
        <div>${esc(primaryRecText)}</div>
        ${
          comm.executiveSummaryNote
            ? `<div style="margin-top:6px; padding-top:6px; border-top:1px solid #E2ECE6;"><strong>Reviewer Note:</strong> ${esc(comm.executiveSummaryNote)}</div>`
            : ''
        }
      </div>

      <div class="brief-card brief-action">
        <div class="brief-label">What You Should Do Next</div>
        <ul class="clean" style="margin-bottom:0;">
          ${bi.recommendedNextActions
            .slice(0, 3)
            .map((a) => `<li>${esc(a)}</li>`)
            .join('')}
        </ul>
      </div>
    </div>

    <div class="disclosure" style="margin-top:11px;">
      <strong>*How to Read Modeled Estimates:</strong> Sales recorded during reward redemptions are verified checkout records, not proof that every dollar was brand-new business. Modeled financial outcomes above assume a ${active.assumptions.contributionMarginPercent}% profit margin before reward costs and test different shares of genuinely additional sales on Page 2.
    </div>
  </div>

  <!-- ===================================================================== -->
  <!-- PAGE 2+: SUPPORTING EVIDENCE, FINANCIAL SCENARIOS & INSIGHTS          -->
  <!-- ===================================================================== -->
  <h2 style="margin-top:0;">1. Verified Activity &amp; Plain-English Expense Accounting</h2>
  <div class="two-col">
    <table>
      <thead><tr><th>Verified Activity (Recorded Visits)</th><th class="num">Result</th></tr></thead>
      <tbody>
        <tr><td>Campaign Page Views</td><td class="num">${snap.funnel.campaignViewsAvailable === false ? 'Unavailable' : snap.funnel.campaignViews}</td></tr>
        <tr><td>Estimated Unique Browser Sessions*</td><td class="num">${snap.funnel.uniqueParticipants}</td></tr>
        <tr><td>Rewards Claimed Online</td><td class="num">${snap.funnel.rewardsIssued}</td></tr>
        <tr><td>Verified In-Store Visits (Completed)</td><td class="num"><strong>${rec.completedTransactionCount}</strong></td></tr>
        <tr><td>Expired / Cancelled / Still Valid Passes</td><td class="num">${snap.funnel.rewardsExpired} / ${snap.funnel.rewardsCancelled} / ${snap.funnel.outstandingEligibleRewards}</td></tr>
        <tr><td>Voided / Refunded Checkouts</td><td class="num">${rec.voidedTransactionCount} / ${rec.refundedTransactionCount}</td></tr>
        <tr><td>Average Net Purchase per Visit</td><td class="num">${esc(formatMoneyCents(rec.averageQualifyingTransactionCents))}</td></tr>
        <tr><td>Average Party Size</td><td class="num">${rec.averagePartySize !== null ? rec.averagePartySize : 'N/A'}</td></tr>
      </tbody>
    </table>

    <table>
      <thead><tr><th>Sales &amp; Campaign Expenses (Counterfactual Model B)</th><th class="num">Amount</th></tr></thead>
      <tbody>
        <tr><td>Pre-Discount Order Subtotals (Gross Qualifying Sales)</td><td class="num">${esc(formatMoneyCents(rec.preDiscountSubtotalCents))}</td></tr>
        <tr><td>Customer Bill Discounts (Deducted Once in Model B)</td><td class="num">−${esc(formatMoneyCents(rec.customerBillDiscountsCents))}</td></tr>
        <tr><td><strong>Actual Customer Payments (Net-Paid Sales)</strong></td><td class="num"><strong>${esc(formatMoneyCents(rec.actualNetPaidCents))}</strong></td></tr>
        <tr><td>${active.assumptions.usesFulfillmentCostOverride ? `Reward Fulfillment Cost (What-If Override · Recorded: ${esc(formatMoneyCents(rec.recordedPhysicalFulfillmentCostCents))})` : 'Reward Fulfillment Cost (Physical Items)'}</td><td class="num">${esc(formatMoneyCents(active.assumptions.physicalFulfillmentCostCents))}</td></tr>
        <tr><td>BaraTrust Campaign Service Fee</td><td class="num">${esc(formatMoneyCents(active.assumptions.campaignFeeCents))}</td></tr>
        <tr><td>Additional Merchant Advertising &amp; Operating Expenses</td><td class="num">${esc(formatMoneyCents(active.assumptions.additionalMerchantExpensesCents))}</td></tr>
        <tr><td><strong>Total Promotional &amp; Campaign Cost (Discounts + Rewards + Fee + Extra)</strong></td><td class="num"><strong>${esc(formatMoneyCents(active.totalCampaignCostCents))}</strong></td></tr>
        <tr><td>Outstanding Pass Liability / Max Remaining Exposure</td><td class="num">${esc(formatMoneyCents(snap.inventory.outstandingPotentialLiabilityCents))} / ${esc(formatMoneyCents(snap.inventory.maxRemainingExposureCents))}</td></tr>
      </tbody>
    </table>
  </div>

  <h2>2. Reward Performance &amp; Remaining Inventory</h2>
  <table>
    <thead>
      <tr>
        <th>Reward Offered</th>
        <th class="num">Limit</th>
        <th class="num">Claimed</th>
        <th class="num">Redeemed</th>
        <th class="num">Left</th>
        <th class="num">Fulfillment Cost</th>
        <th class="num">Bill Discounts</th>
        <th class="num">Net Sales</th>
      </tr>
    </thead>
    <tbody>${rewardRowsHtml}</tbody>
  </table>

  <h2>3. Financial Scenarios &amp; Break-Even Analysis (${isInsufficient ? 'Illustrative Only' : 'Modeled Estimates'})</h2>
  ${
    isInsufficient
      ? `<div class="insufficient-alert">
          <h3>Why These Financial Scenarios Are Illustrative Only</h3>
          <div>Only <strong>${rec.completedTransactionCount} verified visit${rec.completedTransactionCount === 1 ? '' : 's'}</strong> ${rec.completedTransactionCount === 1 ? 'has' : 'have'} occurred so far — below BaraTrust's internal review guideline of <strong>${bi.minimumRedemptionsForActionableReview} verified redemptions</strong> (a practical directional checkpoint, not a claim of statistical certainty). The scenarios below are provided for transparency, not as a final profit or return judgment. <strong>Practical Reassessment Point:</strong> Review again after confirming signage/social reach and reaching at least ${bi.minimumRedemptionsForActionableReview} verified redemptions or 2–4 active weeks.</div>
        </div>`
      : ''
  }
  <table>
    <thead>
      <tr>
        <th>Assumed Share of Genuinely Additional Sales (${active.assumptions.contributionMarginPercent}% Margin)</th>
        <th class="num">Est. Add'l Sales</th>
        <th class="num">Est. Gross Profit</th>
        <th class="num">Total Expenses</th>
        <th class="num">Est. Net Result</th>
        <th class="num">Modeled Return</th>
        <th class="num">Break-Even Share</th>
      </tr>
    </thead>
    <tbody>
      ${[
        { label: 'Conservative (30% genuinely additional sales)', s: scenA },
        { label: 'Baseline (60% genuinely additional sales)', s: scenB },
        { label: 'Strong Lift (80% genuinely additional sales)', s: scenC },
      ]
        .map(
          ({ label, s }) => `<tr>
            <td><strong>${esc(label)}</strong></td>
            <td class="num">${esc(formatMoneyCents(s.estimatedIncrementalRevenueCents))}</td>
            <td class="num">${esc(formatMoneyCents(s.estimatedIncrementalContributionCents))}</td>
            <td class="num">${esc(formatMoneyCents(s.totalCampaignCostCents))}</td>
            <td class="num"><strong>${esc(formatMoneyCents(s.estimatedCampaignProfitCents))}</strong></td>
            <td class="num">${isInsufficient ? `${s.estimatedRoiPercent !== null ? `${s.estimatedRoiPercent}% (illustrative)` : 'N/A'}` : s.estimatedRoiPercent !== null ? `${s.estimatedRoiPercent}%` : 'N/A'}</td>
            <td class="num">${s.breakEvenIncrementalityPercent !== null ? (s.breakEvenIncrementalityPercent > 100 ? `>100% (${s.breakEvenIncrementalityPercent}%)` : `${s.breakEvenIncrementalityPercent}%`) : 'N/A'}</td>
          </tr>`
        )
        .join('')}
    </tbody>
  </table>

  ${
    structural && !isInsufficient
      ? `<div class="structural-alert">
          <h3>Break-Even Exceeds 100%: What Would Need to Change</h3>
          <div>Under current expenses (${esc(formatMoneyCents(active.totalCampaignCostCents))}: ${esc(formatMoneyCents(structural.fixedCampaignCostCents))} fixed + ${esc(formatMoneyCents(structural.variableCostPerVisitCents))}/visit promotional cost) and a ${active.assumptions.contributionMarginPercent}% pre-promo profit margin, recorded pre-discount qualifying sales (${esc(formatMoneyCents(rec.preDiscountSubtotalCents))}; ${esc(formatMoneyCents(rec.actualNetPaidCents))} net paid) cannot break even. <strong>${esc(buildBreakEvenCeilingExplanation(rec, active) || '')}</strong></div>
          <div class="four-col">
            <div class="mini-stat">
              <div class="ms-label">Pre-Discount Sales Gap</div>
              <div class="ms-val">+${esc(formatMoneyCents(structural.additionalQualifyingRevenueNeededAt100PctCents))}</div>
              <div class="ms-sub">Holding past reward cost fixed (+${esc(formatMoneyCents(structural.additionalRevenueNeededAtBaseline60PctCents))} at 60%)</div>
            </div>
            <div class="mini-stat">
              <div class="ms-label">Visits Needed (Var. Cost)</div>
              <div class="ms-val">${structural.estimatedVisitsRequiredAt100Pct !== null ? esc(formatPluralCount(structural.estimatedVisitsRequiredAt100Pct, 'visit')) : 'Unreachable'}</div>
              <div class="ms-sub">100%: ${structural.estimatedVisitsRequiredAt100Pct ?? 'N/A'} · 60%: ${structural.estimatedVisitsRequiredAtBaseline60Pct ?? 'N/A'} · 30%: ${structural.estimatedVisitsRequiredAtConservative30Pct ?? 'N/A'}</div>
            </div>
            <div class="mini-stat">
              <div class="ms-label">Avg. Pre-Discount Order</div>
              <div class="ms-val">${esc(formatMoneyCents(structural.requiredAvgTransactionAt100PctCents))}</div>
              <div class="ms-sub">At current ${esc(formatPluralCount(rec.completedTransactionCount, 'visit'))} (100% add'l)</div>
            </div>
            <div class="mini-stat">
              <div class="ms-label">Max Sustainable Cost</div>
              <div class="ms-val">${esc(formatMoneyCents(structural.maxSustainableCampaignCostAt100PctCents))}</div>
              <div class="ms-sub">At 100% add'l (${esc(formatMoneyCents(structural.maxSustainableCampaignCostAtBaseline60PctCents))} at 60%)</div>
            </div>
          </div>
          ${
            structural.volumeDependentBreakEven.at60Pct.unprofitableVolumeReason
              ? `<div style="margin-top:6px;font-size:8.6px;color:#7F1D1D;"><strong>Volume Warning:</strong> ${esc(structural.volumeDependentBreakEven.at60Pct.unprofitableVolumeReason)}</div>`
              : ''
          }
        </div>`
      : ''
  }

  <h2>4. Customer Mix, Repeat Visits &amp; Optional Loyalty</h2>
  <div class="two-col">
    <div class="note-box">
      <h3>Customer Mix &amp; Repeat Redemptions</h3>
      <ul class="clean" style="margin-bottom:0;">
        <li><strong>Staff-classified checkouts:</strong> ${rec.newCustomerCount} new · ${rec.returningCustomerCount} returning (${esc(formatMoneyCents(rec.returningCustomerRevenueCents))} net sales) · ${rec.unknownCustomerCount} not classified</li>
        <li><strong>Same-Browser Repeat Redemptions (Anonymous):</strong> ${sameBrowserRepeatCount} repeat redemption${sameBrowserRepeatCount === 1 ? '' : 's'} (${esc(formatMoneyCents(sameBrowserRepeatRevCents))} associated net sales). <em>Reflects same-browser session continuity only — does not prove individual identity or incremental revenue.</em></li>
        <li><strong>Verified linked repeat visits:</strong> ${esc(verifiedLinkedLine)}</li>
      </ul>
    </div>
    <div class="note-box">
      <h3>Optional Loyalty (${esc(loyaltyModeLabel)})</h3>
      <ul class="clean" style="margin-bottom:0;">
        <li><strong>Eligible non-member sign-up rate:</strong> ${eligibleLoyaltyLine}</li>
        <li><strong>Overall invitation conversion:</strong> ${overallLoyaltyLine}</li>
        <li>${esc(formatPluralCount(snap.loyalty.declined, 'guest'))} declined while keeping their reward; ${snap.loyalty.existingMembers} ${snap.loyalty.existingMembers === 1 ? 'was already a member' : 'were already members'}. First-time enrollments are never counted as returning visits.</li>
      </ul>
    </div>
  </div>

  <h2>5. Supporting Evidence, Hypotheses &amp; Action Plan</h2>
  <div class="note-box">
    <h3>Verified Observations</h3>
    <ul class="clean" style="margin-bottom:0;">
      ${bi.verifiedObservations
        .map(
          (f) =>
            `<li><span class="tag-verified">VERIFIED</span><strong>${esc(f.title)}:</strong> ${esc(f.detail)}</li>`
        )
        .join('')}
    </ul>
  </div>

  ${
    bi.potentialOpportunities.length > 0
      ? `<div class="note-box">
          <h3>Opportunities &amp; Testable Hypotheses (Require Owner Verification)</h3>
          <ul class="clean" style="margin-bottom:0;">
            ${bi.potentialOpportunities
              .map(
                (f) =>
                  `<li><span class="${f.evidenceStatus === 'verified_observation' ? 'tag-verified' : 'tag-hyp'}">${f.evidenceStatus === 'verified_observation' ? 'OBSERVED' : 'HYPOTHESIS'}</span><strong>${esc(f.title)}:</strong> ${esc(f.detail)}</li>`
              )
              .join('')}
          </ul>
        </div>`
      : ''
  }

  <div class="two-col">
    <div class="note-box">
      <h3>Questions to Check Against Your Register</h3>
      <ul class="clean" style="margin-bottom:0;">${bi.questionsForMerchant.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>
      ${comm.merchantQuestionsNote ? `<p style="margin:6px 0 0;"><strong>Additional Reviewer Questions:</strong> ${esc(comm.merchantQuestionsNote)}</p>` : ''}
    </div>
    <div class="note-box">
      <h3>When to Repeat vs. Modify or Stop</h3>
      <ul class="clean" style="margin-bottom:4px;">
        ${bi.conditionsForRepeating.map((c) => `<li><strong>Repeat if:</strong> ${esc(c)}</li>`).join('')}
        ${bi.conditionsForModifyingOrDiscontinuing.map((c) => `<li><strong>Stop / Redesign if:</strong> ${esc(c)}</li>`).join('')}
      </ul>
      ${comm.customRecommendationsNote ? `<p style="margin:6px 0 0;"><strong>Reviewer Note:</strong> ${esc(comm.customRecommendationsNote)}</p>` : ''}
    </div>
  </div>

  <div class="disclosure">
    <strong>Plain-English Definitions &amp; Disclosures:</strong>
    <em>Actual customer payments (net-paid sales)</em> equal pre-discount order subtotals minus customer bill discounts.
    <em>Counterfactual Modeled Profit (Model B)</em> applies the assumed pre-promotion profit margin to estimated incremental pre-discount sales and deducts 100% of customer bill discounts once (explicitly accounting for both incremental-visit discounts and displaced full-price revenue on non-incremental visits — never double-counted) alongside physical reward fulfillment costs and campaign fees.
    ${esc(snap.funnel.uniqueParticipantsLimitationNote)}
    ${esc(sameBrowserCaveat)}
    ${comm.limitationsDisclosure ? ` ${esc(comm.limitationsDisclosure)}` : ''}
  </div>

  <div class="footer-signoff">
    <div><strong>Prepared By:</strong> ${esc(report.createdByName)}</div>
    <div><strong>${effectiveApprovalKind === 'synthetic_test' ? 'Synthetic Approval Status' : 'Human Review Status'}:</strong> ${
      report.approvedByName
        ? effectiveApprovalKind === 'synthetic_test'
          ? `Synthetic test approval recorded by ${esc(report.approvedByName)} on ${esc(fmtDateShort(report.approvedAtIso || report.updatedAtIso, reportTimezone))} (Non-commercial QA — not a real merchant human sign-off)`
          : `Human-reviewed and approved by ${esc(report.approvedByName)} on ${esc(fmtDateShort(report.approvedAtIso || report.updatedAtIso, reportTimezone))}`
        : 'Draft — Pending Intentional BaraTrust Human Review Approval'
    }</div>
    <div><strong>Locked Modeling Assumptions:</strong> ${active.assumptions.incrementalityPercent}% assumed additional sales · ${active.assumptions.contributionMarginPercent}% profit margin · ${esc(formatMoneyCents(active.assumptions.campaignFeeCents))} campaign fee${active.assumptions.usesFulfillmentCostOverride ? ` · ${esc(formatMoneyCents(active.assumptions.physicalFulfillmentCostCents))} fulfillment cost override` : ''}</div>
    <div><strong>Traceability:</strong> Report v${report.versionNumber} · Period ${esc(fmtDateShort(report.reportingPeriodStartIso, reportTimezone))} – ${esc(fmtDateShort(report.reportingPeriodEndIso, reportTimezone))}</div>
  </div>
</body>
</html>`;
}

const WINDOWS_EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

function findLocalChromiumExecutable(): string | undefined {
  if (process.env.BRIDGE_PDF_CHROMIUM_PATH && fs.existsSync(process.env.BRIDGE_PDF_CHROMIUM_PATH)) {
    return process.env.BRIDGE_PDF_CHROMIUM_PATH;
  }
  for (const candidate of WINDOWS_EDGE_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function resolveServerlessChromiumLaunchOptions(
  executablePathOverride?: string
): Promise<{ executablePath?: string; args?: string[] }> {
  if (executablePathOverride) {
    return { executablePath: executablePathOverride };
  }
  const localPath = findLocalChromiumExecutable();
  if (localPath) {
    return { executablePath: localPath };
  }
  // Support @sparticuz/chromium on Vercel Node.js serverless runtimes
  try {
    const sparticuz = await import('@sparticuz/chromium');
    const api = sparticuz.default ?? sparticuz;
    if (typeof api.executablePath === 'function') {
      const execPath = await api.executablePath();
      if (execPath) {
        const baseArgs = Array.isArray(api.args) ? api.args : [];
        return {
          executablePath: execPath,
          args: Array.from(new Set([...baseArgs, '--no-sandbox', '--disable-setuid-sandbox'])),
        };
      }
    }
  } catch {
    // @sparticuz/chromium unavailable in local dev; Playwright's bundled Chromium will be attempted
  }
  return {};
}

export interface GenerateMerchantPdfOptions {
  /** Override Chromium executable path (pass `null` in tests to simulate Chromium unavailability). */
  executablePathOverride?: string | null;
  /** Intentional test hook to verify error propagation without silent fallback. */
  simulateRenderFailure?: string;
}

/**
 * Renders the complete formatted merchant report HTML into a Letter-size PDF buffer with
 * consistent running headers and page-numbered footers using headless Chromium.
 *
 * NEVER silently degrades to an abbreviated text-only PDF. Any browser launch or render failure
 * throws `BridgePdfRenderError` so operators see an actionable error while the approved snapshot
 * stays safely intact for retry.
 */
export async function generateMerchantReportPdfBuffer(
  report: StoredBridgeCampaignReport,
  options?: GenerateMerchantPdfOptions
): Promise<{ pdfBuffer: Buffer; renderer: 'chromium_pdf' }> {
  if (options?.simulateRenderFailure) {
    throw new BridgePdfRenderError(
      'PDF_RENDER_FAILED',
      `PDF rendering interrupted: ${options.simulateRenderFailure}`,
      'The approved report snapshot is safely preserved. Retry PDF export once the rendering service is available, or open the HTML Preview in your browser.'
    );
  }

  if (options?.executablePathOverride === null) {
    throw new BridgePdfRenderError(
      'CHROMIUM_UNAVAILABLE',
      'Headless Chromium PDF renderer is unavailable in this environment.',
      'Configure BRIDGE_PDF_CHROMIUM_PATH (or install a production Chromium runtime such as @sparticuz/chromium) and retry exporting this approved report. The approved report snapshot remains intact.'
    );
  }

  const html = renderMerchantReportHtml(report);
  const merchantHeader = esc(report.frozenSnapshot.merchant.businessName);
  const campaignHeader = esc(report.frozenSnapshot.scope.campaignName);
  const fictionalTag = report.isFictionalTestData ? 'Fictional Sample Data · ' : '';

  const headerTemplate = `<div style="width:100%;font-family:'Segoe UI',Arial,sans-serif;font-size:8px;color:#5A6F64;padding:0 0.55in;display:flex;justify-content:space-between;border-bottom:0.5px solid #D9E4DE;padding-bottom:4px;">
    <span><strong>BaraTrust Bridge</strong> · ${merchantHeader} — ${campaignHeader}</span>
    <span>Report v${report.versionNumber} (${report.status.toUpperCase()})</span>
  </div>`;

  const footerTemplate = `<div style="width:100%;font-family:'Segoe UI',Arial,sans-serif;font-size:8px;color:#5A6F64;padding:0 0.55in;display:flex;justify-content:space-between;border-top:0.5px solid #D9E4DE;padding-top:4px;">
    <span>${fictionalTag}Confidential Merchant Performance Report · BaraTrust Bridge</span>
    <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
  </div>`;

  let browser: Awaited<ReturnType<(typeof import('playwright'))['chromium']['launch']>> | null =
    null;
  try {
    const pw = await import('playwright');
    const launchOpts = await resolveServerlessChromiumLaunchOptions(
      options?.executablePathOverride ?? undefined
    );

    try {
      browser = await pw.chromium.launch({
        ...(launchOpts.executablePath ? { executablePath: launchOpts.executablePath } : {}),
        ...(launchOpts.args && launchOpts.args.length > 0 ? { args: launchOpts.args } : {}),
        headless: true,
      });
    } catch (launchErr) {
      throw new BridgePdfRenderError(
        'CHROMIUM_UNAVAILABLE',
        `Unable to launch Chromium PDF renderer: ${launchErr instanceof Error ? launchErr.message : 'browser binary unavailable'}`,
        'Verify that Chromium/Edge is installed or configure BRIDGE_PDF_CHROMIUM_PATH / production Chromium runtime, then retry PDF export. Your approved report snapshot is unaffected.'
      );
    }

    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const raw = await page.pdf({
      format: 'Letter',
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate,
      footerTemplate,
      margin: { top: '0.58in', right: '0.46in', bottom: '0.58in', left: '0.46in' },
    });

    const pdfBuffer = Buffer.from(raw);
    if (pdfBuffer.byteLength < 1024 || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new BridgePdfRenderError(
        'PDF_CONTENT_INVALID',
        'PDF renderer returned an incomplete or malformed PDF payload.',
        'Retry PDF export. The approved report snapshot remains intact in the database.'
      );
    }

    return { pdfBuffer, renderer: 'chromium_pdf' };
  } catch (err) {
    if (err instanceof BridgePdfRenderError) throw err;
    throw new BridgePdfRenderError(
      'PDF_RENDER_FAILED',
      `PDF rendering failed unexpectedly: ${err instanceof Error ? err.message : 'unknown render error'}`,
      'The approved report snapshot remains intact. Please retry PDF export or check Chromium runtime logs.'
    );
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
