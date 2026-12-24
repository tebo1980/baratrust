import fs from 'node:fs';
import { formatMoneyCents } from '@/lib/bridge/financials';
import type { MerchantDashboardAnalyticsPayload } from '@/lib/bridge/analytics-ledger';
import type { BiCampaignAssessment } from '@/lib/bridge/intelligence';

/**
 * BaraTrust Bridge — Human-Reviewed Merchant Report Snapshot & PDF Engine (Phase 3D)
 *
 * Guarantees:
 * - Approved reports freeze their exact ledger snapshot (`frozen_snapshot_json`) and
 *   BI assessment (`bi_assessment_json`) so later transactions or assumption edits NEVER
 *   alter an already-approved historical report!
 * - Subsequent corrections create a new version (`version_number + 1`) and mark the prior
 *   approved report as `superseded` while preserving its complete snapshot.
 * - Strictly excludes internal BaraTrust profitability / labor metrics from merchant reports.
 * - Clearly watermarks Draft reports and Fictional Test Data.
 */

export interface OperatorReportCommentary {
  executiveSummaryNote: string;
  customRecommendationsNote: string;
  merchantQuestionsNote: string;
  limitationsDisclosure: string;
}

export interface StoredBridgeCampaignReport {
  id: string;
  merchantId: string;
  campaignId: string;
  versionNumber: number;
  status: 'draft' | 'approved' | 'superseded';
  reportingPeriodStartIso: string;
  reportingPeriodEndIso: string;
  isFictionalTestData: boolean;
  createdByName: string;
  approvedByName: string | null;
  approvedAtIso: string | null;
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

function fmtDateShort(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso;
  }
}

