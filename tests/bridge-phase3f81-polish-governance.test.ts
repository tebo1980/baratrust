import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '@/db/bridge-pool';
import { checkOfferWordingConsistency } from '@/lib/bridge/campaign-config';
import { computeCampaignFinancialSummary } from '@/lib/bridge/financials';
import { generateDeterministicCampaignAssessment } from '@/lib/bridge/intelligence';
import {
  approveCampaignReport,
  createCampaignReportDraft,
  listCampaignReportsForMerchant,
  loadStoredCampaignReport,
} from '@/lib/bridge/operator-service';
import {
  renderMerchantReportHtml,
  resolveCustomerFacingReviewerName,
} from '@/lib/bridge/report-pdf';

const MIGRATIONS = [
  'drizzle/0004_bridge_production_foundation.sql',
  'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
  'drizzle/0006_bridge_phase3d_operations_bi.sql',
];

async function setupMigratedPglite() {
  const db = new PGlite();
  const root = process.cwd();
  for (const rel of MIGRATIONS) {
    await db.exec(fs.readFileSync(path.join(root, rel), 'utf8'));
  }
  const adapter: BridgeTransactionAdapter = {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      return db.transaction(async (pgTx) => {
        const runner: BridgeSqlRunner = {
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await pgTx.query<R>(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        };
        return fn(runner);
      });
    },
  };
  return { db, adapter };
}

async function seedMinimalReportFixture(db: PGlite) {
  const todd = (
    await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('user_p3f81_todd', 'todd@baratrust.test', 'Todd, BaraTrust', true) RETURNING id`
    )
  ).rows[0];
  const noelah = (
    await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('user_p3f81_noelah', 'noelah@baratrust.test', 'Noelah, BaraTrust', true) RETURNING id`
    )
  ).rows[0];
  const nonAdmin = (
    await db.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('user_p3f81_staff', 'cashier@merchant.test', 'Sam Cashier', false) RETURNING id`
    )
  ).rows[0];
  const merch = (
    await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, status)
       VALUES ('p3f81-bistro', 'Phase 3F.8.1 Bistro', 'active') RETURNING id`
    )
  ).rows[0];
  const loc = (
    await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
       VALUES ($1, 'Main Dining', 'America/Kentucky/Louisville', true) RETURNING id`,
      [merch.id]
    )
  ).rows[0];
  const camp = (
    await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (
         merchant_id, location_id, slug, name, experience_template, status,
         business_timezone, starts_at, ends_at, max_promotional_exposure_cents
       )
       VALUES (
         $1, $2, 'p3f81-camp', 'Midweek Dining Offer', 'guaranteed-offer', 'active',
         'America/Kentucky/Louisville', '2026-06-01T04:00:00Z', '2026-07-01T03:59:59Z', 50000
       ) RETURNING id`,
      [merch.id, loc.id]
    )
  ).rows[0];
  await db.query(
    `INSERT INTO bridge_campaign_configs (
       campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
       headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding
     )
     VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, '$10 Off $55+ Dining Visit', 'Sub', 'Claim', 'rolling_24h', 86400, false)`,
    [camp.id, merch.id]
  );
  return { todd, noelah, nonAdmin, merch, loc, camp };
}

test('Phase 3F.8.1 Refinement 1: checkOfferWordingConsistency flags headline vs reward title drift and approves standardized copy', () => {
  const mismatch = checkOfferWordingConsistency(
    '$10 Off Your $55+ Simulator Bay & Lounge Visit',
    '$10 Off $55+ Bay & Kitchen Visit'
  );
  assert.equal(mismatch.consistent, false);
  assert.deepEqual(mismatch.headlineOnlyTerms, ['simulator', 'lounge']);
  assert.deepEqual(mismatch.rewardOnlyTerms, ['kitchen']);
  assert.ok(mismatch.warningMessage);
  assert.match(mismatch.warningMessage, /simulator, lounge/i);
  assert.match(mismatch.warningMessage, /kitchen/i);

  const alignedA = checkOfferWordingConsistency(
    '$10 Off Your $55+ Simulator Bay & Lounge Visit',
    '$10 Off $55+ Simulator Bay & Lounge Visit'
  );
  assert.equal(alignedA.consistent, true);
  assert.equal(alignedA.warningMessage, null);

  const alignedB = checkOfferWordingConsistency(
    '$10 Off Your $55+ Bay & Kitchen Visit',
    '$10 Off $55+ Bay & Kitchen Visit'
  );
  assert.equal(alignedB.consistent, true);
  assert.equal(alignedB.warningMessage, null);
});

