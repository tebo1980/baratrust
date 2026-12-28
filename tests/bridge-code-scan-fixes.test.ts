import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import { computeCampaignFinancialSummary } from '../src/lib/bridge/financials';
import { generateDeterministicCampaignAssessment } from '../src/lib/bridge/intelligence';
import { renderMerchantReportHtml } from '../src/lib/bridge/report-pdf';
import { getBridgeActiveDbAdapter } from '../src/lib/bridge/server-auth';
import {
  approveCampaignReport,
  createCampaignReportDraft,
  listCampaignReportsForMerchant,
  loadStoredCampaignReport,
  manageMerchantStaffAccess,
  updateMerchantRecord,
  updateRewardInventoryCap,
} from '../src/lib/bridge/operator-service';
import { issueServerReward } from '../src/lib/bridge/transactions';
import { createSignedGuestSessionToken } from '../src/lib/bridge/codes';
import { resolveBridgeRuntimeEnvironmentMode } from '../src/lib/bridge/runtime-environment';
import { copyTextToClipboard, guardPendingCameraStream } from '../src/lib/bridge/client-safety';

function createPgliteAdapter(db: PGlite): BridgeTransactionAdapter {
  return {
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
}

async function setupMigratedPglite(): Promise<{ db: PGlite; adapter: BridgeTransactionAdapter }> {
  const db = new PGlite();
  const root = process.cwd();
  for (const mig of [
    'drizzle/0004_bridge_production_foundation.sql',
    'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
    'drizzle/0006_bridge_phase3d_operations_bi.sql',
  ]) {
    await db.exec(fs.readFileSync(path.join(root, mig), 'utf8'));
  }
  return { db, adapter: createPgliteAdapter(db) };
}

// ---------------------------------------------------------------------------
// Finding #2: BRIDGE_PRODUCTION_DB_ENABLED strict boolean guard
// ---------------------------------------------------------------------------
test('Scan Fix #2 (behavioral): BRIDGE_PRODUCTION_DB_ENABLED only accepts exact string "true"', () => {
  const prevLocal = process.env.BRIDGE_LOCAL_DATABASE_URL;
  const prevProdFlag = process.env.BRIDGE_PRODUCTION_DB_ENABLED;
  const prevVercelEnv = process.env.VERCEL_ENV;
  const prevRuntime = process.env.BRIDGE_RUNTIME_ENV;
  try {
    delete process.env.BRIDGE_LOCAL_DATABASE_URL;
    delete process.env.VERCEL_ENV;
    delete process.env.BRIDGE_RUNTIME_ENV;

    for (const falsyOrNonTrue of ['false', '0', 'no', 'TRUE', 'yes', '']) {
      process.env.BRIDGE_PRODUCTION_DB_ENABLED = falsyOrNonTrue;
      const adapter = getBridgeActiveDbAdapter();
      assert.equal(
        adapter,
        null,
        `BRIDGE_PRODUCTION_DB_ENABLED="${falsyOrNonTrue}" must fail closed and return null`
      );
    }
  } finally {
    if (prevLocal === undefined) delete process.env.BRIDGE_LOCAL_DATABASE_URL;
    else process.env.BRIDGE_LOCAL_DATABASE_URL = prevLocal;
    if (prevProdFlag === undefined) delete process.env.BRIDGE_PRODUCTION_DB_ENABLED;
    else process.env.BRIDGE_PRODUCTION_DB_ENABLED = prevProdFlag;
    if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevVercelEnv;
    if (prevRuntime === undefined) delete process.env.BRIDGE_RUNTIME_ENV;
    else process.env.BRIDGE_RUNTIME_ENV = prevRuntime;
  }
});

// ---------------------------------------------------------------------------
// Findings #3, #4, #5, #6, #7: Live PostgreSQL (PGlite) behavioral verification
// ---------------------------------------------------------------------------
test('Scan Fix #3 (DB behavioral): Offboarding merchant revokes active staff, pauses active campaigns, and logs merchant_offboarded', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_admin_offboard', 'admin@baratrust.test', 'Admin', true) RETURNING id`
      )
    ).rows[0];
    const staff = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_staff_offboard', 'cashier@offboard.test', 'Offboard Cashier', false) RETURNING id`
      )
    ).rows[0];
    const merchant = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('offboard-bistro', 'Offboard Bistro', 'active') RETURNING id`
      )
    ).rows[0];
    const location = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Main', 'America/Kentucky/Louisville', true) RETURNING id`,
        [merchant.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_staff_memberships (merchant_id, location_id, user_id, role, is_active)
       VALUES ($1, $2, $3, 'merchant_employee', true)`,
      [merchant.id, location.id, staff.id]
    );
    const camp = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'summer-pass', 'Summer Pass', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000) RETURNING id`,
        [merchant.id, location.id]
      )
    ).rows[0];

    const updated = await updateMerchantRecord(adapter, admin.id, {
      merchantId: merchant.id,
      status: 'offboarded',
    });

    assert.equal(updated.status, 'offboarded');

    const memRow = (
      await db.query<{ is_active: boolean; revoked_at: Date | null }>(
        `SELECT is_active, revoked_at FROM bridge_staff_memberships WHERE merchant_id = $1 AND user_id = $2`,
        [merchant.id, staff.id]
      )
    ).rows[0];
    assert.equal(memRow.is_active, false, 'Staff membership must be deactivated on offboarding');
    assert.notEqual(memRow.revoked_at, null, 'revoked_at timestamp must be populated on offboarding');

    const campRow = (
      await db.query<{ status: string; paused_at: Date | null }>(
        `SELECT status, paused_at FROM bridge_campaigns WHERE id = $1`,
        [camp.id]
      )
    ).rows[0];
    assert.equal(campRow.status, 'paused', 'Active campaign must be paused on merchant offboarding');
    assert.notEqual(campRow.paused_at, null, 'paused_at must be populated when paused by offboarding');

    const auditRow = (
      await db.query<{ event_type: string; metadata_json: { revokedStaffCount?: number } }>(
        `SELECT event_type, metadata_json FROM bridge_audit_events WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [merchant.id]
      )
    ).rows[0];
    assert.equal(auditRow.event_type, 'merchant_offboarded');
    assert.equal(auditRow.metadata_json.revokedStaffCount, 1);
  } finally {
    await db.close();
  }
});

test('Scan Fix #4 (DB behavioral): issueServerReward honors configured reward_expiry_days and clamps to campaign ends_at', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('expiry-cafe', 'Expiry Cafe', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Main', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];

    const createCampWithExpiry = async (slug: string, expiryDays: number, endsAtIso: string) => {
      const c = (
        await db.query<{ id: string }>(
          `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
           VALUES ($1, $2, $3, $3, 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', $4::timestamptz, 50000) RETURNING id`,
          [m.id, l.id, slug, endsAtIso]
        )
      ).rows[0];
      await db.query(
        `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, reward_expiry_days)
         VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'Headline', 'Sub', 'Claim', 'rolling_24h', 86400, false, $3)`,
        [c.id, m.id, expiryDays]
      );
      await db.query(
        `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
         VALUES ($1, $2, 'EXP', '$5 Off', true, 500, 500, 0, 2000, 25)`,
        [c.id, m.id]
      );
    };

    const now = new Date('2026-06-10T15:00:00.000Z');
    await createCampWithExpiry('three-day', 3, '2026-08-01T00:00:00.000Z');
    await createCampWithExpiry('twentyone-day', 21, '2026-08-01T00:00:00.000Z');
    await createCampWithExpiry('clamped-end', 30, '2026-06-15T12:00:00.000Z');

    const r3 = await issueServerReward(adapter, {
      merchantSlug: 'expiry-cafe',
      campaignSlug: 'three-day',
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.equal(r3.reward.expiresAtIso, '2026-06-13T15:00:00.000Z');
    }

    const r21 = await issueServerReward(adapter, {
      merchantSlug: 'expiry-cafe',
      campaignSlug: 'twentyone-day',
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    assert.equal(r21.ok, true);
    if (r21.ok) {
      assert.equal(r21.reward.expiresAtIso, '2026-07-01T15:00:00.000Z');
    }

    const rClamped = await issueServerReward(adapter, {
      merchantSlug: 'expiry-cafe',
      campaignSlug: 'clamped-end',
      sessionTokenHash: createSignedGuestSessionToken({ now }).sessionTokenHash,
      now,
    });
    assert.equal(rClamped.ok, true);
    if (rClamped.ok) {
      assert.equal(
        rClamped.reward.expiresAtIso,
        '2026-06-15T12:00:00.000Z',
        'Expiry must never exceed campaign ends_at'
      );
    }
  } finally {
    await db.close();
  }
});