/**
 * Renders a self-contained, print-optimized HTML document from an immutable report snapshot.
 * Used identically for the in-app HTML Preview AND headless Chromium PDF export.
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
  const comm = report.operatorCommentary;

  const statusBadge =
    report.status === 'approved'
      ? '<span class="badge badge-approved">HUMAN-REVIEWED &amp; APPROVED</span>'
      : report.status === 'superseded'
        ? '<span class="badge badge-superseded">SUPERSEDED HISTORICAL VERSION</span>'
        : '<span class="badge badge-draft">UNAPPROVED DRAFT — NOT FOR DISTRIBUTION</span>';

  const fictionalBanner = report.isFictionalTestData
    ? `<div class="fictional-banner">FICTIONAL DEMONSTRATION &amp; TEST DATA — Synthetic local campaign records for evaluation only. Not real merchant financial results.</div>`
    : '';

  const rewardRowsHtml =
    snap.inventory.rewards.length > 0
      ? snap.inventory.rewards
          .map(
            (r) => `
          <tr>
            <td><strong>${esc(r.title)}</strong><div class="sub">${r.isPriceDiscount ? 'Bill Discount' : 'Physical Reward'} · Min spend ${esc(formatMoneyCents(r.minSpendCents))}</div></td>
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

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>BaraTrust Bridge Campaign Performance Report — ${esc(snap.merchant.businessName)}</title>
<style>
  @page { size: Letter; margin: 0.55in 0.6in 0.6in 0.6in; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif;
    color: #16231D;
    background: #FFFFFF;
    font-size: 11px;
    line-height: 1.48;
  }
  .fictional-banner {
    background: #FEF3C7;
    border: 1px solid #D97706;
    color: #78350F;
    font-weight: 700;
    font-size: 10px;
    padding: 7px 12px;
    border-radius: 6px;
    margin-bottom: 12px;
    text-align: center;
    letter-spacing: 0.02em;
  }
  .header {
    background: #10251C;
    color: #F4F7F4;
    padding: 18px 20px;
    border-radius: 10px;
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
  }
  .brand { font-size: 10px; text-transform: uppercase; letter-spacing: 0.14em; color: #7BE0B8; font-weight: 700; }
  .header h1 { margin: 4px 0 4px; font-size: 20px; font-weight: 800; color: #FFFFFF; }
  .header .meta { font-size: 10.5px; color: #D4E4DC; }
  .badge {
    display: inline-block;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.05em;
    white-space: nowrap;
  }
  .badge-approved { background: #10B981; color: #052E16; }
  .badge-draft { background: #F59E0B; color: #451A03; }
  .badge-superseded { background: #94A3B8; color: #0F172A; }
  h2 {
    margin: 18px 0 8px;
    font-size: 13.5px;
    color: #10251C;
    border-bottom: 2px solid #D5E2DB;
    padding-bottom: 4px;
    page-break-after: avoid;
  }
  h3 { margin: 10px 0 4px; font-size: 11.5px; color: #163A2C; page-break-after: avoid; }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 9px;
    margin: 10px 0 14px;
  }
  .kpi-card {
    border: 1px solid #D5E2DB;
    background: #F8FBF9;
    border-radius: 8px;
    padding: 10px 11px;
  }
  .kpi-label { font-size: 9px; text-transform: uppercase; letter-spacing: 0.06em; color: #4C6358; font-weight: 700; }
  .kpi-val { font-size: 16px; font-weight: 800; color: #10251C; margin-top: 3px; }
  .kpi-sub { font-size: 9px; color: #52685D; margin-top: 2px; }
  .verdict-box {
    border-left: 4px solid #143B2E;
    background: #F3F8F5;
    padding: 11px 14px;
    border-radius: 0 8px 8px 0;
    margin: 8px 0 12px;
  }
  .verdict-box strong { font-size: 12px; color: #10251C; display: block; margin-bottom: 3px; }
  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 12px; font-size: 10px; }
  th {
    background: #EDF4F0;
    color: #10251C;
    text-align: left;
    padding: 6px 8px;
    border-bottom: 1.5px solid #B7CCC1;
    font-weight: 700;
  }
  td { padding: 6px 8px; border-bottom: 1px solid #E5ECE8; vertical-align: top; }
  th.num, td.num { text-align: right; white-space: nowrap; }
  .sub { font-size: 9px; color: #5C7066; }
  .empty { text-align: center; color: #64748B; padding: 14px; }
  .tag-verified { display: inline-block; background: #DCFCE7; color: #166534; font-size: 8.5px; font-weight: 700; padding: 1px 6px; border-radius: 4px; margin-right: 4px; }
  .tag-modeled { display: inline-block; background: #FEF3C7; color: #92400E; font-size: 8.5px; font-weight: 700; padding: 1px 6px; border-radius: 4px; margin-right: 4px; }
  .tag-hyp { display: inline-block; background: #E0F2FE; color: #075985; font-size: 8.5px; font-weight: 700; padding: 1px 6px; border-radius: 4px; margin-right: 4px; }
  ul.clean { margin: 4px 0 10px; padding-left: 16px; }
  ul.clean li { margin-bottom: 5px; }
  .note-box {
    border: 1px solid #D5E2DB;
    background: #FAFDFB;
    padding: 10px 12px;
    border-radius: 8px;
    margin: 8px 0;
  }
  .disclosure {
    margin-top: 14px;
    padding: 9px 11px;
    background: #F8FAFC;
    border: 1px solid #CBD5E1;
    border-radius: 6px;
    font-size: 9.2px;
    color: #475569;
  }
  tr, .note-box, .verdict-box, .kpi-grid { break-inside: avoid; page-break-inside: avoid; }
  .footer-signoff {
    margin-top: 16px;
    padding-top: 10px;
    border-top: 1px solid #CBD5E1;
    display: flex;
    justify-content: space-between;
    font-size: 9.5px;
    color: #475569;
  }
  .page-break { page-break-before: always; }
</style>
</head>
<body>
  ${fictionalBanner}
  <div class="header">
    <div>
      <div class="brand">BaraTrust Bridge · Campaign Performance Report</div>
      <h1>${esc(snap.merchant.businessName)}</h1>
      <div class="meta">
        Campaign: <strong>${esc(snap.scope.campaignName)}</strong> (${esc(snap.scope.campaignStatus)})<br/>
        Reporting Period: ${esc(fmtDateShort(report.reportingPeriodStartIso))} – ${esc(fmtDateShort(report.reportingPeriodEndIso))} · Report Version v${report.versionNumber}
      </div>
    </div>
    <div style="text-align:right">
      ${statusBadge}
      <div class="meta" style="margin-top:6px">Snapshot Locked: ${esc(fmtDateShort(snap.generatedAtIso))}</div>
    </div>
  </div>

  <h2>1. Executive Summary</h2>
  <div class="verdict-box">
    <strong>Assessment Verdict: ${esc(bi.verdictLabel)}</strong>
    <div>${esc(bi.verdictSummary)}</div>
  </div>
  ${
    comm.executiveSummaryNote
      ? `<div class="note-box"><strong>BaraTrust Operator Commentary:</strong> ${esc(comm.executiveSummaryNote)}</div>`
      : ''
  }

  <div class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">Rewards Issued / Redeemed</div>
      <div class="kpi-val">${snap.funnel.rewardsIssued} / ${snap.funnel.rewardsRedeemed}</div>
      <div class="kpi-sub">${snap.funnel.redemptionRatePercent !== null ? `${snap.funnel.redemptionRatePercent}% redemption rate` : 'No issuances yet'}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Associated Net-Paid Revenue</div>
      <div class="kpi-val">${esc(formatMoneyCents(rec.associatedTransactionRevenueCents))}</div>
      <div class="kpi-sub">Pre-discount ${esc(formatMoneyCents(rec.preDiscountSubtotalCents))} − ${esc(formatMoneyCents(rec.customerBillDiscountsCents))} discounts</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Modeled Campaign Cost</div>
      <div class="kpi-val">${esc(formatMoneyCents(active.totalCampaignCostCents))}</div>
      <div class="kpi-sub">Fulfillment ${esc(formatMoneyCents(active.assumptions.physicalFulfillmentCostCents))} + Fee ${esc(formatMoneyCents(active.assumptions.campaignFeeCents))}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Modeled Profit (${active.assumptions.incrementalityPercent}% Inc.)*</div>
      <div class="kpi-val">${esc(formatMoneyCents(active.estimatedCampaignProfitCents))}</div>
      <div class="kpi-sub">${active.estimatedRoiPercent !== null ? `${active.estimatedRoiPercent}% est. ROI` : 'ROI N/A'} · Modeled estimate</div>
    </div>
  </div>

  <h2>2. Participation Funnel &amp; Verified Transaction Ledger</h2>
  <div class="two-col">
    <table>
      <thead><tr><th>Observed Activity (Verified DB Records)</th><th class="num">Value</th></tr></thead>
      <tbody>
        <tr><td>Campaign Views</td><td class="num">${snap.funnel.campaignViews}</td></tr>
        <tr><td>Estimated Unique Browser Sessions*</td><td class="num">${snap.funnel.uniqueParticipants}</td></tr>
        <tr><td>Rewards Issued</td><td class="num">${snap.funnel.rewardsIssued}</td></tr>
        <tr><td>Verified Redemptions (Completed Visits)</td><td class="num">${rec.completedTransactionCount}</td></tr>
        <tr><td>Expired / Cancelled / Outstanding Eligible</td><td class="num">${snap.funnel.rewardsExpired} / ${snap.funnel.rewardsCancelled} / ${snap.funnel.outstandingEligibleRewards}</td></tr>
        <tr><td>Voided / Refunded Transactions</td><td class="num">${rec.voidedTransactionCount} / ${rec.refundedTransactionCount}</td></tr>
        <tr><td>Average Qualifying Transaction (Net Paid)</td><td class="num">${esc(formatMoneyCents(rec.averageQualifyingTransactionCents))}</td></tr>
        <tr><td>Average Party Size</td><td class="num">${rec.averagePartySize !== null ? rec.averagePartySize : 'N/A'}</td></tr>
      </tbody>
    </table>

    <table>
      <thead><tr><th>Strict Net-Paid Accounting &amp; Expenses</th><th class="num">Amount</th></tr></thead>
      <tbody>
        <tr><td>Pre-Discount Qualifying Subtotals</td><td class="num">${esc(formatMoneyCents(rec.preDiscountSubtotalCents))}</td></tr>
        <tr><td>Customer Bill Discounts (Shown Separately)</td><td class="num">−${esc(formatMoneyCents(rec.customerBillDiscountsCents))}</td></tr>
        <tr><td><strong>Associated Net-Paid Transaction Revenue</strong></td><td class="num"><strong>${esc(formatMoneyCents(rec.actualNetPaidCents))}</strong></td></tr>
        <tr><td>Physical Reward Fulfillment COGS (Completed + Incurred Refunds)</td><td class="num">${esc(formatMoneyCents(rec.recordedPhysicalFulfillmentCostCents))}</td></tr>
        <tr><td>BaraTrust Campaign Service Fee</td><td class="num">${esc(formatMoneyCents(active.assumptions.campaignFeeCents))}</td></tr>
        <tr><td>Additional Merchant Operating / Ad Expenses</td><td class="num">${esc(formatMoneyCents(active.assumptions.additionalMerchantExpensesCents))}</td></tr>
        <tr><td><strong>Total Campaign Cost</strong></td><td class="num"><strong>${esc(formatMoneyCents(active.totalCampaignCostCents))}</strong></td></tr>
        <tr><td>Outstanding Potential Liability / Max Remaining Exposure</td><td class="num">${esc(formatMoneyCents(snap.inventory.outstandingPotentialLiabilityCents))} / ${esc(formatMoneyCents(snap.inventory.maxRemainingExposureCents))}</td></tr>
      </tbody>
    </table>
  </div>

  <h2>3. Reward Performance &amp; Inventory</h2>
  <table>
    <thead>
      <tr>
        <th>Reward</th>
        <th class="num">Cap</th>
        <th class="num">Issued</th>
        <th class="num">Redeemed</th>
        <th class="num">Remaining</th>
        <th class="num">Physical COGS</th>
        <th class="num">Bill Discounts</th>
        <th class="num">Net-Paid Rev.</th>
      </tr>
    </thead>
    <tbody>${rewardRowsHtml}</tbody>
  </table>

  <h2>4. Modeled Profitability Scenarios &amp; Break-Even Analysis (Assumed Estimates)</h2>
  <table>
    <thead>
      <tr>
        <th>Scenario (Assumed Incrementality · ${active.assumptions.contributionMarginPercent}% Margin)</th>
        <th class="num">Est. Incremental Rev.</th>
        <th class="num">Est. Contribution</th>
        <th class="num">Total Campaign Cost</th>
        <th class="num">Est. Profit / Loss</th>
        <th class="num">Est. ROI</th>
        <th class="num">Break-Even Inc. %</th>
      </tr>
    </thead>
    <tbody>
      ${[scenA, scenB, scenC]
        .map(
          (s) => `<tr>
            <td><strong>${esc(s.scenarioLabel)}</strong></td>
            <td class="num">${esc(formatMoneyCents(s.estimatedIncrementalRevenueCents))}</td>
            <td class="num">${esc(formatMoneyCents(s.estimatedIncrementalContributionCents))}</td>
            <td class="num">${esc(formatMoneyCents(s.totalCampaignCostCents))}</td>
            <td class="num"><strong>${esc(formatMoneyCents(s.estimatedCampaignProfitCents))}</strong></td>
            <td class="num">${s.estimatedRoiPercent !== null ? `${s.estimatedRoiPercent}%` : 'N/A'}</td>
            <td class="num">${s.breakEvenIncrementalityPercent !== null ? `${s.breakEvenIncrementalityPercent}%` : 'N/A'}</td>
          </tr>`
        )
        .join('')}
    </tbody>
  </table>

  <h2>5. Customer Mix, Loyalty &amp; Repeat Visits</h2>
  <div class="two-col">
    <div class="note-box">
      <h3>Customer Mix (Observed)</h3>
      <ul class="clean">
        <li>New visitors: <strong>${rec.newCustomerCount}</strong> · Returning visitors: <strong>${rec.returningCustomerCount}</strong> (${esc(formatMoneyCents(rec.returningCustomerRevenueCents))}) · Unknown: <strong>${rec.unknownCustomerCount}</strong></li>
        <li>Confirmed subsequent campaign visits (linked to prior visit): <strong>${snap.loyalty.confirmedSubsequentVisitsCount}</strong> (${esc(formatMoneyCents(snap.loyalty.confirmedSubsequentVisitsRevenueCents))})</li>
      </ul>
    </div>
    <div class="note-box">
      <h3>Optional Loyalty (${esc(snap.loyalty.loyaltyMode)})</h3>
      <ul class="clean">
        <li>Invitations: <strong>${snap.loyalty.invitations}</strong> · Accepted: <strong>${snap.loyalty.accepted}</strong> · Declined: <strong>${snap.loyalty.declined}</strong> · Existing members: <strong>${snap.loyalty.existingMembers}</strong></li>
        <li>Acceptance rate: <strong>${snap.loyalty.conversionRatePercent !== null ? `${snap.loyalty.conversionRatePercent}%` : 'N/A'}</strong> (First-time enrollees are never counted as returning visits)</li>
      </ul>
    </div>
  </div>

  <h2>6. Verified Observations, Opportunities &amp; Recommendations</h2>
  <h3>Verified Campaign Observations</h3>
  <ul class="clean">
    ${bi.verifiedObservations
      .map(
        (f) =>
          `<li><span class="tag-verified">VERIFIED</span><strong>${esc(f.title)}:</strong> ${esc(f.detail)} <span class="sub">[${esc(f.supportingData)}]</span></li>`
      )
      .join('')}
  </ul>

  ${
    bi.potentialOpportunities.length > 0
      ? `<h3>Potential Opportunities &amp; Testable Hypotheses</h3>
        <ul class="clean">
          ${bi.potentialOpportunities
            .map(
              (f) =>
                `<li><span class="${f.evidenceStatus === 'verified_observation' ? 'tag-verified' : 'tag-hyp'}">${f.evidenceStatus === 'verified_observation' ? 'OBSERVED' : 'HYPOTHESIS'}</span><strong>${esc(f.title)}:</strong> ${esc(f.detail)}</li>`
            )
            .join('')}
        </ul>`
      : ''
  }

  <div class="two-col">
    <div class="note-box">
      <h3>Recommended Next Actions</h3>
      <ul class="clean">${bi.recommendedNextActions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
      ${comm.customRecommendationsNote ? `<p><strong>Operator Note:</strong> ${esc(comm.customRecommendationsNote)}</p>` : ''}
    </div>
    <div class="note-box">
      <h3>Questions Requiring Merchant Input</h3>
      <ul class="clean">${bi.questionsForMerchant.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>
      ${comm.merchantQuestionsNote ? `<p><strong>Additional Questions:</strong> ${esc(comm.merchantQuestionsNote)}</p>` : ''}
    </div>
  </div>

  <div class="two-col">
    <div class="note-box">
      <h3>Conditions for Repeating</h3>
      <ul class="clean">${bi.conditionsForRepeating.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
    </div>
    <div class="note-box">
      <h3>Conditions for Modifying or Discontinuing</h3>
      <ul class="clean">${bi.conditionsForModifyingOrDiscontinuing.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
    </div>
  </div>

  <div class="disclosure">
    <strong>Accounting &amp; Measurement Disclosures:</strong>
    Associated transaction revenue represents observed net-paid checkout activity linked to redeemed rewards and is never presented as proven incremental revenue.
    Bill discounts are deducted once from pre-discount subtotals to derive net-paid revenue and are never double-counted as physical fulfillment costs.
    ${esc(snap.funnel.uniqueParticipantsLimitationNote)}
    ${comm.limitationsDisclosure ? ` ${esc(comm.limitationsDisclosure)}` : ''}
  </div>

  <div class="footer-signoff">
    <div>Prepared by: <strong>${esc(report.createdByName)}</strong> · BaraTrust Bridge</div>
    <div>Review Status: <strong>${
      report.approvedByName
        ? `Approved by ${esc(report.approvedByName)} on ${esc(fmtDateShort(report.approvedAtIso || report.updatedAtIso))}`
        : 'Draft — Pending BaraTrust Operator Approval'
    }</strong></div>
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
  for (const p of WINDOWS_EDGE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Generates a minimal, spec-compliant pure PDF 1.4 buffer containing readable report text
 * as an offline fallback when headless Chromium is unavailable (e.g., restricted unit test runners).
 */