test('Phase 3F.8.1 Refinement 2: low-volume report (3 claims, 2 redemptions, unavailable views) avoids premature bottleneck claims and preserves financial calculations', () => {
  const financials = computeCampaignFinancialSummary({
    transactions: [
      {
        id: 'tx-1',
        subtotalCents: 6500,
        discountCents: 1000,
        netPaidCents: 5500,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 2,
        customerType: 'new',
      },
      {
        id: 'tx-2',
        subtotalCents: 7000,
        discountCents: 1000,
        netPaidCents: 6000,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 2,
        customerType: 'unknown',
      },
    ],
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
    },
  });

  // Confirm underlying financial calculations remain 100% preserved
  assert.equal(financials.recorded.preDiscountSubtotalCents, 13500);
  assert.equal(financials.recorded.customerBillDiscountsCents, 2000);
  assert.equal(financials.recorded.actualNetPaidCents, 11500);
  assert.equal(financials.activeModel.totalCampaignCostCents, 51900);
  assert.equal(financials.activeModel.structuralBreakEvenAnalysis?.modeledProfitAt100PctCents, -43125);

  const assessment = generateDeterministicCampaignAssessment(
    {
      campaignName: 'QA Offer One',
      merchantName: 'Phase 3F.8.1 Bistro',
      campaignStatus: 'active',
      businessObjective: 'increase_slow_period_traffic',
      viewsCount: null,
      uniqueParticipants: 3,
      rewardsIssued: 3,
      rewardsRedeemed: 2,
      rewardsExpired: 0,
      rewardsCancelled: 0,
      outstandingEligibleRewards: 1,
      remainingIssuanceCapacity: 17,
      maxRemainingExposureCents: 17000,
      budgetWarningReached: false,
      financials,
      rewards: [],
      timingBuckets: [],
      loyalty: {
        loyaltyMode: 'none',
        invitations: 0,
        accepted: 0,
        declined: 0,
        existingMembers: 0,
        eligibleNonMembers: 0,
        eligibleEnrollmentRatePercent: null,
        overallInvitationConversionPercent: null,
        conversionRatePercent: null,
      },
    },
    new Date('2026-06-15T18:00:00Z')
  );

  assert.equal(assessment.verdict, 'insufficient_evidence');
  assert.equal(assessment.sufficientEvidence, false);
  // Must NOT claim distribution or redemption follow-through is the immediate bottleneck
  assert.equal(/immediate bottleneck/i.test(assessment.mostImportantFinding), false);
  assert.equal(/bottleneck appears to be/i.test(assessment.mostImportantFinding), false);
  assert.match(assessment.mostImportantFinding, /too small to draw conclusions/i);
  assert.match(assessment.mostImportantFinding, /campaign page view tracking is unavailable/i);

  const opp = assessment.potentialOpportunities.find((o) => o.id === 'opp_distribution_reach');
  assert.ok(opp);
  assert.match(opp.detail, /too small to identify a bottleneck/i);
  assert.equal(/rather than weak customer interest/i.test(opp.detail), false);

  // Also test 0-claim / unavailable-views case
  const zeroAssessment = generateDeterministicCampaignAssessment(
    {
      campaignName: 'QA Offer Zero',
      merchantName: 'Phase 3F.8.1 Bistro',
      campaignStatus: 'active',
      businessObjective: 'increase_slow_period_traffic',
      viewsCount: null,
      uniqueParticipants: 0,
      rewardsIssued: 0,
      rewardsRedeemed: 0,
      rewardsExpired: 0,
      rewardsCancelled: 0,
      outstandingEligibleRewards: 0,
      remainingIssuanceCapacity: 20,
      maxRemainingExposureCents: 20000,
      budgetWarningReached: false,
      financials: computeCampaignFinancialSummary({
        transactions: [],
        reversals: [],
        assumptions: {
          incrementalityBps: 6000,
          contributionMarginBps: 6500,
          campaignFeeCents: 49900,
          additionalMerchantExpensesCents: 0,
        },
      }),
      rewards: [],
      timingBuckets: [],
      loyalty: {
        loyaltyMode: 'none',
        invitations: 0,
        accepted: 0,
        declined: 0,
        existingMembers: 0,
        eligibleNonMembers: 0,
        eligibleEnrollmentRatePercent: null,
        overallInvitationConversionPercent: null,
        conversionRatePercent: null,
      },
    },
    new Date('2026-06-15T18:00:00Z')
  );
  assert.match(zeroAssessment.mostImportantFinding, /too early to diagnose/i);
  assert.equal(/bottleneck/i.test(zeroAssessment.mostImportantFinding), false);
});