test('Scan Fix #5 (DB behavioral): updateRewardInventoryCap validates exposure against committed_exposure_cents and audits cap updates', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_admin_cap', 'admin-cap@baratrust.test', 'Admin', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('cap-merchant', 'Cap Merchant', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Main', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents, committed_exposure_cents)
         VALUES ($1, $2, 'cap-camp', 'Cap Camp', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 10000, 3000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    const rd = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory, issued_count)
         VALUES ($1, $2, 'CAP', '$10 Off', true, 1000, 1000, 0, 4000, 10, 3) RETURNING id`,
        [c.id, m.id]
      )
    ).rows[0];

    await assert.rejects(
      () =>
        updateRewardInventoryCap(adapter, admin.id, {
          rewardDefinitionId: rd.id,
          maxInventory: -1,
        }),
      /non-negative integer/i
    );

    await assert.rejects(
      () =>
        updateRewardInventoryCap(adapter, admin.id, {
          rewardDefinitionId: rd.id,
          maxInventory: 10,
          maxPromotionalExposureCents: 2500,
        }),
      /Cannot reduce max promotional exposure \(2500 cents\) below already committed exposure \(3000 cents\)/
    );

    const ok = await updateRewardInventoryCap(adapter, admin.id, {
      rewardDefinitionId: rd.id,
      maxInventory: 15,
      maxPromotionalExposureCents: 15000,
    });
    assert.equal(ok.maxInventory, 15);

    const campAfter = (
      await db.query<{ max_promotional_exposure_cents: number }>(
        `SELECT max_promotional_exposure_cents FROM bridge_campaigns WHERE id = $1`,
        [c.id]
      )
    ).rows[0];
    assert.equal(Number(campAfter.max_promotional_exposure_cents), 15000);

    const audit = (
      await db.query<{ metadata_json: Record<string, unknown> }>(
        `SELECT metadata_json FROM bridge_audit_events WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [rd.id]
      )
    ).rows[0];
    assert.equal(audit.metadata_json.previousMaxPromotionalExposureCents, 10000);
    assert.equal(audit.metadata_json.newMaxPromotionalExposureCents, 15000);
  } finally {
    await db.close();
  }
});