export function buildFallbackMinimalPdfBuffer(report: StoredBridgeCampaignReport): Buffer {
  const snap = report.frozenSnapshot;
  const lines = [
    `BaraTrust Bridge Campaign Performance Report (v${report.versionNumber})`,
    `Status: ${report.status.toUpperCase()}${report.isFictionalTestData ? ' | FICTIONAL TEST DATA' : ''}`,
    `Merchant: ${snap.merchant.businessName} | Campaign: ${snap.scope.campaignName}`,
    `Issued: ${snap.funnel.rewardsIssued} | Redeemed: ${snap.funnel.rewardsRedeemed}`,
    `Associated Net-Paid Revenue: ${formatMoneyCents(snap.financials.recorded.associatedTransactionRevenueCents)}`,
    `Customer Bill Discounts: ${formatMoneyCents(snap.financials.recorded.customerBillDiscountsCents)}`,
    `Physical Fulfillment COGS: ${formatMoneyCents(snap.financials.recorded.recordedPhysicalFulfillmentCostCents)}`,
    `Total Modeled Campaign Cost: ${formatMoneyCents(snap.financials.activeModel.totalCampaignCostCents)}`,
    `Modeled Profit (${snap.financials.activeModel.assumptions.incrementalityPercent}% inc): ${formatMoneyCents(snap.financials.activeModel.estimatedCampaignProfitCents)}`,
    `Verdict: ${report.biAssessment.verdictLabel}`,
    `Approval: ${report.approvedByName ? `Approved by ${report.approvedByName}` : 'Unapproved Draft'}`,
  ];

  const sanitizePdfText = (s: string) =>
    s.replace(/[^\x20-\x7E]/g, ' ').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  let content = 'BT\n/F1 11 Tf\n50 740 Td\n16 TL\n';
  for (const line of lines) {
    content += `(${sanitizePdfText(line)}) Tj T*\n`;
  }
  content += 'ET\n';

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

/**
 * Renders the formatted HTML merchant report into a crisp Letter-size PDF buffer using
 * local Playwright/Edge headless (zero external APIs), falling back cleanly to pure PDF 1.4
 * if headless browser launch is disabled or unavailable.
 */
export async function generateMerchantReportPdfBuffer(
  report: StoredBridgeCampaignReport,
  options?: { preferFallback?: boolean }
): Promise<{ pdfBuffer: Buffer; renderer: 'chromium_pdf' | 'fallback_pdf' }> {
  if (options?.preferFallback) {
    return { pdfBuffer: buildFallbackMinimalPdfBuffer(report), renderer: 'fallback_pdf' };
  }

  try {
    const html = renderMerchantReportHtml(report);
    const pw = await import('playwright');
    const executablePath = findLocalChromiumExecutable();
    const browser = await pw.chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
    });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      const raw = await page.pdf({
        format: 'Letter',
        printBackground: true,
        margin: { top: '0.4in', right: '0.45in', bottom: '0.45in', left: '0.45in' },
      });
      return { pdfBuffer: Buffer.from(raw), renderer: 'chromium_pdf' };
    } finally {
      await browser.close();
    }
  } catch {
    return { pdfBuffer: buildFallbackMinimalPdfBuffer(report), renderer: 'fallback_pdf' };
  }
}