test('Phase 3F.8.1 Refinement 3A: approveCampaignReport enforces explicit confirmHumanReview=true and non-admin rejection with zero partial mutation', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const { todd, nonAdmin, merch, camp } = await seedMinimalReportFixture(db);
    const draft = await createCampaignReportDraft(adapter, todd.id, {
      merchantId: merch.id,
      campaignId: camp.id,
      isFictionalTestData: false,
      now: new Date('2026-06-15T12:00:00Z'),
    });

    // Missing confirmHumanReview -> rejected
    await assert.rejects(
      () => approveCampaignReport(adapter, todd.id, draft.id),
      /Explicit human review confirmation is required/i
    );

    // confirmHumanReview: false -> rejected
    await assert.rejects(
      () =>
        approveCampaignReport(adapter, todd.id, draft.id, {
          confirmHumanReview: false,
          confirmedReportId: draft.id,
        }),
      /Explicit human review confirmation is required/i
    );

    // confirmHumanReview: true WITHOUT confirmedReportId -> rejected
    await assert.rejects(
      () => approveCampaignReport(adapter, todd.id, draft.id, { confirmHumanReview: true }),
      /explicitly bound to the exact target reportId/i
    );

    // confirmHumanReview: true WITH MISMATCHED confirmedReportId (different draft ID) -> rejected
    const otherDraft = await createCampaignReportDraft(adapter, todd.id, {
      merchantId: merch.id,
      campaignId: camp.id,
      isFictionalTestData: false,
      now: new Date('2026-06-15T12:05:00Z'),
    });
    await assert.rejects(
      () =>
        approveCampaignReport(adapter, todd.id, draft.id, {
          confirmHumanReview: true,
          confirmedReportId: otherDraft.id,
        }),
      /explicitly bound to the exact target reportId/i
    );

    // Non-admin user even with matching confirmation -> rejected
    await assert.rejects(
      () =>
        approveCampaignReport(adapter, nonAdmin.id, draft.id, {
          confirmHumanReview: true,
          confirmedReportId: draft.id,
        }),
      /Only an authenticated BaraTrust operator account may approve reports/i
    );

    // Draft remains unapproved with zero approval audit events
    const afterRow = (
      await db.query<{ status: string; approved_by_user_id: string | null }>(
        `SELECT status, approved_by_user_id FROM bridge_campaign_reports WHERE id = $1`,
        [draft.id]
      )
    ).rows[0];
    assert.equal(afterRow.status, 'draft');
    assert.equal(afterRow.approved_by_user_id, null);

    const approvalEvents = (
      await db.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM bridge_audit_events WHERE event_type = 'report_approved'`
      )
    ).rows[0];
    assert.equal(Number(approvalEvents.cnt), 0);
  } finally {
    await db.close();
  }
});

test('Phase 3F.8.1 Refinement 3B: real merchant reports lock attribution to authenticated operator, block reviewer spoofing, and render HUMAN-REVIEWED & APPROVED', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const { noelah, merch, camp } = await seedMinimalReportFixture(db);
    const draft = await createCampaignReportDraft(adapter, noelah.id, {
      merchantId: merch.id,
      campaignId: camp.id,
      isFictionalTestData: false,
      now: new Date('2026-06-15T12:00:00Z'),
    });

    // Attempt to spoof another operator's name on a real merchant report -> REJECTED
    await assert.rejects(
      () =>
        approveCampaignReport(adapter, noelah.id, draft.id, {
          confirmHumanReview: true,
          confirmedReportId: draft.id,
          reviewerDisplayName: 'Todd, BaraTrust',
        }),
      /reviewer attribution is locked to the authenticated operator account/i
    );

    // Intentional approval by authenticated Noelah succeeds
    const approved = await approveCampaignReport(adapter, noelah.id, draft.id, {
      confirmHumanReview: true,
      confirmedReportId: draft.id,
      approvedAt: new Date('2026-06-15T15:00:00Z'),
    });

    assert.equal(approved.status, 'approved');
    assert.equal(approved.isFictionalTestData, false);
    assert.equal(approved.approvalKind, 'human_verified');
    assert.equal(approved.humanReviewConfirmed, true);
    assert.equal(approved.approvedByName, 'Noelah, BaraTrust');

    const listed = await listCampaignReportsForMerchant(adapter, merch.id, { campaignId: camp.id });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].approvedByName, 'Noelah, BaraTrust');
    assert.equal(listed[0].approvalKind, 'human_verified');
    assert.equal(listed[0].humanReviewConfirmed, true);

    const html = renderMerchantReportHtml(approved);
    assert.match(html, /HUMAN-REVIEWED &amp; APPROVED/);
    assert.equal(html.includes('SYNTHETIC TEST APPROVAL'), false);
    assert.match(html, /Human-reviewed and approved by Noelah, BaraTrust/);
    assert.equal(html.includes('FICTIONAL SAMPLE REPORT'), false);
  } finally {
    await db.close();
  }
});

test('Phase 3F.8.1 Refinement 3C: synthetic approvals are distinctly labeled (never HUMAN-REVIEWED & APPROVED) and historical pre-3F.8.1 reports remain compatible', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const { todd, merch, camp } = await seedMinimalReportFixture(db);

    // 1. Synthetic test report approval
    const synDraft = await createCampaignReportDraft(adapter, todd.id, {
      merchantId: merch.id,
      campaignId: camp.id,
      isFictionalTestData: true,
      now: new Date('2026-06-15T12:00:00Z'),
    });

    const synApproved = await approveCampaignReport(adapter, todd.id, synDraft.id, {
      confirmHumanReview: true,
      confirmedReportId: synDraft.id,
      reviewerDisplayName: 'Todd, BaraTrust',
      approvedAt: new Date('2026-06-15T13:00:00Z'),
    });

    assert.equal(synApproved.status, 'approved');
    assert.equal(synApproved.isFictionalTestData, true);
    assert.equal(synApproved.approvalKind, 'synthetic_test');
    assert.equal(synApproved.humanReviewConfirmed, true);
    assert.equal(synApproved.approvedByName, 'Synthetic Test Reviewer (Todd, BaraTrust)');

    const synHtml = renderMerchantReportHtml(synApproved);
    assert.match(synHtml, /SYNTHETIC TEST APPROVAL — NON-COMMERCIAL QA/);
    assert.equal(synHtml.includes('HUMAN-REVIEWED &amp; APPROVED'), false);
    assert.match(synHtml, /Synthetic test approval recorded by Synthetic Test Reviewer \(Todd, BaraTrust\)/);
    assert.match(synHtml, /FICTIONAL SAMPLE REPORT/);

    // 2. Historical report row compatibility (pre-3F.8.1 JSONB without approvalKind or humanReviewConfirmed)
    await db.query(
      `UPDATE bridge_campaign_reports
          SET operator_commentary_json = '{"executiveSummaryNote":"Legacy note","customRecommendationsNote":"","merchantQuestionsNote":"","limitationsDisclosure":""}'::jsonb
        WHERE id = $1`,
      [synApproved.id]
    );
    const legacyLoaded = await loadStoredCampaignReport(adapter, synApproved.id, merch.id);
    assert.ok(legacyLoaded);
    assert.equal(legacyLoaded.approvalKind, 'synthetic_test');
    assert.equal(legacyLoaded.humanReviewConfirmed, false);
    const legacyHtml = renderMerchantReportHtml(legacyLoaded);
    assert.match(legacyHtml, /SYNTHETIC TEST APPROVAL — NON-COMMERCIAL QA/);

    // 3. Direct unit check of resolveCustomerFacingReviewerName
    assert.equal(
      resolveCustomerFacingReviewerName('Noelah, BaraTrust', {
        isFictionalTestData: false,
        configuredDisplayName: 'Spoofed Reviewer',
      }),
      'Noelah, BaraTrust'
    );
    assert.equal(
      resolveCustomerFacingReviewerName('Todd, BaraTrust', {
        isFictionalTestData: true,
      }),
      'Synthetic Test Reviewer (Todd, BaraTrust)'
    );
  } finally {
    await db.close();
  }
});