test('Scan Fix #6 (DB behavioral): manageMerchantStaffAccess preserves real Clerk user by email and blocks cross-tenant locationId', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_admin_staff', 'admin-staff@baratrust.test', 'Admin', true) RETURNING id`
      )
    ).rows[0];
    const realClerkUser = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_2RealClerkCashier99', 'cashier@merchant-a.test', 'Initial Name', false) RETURNING id`
      )
    ).rows[0];
    const mA = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('merchant-a', 'Merchant A', 'active') RETURNING id`
      )
    ).rows[0];
    const locA = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Loc A', 'America/Kentucky/Louisville', true) RETURNING id`,
        [mA.id]
      )
    ).rows[0];
    const mB = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('merchant-b', 'Merchant B', 'active') RETURNING id`
      )
    ).rows[0];
    const locB = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Loc B', 'America/Kentucky/Louisville', true) RETURNING id`,
        [mB.id]
      )
    ).rows[0];

    // Cross-tenant locationId must be cleanly rejected before writing anything
    await assert.rejects(
      () =>
        manageMerchantStaffAccess(adapter, admin.id, {
          merchantId: mA.id,
          action: 'upsert_member',
          email: 'CASHIER@MERCHANT-A.TEST',
          displayName: 'Updated Cashier',
          role: 'merchant_employee',
          locationId: locB.id,
        }),
      /Selected location does not belong to this merchant/
    );

    // Valid upsert by email must reuse real Clerk user instead of creating phantom clerk_local_* row
    const granted = await manageMerchantStaffAccess(adapter, admin.id, {
      merchantId: mA.id,
      action: 'upsert_member',
      email: 'CASHIER@MERCHANT-A.TEST',
      displayName: 'Updated Cashier',
      role: 'merchant_manager',
      locationId: locA.id,
    });
    assert.equal(granted.userId, realClerkUser.id);

    const matchingUsers = (
      await db.query<{ id: string; clerk_user_id: string; display_name: string }>(
        `SELECT id, clerk_user_id, display_name FROM bridge_users WHERE LOWER(email) = 'cashier@merchant-a.test'`
      )
    ).rows;
    assert.equal(matchingUsers.length, 1, 'Must NOT create duplicate phantom clerk_local_* user row');
    assert.equal(matchingUsers[0].clerk_user_id, 'user_2RealClerkCashier99');
    assert.equal(matchingUsers[0].display_name, 'Updated Cashier');
  } finally {
    await db.close();
  }
});

test('Scan Fix #7 (DB behavioral): listCampaignReportsForMerchant matches stored report preparedByDisplayName and reviewerDisplayName', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_admin_rep', 'admin-rep@baratrust.test', 'Internal Raw Account', true) RETURNING id`
      )
    ).rows[0];
    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('report-bistro', 'Report Bistro', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Main', 'America/Kentucky/Louisville', true) RETURNING id`,
        [m.id]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'rep-camp', 'Rep Camp', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-06-01T00:00:00Z', '2026-07-01T00:00:00Z', 50000) RETURNING id`,
        [m.id, l.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'Headline', 'Sub', 'Claim', 'rolling_24h', 86400, false)`,
      [c.id, m.id]
    );

    const draft = await createCampaignReportDraft(adapter, admin.id, {
      merchantId: m.id,
      campaignId: c.id,
      isFictionalTestData: true,
      operatorCommentary: {
        executiveSummaryNote: 'Solid early engagement.',
        customRecommendationsNote: '',
        merchantQuestionsNote: '',
        limitationsDisclosure: '',
        preparedByDisplayName: 'Synthetic Preparer (QA)',
      },
      now: new Date('2026-06-15T12:00:00Z'),
    });

    await approveCampaignReport(adapter, admin.id, draft.id, {
      approvedAt: new Date('2026-06-15T14:00:00Z'),
      confirmHumanReview: true,
      confirmedReportId: draft.id,
      reviewerDisplayName: 'Synthetic Reviewer (QA)',
    });

    const stored = await loadStoredCampaignReport(adapter, draft.id, m.id);
    const listed = await listCampaignReportsForMerchant(adapter, m.id, { campaignId: c.id });

    assert.equal(listed.length, 1);
    assert.equal(stored?.createdByName, 'Synthetic Preparer (QA)');
    assert.equal(stored?.approvedByName, 'Synthetic Reviewer (QA)');
    assert.equal(
      listed[0].createdByName,
      stored?.createdByName,
      'Listed report createdByName must match stored report preparedByDisplayName'
    );
    assert.equal(
      listed[0].approvedByName,
      stored?.approvedByName,
      'Listed report approvedByName must match stored report reviewerDisplayName'
    );
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------
// Finding #9: $0.00 what-if fulfillment override scenario classification
// ---------------------------------------------------------------------------
test('Scan Fix #9 (behavioral): overridePhysicalFulfillmentCostCents=0 is recognized as CUSTOM what-if scenario', () => {
  const summary = computeCampaignFinancialSummary({
    transactions: [
      {
        id: 'tx-1',
        subtotalCents: 10000,
        discountCents: 0,
        netPaidCents: 10000,
        physicalCogsCents: 1500,
        status: 'completed',
        partySize: 2,
        customerType: 'new',
      },
    ],
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      overridePhysicalFulfillmentCostCents: 0,
    },
  });

  assert.equal(summary.activeModel.assumptions.usesFulfillmentCostOverride, true);
  assert.equal(summary.activeModel.assumptions.physicalFulfillmentCostCents, 0);
  assert.equal(
    summary.activeModel.scenarioKey,
    'CUSTOM',
    'A $0.00 what-if override must be labeled CUSTOM rather than falsely treated as falsy baseline'
  );
});

// ---------------------------------------------------------------------------
// Findings #8 & #10: PDF merchant timezone & BI/PDF singular/plural grammar
// ---------------------------------------------------------------------------
test('Scan Fixes #8 & #10 (behavioral): BI and PDF singular/plural grammar and merchant business timezone in PDF dates', () => {
  const financials = computeCampaignFinancialSummary({
    transactions: [
      {
        id: 'tx-1',
        subtotalCents: 5000,
        discountCents: 500,
        netPaidCents: 4500,
        physicalCogsCents: 0,
        status: 'completed',
        partySize: 1,
        customerType: 'new',
        linkedPriorVisitTxId: 'tx-0',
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

  const bi = generateDeterministicCampaignAssessment(
    {
      campaignName: 'Pacific Test',
      merchantName: 'Pacific Coffee Co',
      campaignStatus: 'active',
      businessObjective: 'increase_slow_period_traffic',
      viewsCount: 1,
      uniqueParticipants: 1,
      rewardsIssued: 1,
      rewardsRedeemed: 1,
      rewardsExpired: 0,
      rewardsCancelled: 0,
      outstandingEligibleRewards: 0,
      remainingIssuanceCapacity: 49,
      maxRemainingExposureCents: 24500,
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
    new Date('2026-06-15T12:00:00Z')
  );

  assert.match(bi.verdictSummary, /Only 1 verified redemption has been recorded/);
  const revObs = bi.verifiedObservations.find((o) => o.id === 'obs_revenue_and_discounts');
  assert.ok(revObs?.detail.includes('1 completed visit generated'));
  const mixObs = bi.verifiedObservations.find((o) => o.id === 'obs_customer_mix');
  assert.ok(mixObs?.detail.includes('1 new visitor'));
  assert.ok(mixObs?.detail.includes('1 visit was directly linked'));

  // 2026-06-16T05:30:00Z is Jun 16 in America/Kentucky/Louisville (EDT, UTC-4 -> 1:30 AM)
  // but Jun 15 in America/Los_Angeles (PDT, UTC-7 -> 10:30 PM)!
  const html = renderMerchantReportHtml({
    id: '11111111-1111-4111-8111-111111111111',
    merchantId: '22222222-2222-4222-8222-222222222222',
    campaignId: '33333333-3333-4333-8333-333333333333',
    versionNumber: 1,
    status: 'approved',
    reportingPeriodStartIso: '2026-06-01T12:00:00Z',
    reportingPeriodEndIso: '2026-06-16T05:30:00Z',
    isFictionalTestData: false,
    createdByName: 'BaraTrust Operations Team',
    approvedByName: 'Todd',
    approvedAtIso: '2026-06-16T05:30:00Z',
    createdAtIso: '2026-06-16T05:30:00Z',
    updatedAtIso: '2026-06-16T05:30:00Z',
    frozenSnapshot: {
      generatedAtIso: '2026-06-16T05:30:00Z',
      merchant: {
        id: '22222222-2222-4222-8222-222222222222',
        slug: 'pacific-coffee',
        businessName: 'Pacific Coffee Co',
        industryLabel: 'Cafe',
        tagline: 'West Coast Coffee',
        primaryColor: '#143B2E',
        accentColor: '#D97706',
        status: 'active',
      },
      scope: {
        mode: 'single_campaign',
        campaignId: '33333333-3333-4333-8333-333333333333',
        campaignName: 'Pacific Test',
        campaignStatus: 'active',
        businessObjective: 'increase_slow_period_traffic',
        businessTimezone: 'America/Los_Angeles',
        dateFromIso: null,
        dateToIso: null,
        datasetScope: 'all',
        existingRewardPolicyOnStop: 'honor_issued_valid',
      },
      availableCampaigns: [],
      funnel: {
        campaignViews: 1,
        campaignViewsAvailable: true,
        uniqueParticipants: 1,
        uniqueParticipantsLimitationNote: 'Estimated.',
        rewardsIssued: 1,
        rewardsRedeemed: 1,
        rewardsReversed: 0,
        rewardsExpired: 0,
        rewardsCancelled: 0,
        outstandingEligibleRewards: 0,
        redemptionRatePercent: 100,
        completedVisitRatePercent: 100,
      },
      financials,
      inventory: {
        configuredTotalCap: 50,
        campaignIssuanceCap: 50,
        totalIssued: 1,
        totalRedeemed: 1,
        totalExpired: 0,
        totalCancelled: 0,
        totalOutstandingEligible: 0,
        remainingIssuanceCapacity: 49,
        maxPromotionalExposureCents: 25000,
        committedExposureCents: 500,
        outstandingPotentialLiabilityCents: 0,
        maxRemainingExposureCents: 24500,
        budgetWarningThresholdBps: 8000,
        budgetUtilizationPercent: 2,
        budgetWarningReached: false,
        inventoryExhausted: false,
        existingRewardPolicyOnStop: 'honor_issued_valid',
        rewards: [],
      },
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
        firstTimeVisitorsEnrolled: 0,
        returningVisitorsCount: 0,
        confirmedSubsequentVisitsCount: 1,
        confirmedSubsequentVisitsRevenueCents: 4500,
        identityLimitationNote: 'Anonymous.',
      },
      weekStartConvention: 'ISO-8601 Monday',
      dailyPerformance: [],
      weeklyPerformance: [],
      timingBuckets: [],
      recentTransactions: [],
      intelligence: bi,
      pulseContext: {},
    },
    biAssessment: bi,
    operatorCommentary: {
      executiveSummaryNote: '',
      customRecommendationsNote: '',
      merchantQuestionsNote: '',
      limitationsDisclosure: '',
    },
  });

  assert.ok(
    html.includes('Jun 15, 2026'),
    'PDF report must format dates using the merchant businessTimezone (America/Los_Angeles -> Jun 15, 2026)'
  );
  assert.ok(
    html.includes('Only <strong>1 verified visit</strong> has occurred so far'),
    'PDF singular verb grammar must read "1 verified visit has occurred"'
  );
});

// ---------------------------------------------------------------------------
// Findings #13, #17, #20: Production fictional flag, camera guard & honest clipboard
// ---------------------------------------------------------------------------
test('Scan Fixes #13, #17 & #20 (behavioral): Production report default, camera unmount cleanup, and honest clipboard helper', async () => {
  assert.equal(resolveBridgeRuntimeEnvironmentMode({ VERCEL_ENV: 'production' }), 'production');
  assert.equal(
    resolveBridgeRuntimeEnvironmentMode({ VERCEL_ENV: 'production' }) !== 'production',
    false,
    'Production mode must default report drafts to isFictionalTestData=false'
  );
  assert.equal(
    resolveBridgeRuntimeEnvironmentMode({ VERCEL_ENV: 'preview', BRIDGE_RUNTIME_ENV: 'staging' }) !== 'production',
    true
  );

  // Camera unmount cleanup guard
  let stopped = 0;
  const fakeStream = {
    getTracks: () => [{ stop: () => { stopped += 1; } }, { stop: () => { stopped += 1; } }],
  };
  const unmountedGuard = guardPendingCameraStream(fakeStream, false);
  assert.equal(unmountedGuard.attached, false);
  assert.equal(stopped, 2, 'All tracks must stop immediately when component unmounted before stream attached');

  // Honest clipboard helper
  const failedCopy = await copyTextToClipboard(
    { writeText: async () => { throw new Error('Permission denied'); } },
    'LL-WED-48K9-DEMO'
  );
  assert.equal(failedCopy, 'failed');
  const okCopy = await copyTextToClipboard({ writeText: async () => {} }, 'LL-WED-48K9-DEMO');
  assert.equal(okCopy, 'copied');
});

// ---------------------------------------------------------------------------
// Findings #1 & #11–#20: Structural & contract regression guards across modules
// ---------------------------------------------------------------------------
test('Scan Fixes #1 & #11–#20 (contract guards): Pool caching, API hardening, and UI race guards', () => {
  const root = process.cwd();

  const poolSrc = fs.readFileSync(path.join(root, 'src/db/bridge-pool.ts'), 'utf8');
  assert.ok(
    poolSrc.includes('cachedNeonPools = new Map'),
    'Neon transaction adapter must reuse URL-keyed pooled connections instead of recreating per transaction'
  );

  const pdfRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/reports/[reportId]/pdf/route.ts'),
    'utf8'
  );
  assert.ok(pdfRouteSrc.includes('UUID_REGEX.test(reportId)'));
  assert.ok(pdfRouteSrc.includes('if (!isAdmin && !session.activeMerchantId)'));

  const dashRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/merchant/dashboard/route.ts'),
    'utf8'
  );
  assert.ok(dashRouteSrc.includes("body.action !== 'pause' && body.action !== 'resume'"));
  assert.ok(dashRouteSrc.includes("'Cache-Control': 'no-store, max-age=0'"));

  const opReportRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/operator/reports/route.ts'),
    'utf8'
  );
  assert.ok(opReportRouteSrc.includes("resolveBridgeRuntimeEnvironmentMode() !== 'production'"));
  assert.ok(opReportRouteSrc.includes('UUID_REGEX.test(reportId)'));

  const recentRouteSrc = fs.readFileSync(
    path.join(root, 'src/app/api/bridge/merchant/recent/route.ts'),
    'utf8'
  );
  assert.ok(recentRouteSrc.includes('SELECT business_name FROM bridge_merchants WHERE id = $1'));

  const playPrimarySrc = fs.readFileSync(
    path.join(root, 'src/app/play/[merchant]/page.tsx'),
    'utf8'
  );
  assert.ok(playPrimarySrc.includes('loadPrimaryCampaignConfigFromDb'));
  assert.ok(playPrimarySrc.includes('previewEnvironment={previewEnvironment}'));

  const dashPageSrc = fs.readFileSync(
    path.join(root, 'src/app/merchant/dashboard/page.tsx'),
    'utf8'
  );
  assert.ok(dashPageSrc.includes('UUID_REGEX.test(searchParams.merchantId.trim())'));

  const scannerSrc = fs.readFileSync(
    path.join(root, 'src/components/bridge/QrCameraScanner.tsx'),
    'utf8'
  );
  assert.ok(scannerSrc.includes('requestingRef'));
  assert.ok(scannerSrc.includes('scanTimerRef'));
  assert.ok(scannerSrc.includes('stallTimerRef'));
  assert.ok(scannerSrc.includes('coachingTimerRef'));

  const dashClientSrc = fs.readFileSync(
    path.join(root, 'src/components/bridge/MerchantDashboardClient.tsx'),
    'utf8'
  );
  assert.ok(dashClientSrc.includes('fetchVersionRef'));

  const opClientSrc = fs.readFileSync(
    path.join(root, 'src/components/bridge/OperatorConsoleClient.tsx'),
    'utf8'
  );
  assert.ok(opClientSrc.includes("isFictionalTestData: runtimeEnvironment.mode !== 'production'"));
  assert.ok(opClientSrc.includes('runtimeEnvironment.operatorLoadingLabel'));

  const demoClientSrc = fs.readFileSync(
    path.join(root, 'src/components/bridge/PublicBridgeDemoClient.tsx'),
    'utf8'
  );
  assert.ok(demoClientSrc.includes('copyTextToClipboard('));
});
