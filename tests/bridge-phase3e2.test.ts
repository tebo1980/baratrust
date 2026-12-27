import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  evaluateBridgeStagingSafety,
  isAllowedBridgeStagingRoute,
  isBridgeStagingOrPreviewDeployment,
  verifyStagingDatabaseIdentity,
} from '../src/lib/bridge/staging-guard';
import {
  isBridgeCustomerCampaignAccessEnabled,
  isBridgeLocalTestAuthEnabled,
  isBridgeServerBackedDbAvailable,
} from '../src/lib/bridge/server-auth';
import {
  createCampaignReportDraft,
  approveCampaignReport,
  createGuidedCampaign,
  createMerchantWithLocation,
  loadStoredCampaignReport,
} from '../src/lib/bridge/operator-service';
import { issueServerReward } from '../src/lib/bridge/transactions';
import { hashBridgeToken } from '../src/lib/bridge/codes';
import { loadMerchantDashboardAnalytics } from '../src/lib/bridge/analytics-ledger';
import { renderMerchantReportHtml } from '../src/lib/bridge/report-pdf';
import { LOCAL_SYNTHETIC_IDS } from '../src/lib/bridge/local-seed';
import { seedPhase3dAcceptanceScenarios } from '../src/lib/bridge/phase3d-seed';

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

const VALID_STAGING_ENV: Record<string, string | undefined> = {
  VERCEL_ENV: 'preview',
  VERCEL_GIT_COMMIT_REF: 'staging/bridge-pilot',
  BRIDGE_RUNTIME_ENV: 'staging',
  DATABASE_URL: 'postgres://user:pass@ep-prod-1234-pooler.us-east-1.aws.neon.tech/neondb',
  POSTGRES_URL: 'postgres://user:pass@ep-prod-1234.us-east-1.aws.neon.tech/neondb',
  BRIDGE_STAGING_DATABASE_URL: 'postgres://user:pass@ep-staging-9999-pooler.us-east-1.aws.neon.tech/bridge_staging',
  BRIDGE_EXPECTED_STAGING_DB_IDENTITY: 'bridge_staging_synthetic',
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_staging_dev_key',
  CLERK_SECRET_KEY: 'sk_test_staging_dev_key',
  BRIDGE_SESSION_SECRET: 'staging-only-secret-with-at-least-thirty-two-characters-abcdef',
  CUSTOMER_AUTO_ACK_ENABLED: 'false',
  NEXT_PUBLIC_GA_MEASUREMENT_ID: '',
  BRIDGE_LOCAL_TEST_AUTH_ENABLED: 'false',
};

test('Phase 3E.2 (Section 2) — All 10 Mandatory Fail-Closed Staging Isolation Scenarios', () => {
  // Baseline valid config passes
  const baseline = evaluateBridgeStagingSafety(VALID_STAGING_ENV);
  assert.equal(baseline.isStagingDeployment, true);
  assert.equal(baseline.safeToServeStaging, true);
  assert.equal(baseline.blockingIssues.length, 0);

  // 1. Missing BRIDGE_RUNTIME_ENV on dedicated staging branch -> STILL detected as staging & FAILS CLOSED!
  const missingFlag = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_RUNTIME_ENV: undefined,
  });
  assert.equal(missingFlag.isStagingDeployment, true);
  assert.equal(missingFlag.safeToServeStaging, false);
  assert.ok(missingFlag.blockingIssues.some((i) => i.includes('BRIDGE_RUNTIME_ENV')));

  // 2. Incorrect BRIDGE_RUNTIME_ENV (e.g. "production" or "dev") on staging branch -> FAILS CLOSED!
  const wrongFlag = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_RUNTIME_ENV: 'production',
  });
  assert.equal(wrongFlag.isStagingDeployment, true);
  assert.equal(wrongFlag.safeToServeStaging, false);
  assert.ok(wrongFlag.blockingIssues.some((i) => i.includes('BRIDGE_RUNTIME_ENV')));

  // 3. Missing BRIDGE_STAGING_DATABASE_URL (even though DATABASE_URL & POSTGRES_URL are inherited) -> FAILS CLOSED!
  const missingDbUrl = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_STAGING_DATABASE_URL: undefined,
  });
  assert.equal(missingDbUrl.safeToServeStaging, false);
  assert.ok(missingDbUrl.blockingIssues.some((i) => i.includes('BRIDGE_STAGING_DATABASE_URL')));

  // 4. Inherited production DB host+database (even via pooled vs unpooled hostname variant!) -> FAILS CLOSED!
  const sameHostPooledVariant = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_STAGING_DATABASE_URL: 'postgres://other:other@ep-prod-1234.us-east-1.aws.neon.tech/neondb',
  });
  assert.equal(sameHostPooledVariant.safeToServeStaging, false);
  assert.ok(sameHostPooledVariant.blockingIssues.some((i) => i.includes('same PostgreSQL host and database')));

  // 5. Missing or unsafe BRIDGE_EXPECTED_STAGING_DB_IDENTITY -> FAILS CLOSED!
  const missingIdentity = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_EXPECTED_STAGING_DB_IDENTITY: '',
  });
  assert.equal(missingIdentity.safeToServeStaging, false);
  assert.ok(missingIdentity.blockingIssues.some((i) => i.includes('BRIDGE_EXPECTED_STAGING_DB_IDENTITY')));

  const prodIdentity = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_EXPECTED_STAGING_DB_IDENTITY: 'production',
  });
  assert.equal(prodIdentity.safeToServeStaging, false);

  // 6. Production Clerk keys (`pk_live_*` / `sk_live_*`) -> FAILS CLOSED!
  const prodClerk = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_prod123',
    CLERK_SECRET_KEY: 'sk_live_prod123',
  });
  assert.equal(prodClerk.safeToServeStaging, false);
  assert.ok(prodClerk.blockingIssues.some((i) => i.includes('pk_live_')));
  assert.ok(prodClerk.blockingIssues.some((i) => i.includes('sk_live_')));

  // 7. Missing / short BRIDGE_SESSION_SECRET -> FAILS CLOSED!
  const shortSecret = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_SESSION_SECRET: 'too-short',
  });
  assert.equal(shortSecret.safeToServeStaging, false);
  assert.ok(shortSecret.blockingIssues.some((i) => i.includes('BRIDGE_SESSION_SECRET')));

  // 8. Enabled outbound email (CUSTOMER_AUTO_ACK_ENABLED=true or unset) -> FAILS CLOSED!
  const emailEnabled = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    CUSTOMER_AUTO_ACK_ENABLED: 'true',
  });
  assert.equal(emailEnabled.safeToServeStaging, false);
  assert.ok(emailEnabled.blockingIssues.some((i) => i.includes('CUSTOMER_AUTO_ACK_ENABLED')));

  // 9. Misconfigured production analytics (GA measurement ID present) -> FAILS CLOSED!
  const gaConfigured = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    NEXT_PUBLIC_GA_MEASUREMENT_ID: 'G-PROD12345',
  });
  assert.equal(gaConfigured.safeToServeStaging, false);
  assert.ok(gaConfigured.blockingIssues.some((i) => i.includes('NEXT_PUBLIC_GA_MEASUREMENT_ID')));

  // 10. Attempted use of synthetic authentication shortcuts in staging -> FAILS CLOSED & auth helper returns false!
  const syntheticAuth = evaluateBridgeStagingSafety({
    ...VALID_STAGING_ENV,
    BRIDGE_LOCAL_TEST_AUTH_ENABLED: 'true',
  });
  assert.equal(syntheticAuth.safeToServeStaging, false);
  assert.ok(syntheticAuth.blockingIssues.some((i) => i.includes('BRIDGE_LOCAL_TEST_AUTH_ENABLED')));
  assert.equal(isBridgeLocalTestAuthEnabled({ ...VALID_STAGING_ENV, BRIDGE_LOCAL_TEST_AUTH_ENABLED: 'true' }), false);

  // Customer /play/* campaign access: enabled on valid staging, fail-closed on invalid staging and production!
  assert.equal(isBridgeCustomerCampaignAccessEnabled(VALID_STAGING_ENV), true);
  assert.equal(isBridgeServerBackedDbAvailable(VALID_STAGING_ENV), true);
  assert.equal(
    isBridgeCustomerCampaignAccessEnabled({ ...VALID_STAGING_ENV, BRIDGE_RUNTIME_ENV: undefined }),
    false
  );
  assert.equal(
    isBridgeCustomerCampaignAccessEnabled({ VERCEL_ENV: 'production' }),
    false
  );

  // Route isolation matrix: Bridge routes allowed; non-Bridge routes (Reality Check, Contact, Stripe, Hunter, Dashboard) blocked!
  assert.equal(isBridgeStagingOrPreviewDeployment({ VERCEL_GIT_COMMIT_REF: 'staging/bridge-pilot' }), true);
  assert.equal(isAllowedBridgeStagingRoute('/play/riverview-links/midweek-play-and-save'), true);
  assert.equal(isAllowedBridgeStagingRoute('/api/bridge/play/riverview-links/midweek-play-and-save/claim'), true);
  assert.equal(isAllowedBridgeStagingRoute('/merchant/redeem'), true);
  assert.equal(isAllowedBridgeStagingRoute('/merchant/dashboard'), true);
  assert.equal(isAllowedBridgeStagingRoute('/internal/bridge'), true);
  assert.equal(isAllowedBridgeStagingRoute('/sign-in'), true);
  assert.equal(isAllowedBridgeStagingRoute('/api/customer-inquiries'), false);
  assert.equal(isAllowedBridgeStagingRoute('/api/generate-report'), false);
  assert.equal(isAllowedBridgeStagingRoute('/api/internal/acquisition'), false);
  assert.equal(isAllowedBridgeStagingRoute('/reality-check'), false);
  assert.equal(isAllowedBridgeStagingRoute('/contact'), false);
  assert.equal(isAllowedBridgeStagingRoute('/dashboard'), false);
});

test('Phase 3E.2 (Section 2) — Independent Database Identity Verification Rejects Production Rows & Mismatched Identity', async () => {
  const db = new PGlite();
  try {
    const query = async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
      const res = await db.query<T>(sql, params);
      return { rows: res.rows };
    };

    // Uninitialized DB passes in 'init' mode, FAILS CLOSED in 'runtime' mode!
    const initCheck = await verifyStagingDatabaseIdentity(query, 'bridge_staging_synthetic', 'init');
    assert.equal(initCheck.ok, true);
    const runtimeUninitialized = await verifyStagingDatabaseIdentity(query, 'bridge_staging_synthetic', 'runtime');
    assert.equal(runtimeUninitialized.ok, false);

    // Stamp valid staging identity -> passes with exact identity, FAILS with wrong identity!
    await db.exec(`
      CREATE TABLE bridge_staging_identity (
        id integer PRIMARY KEY CHECK (id = 1),
        environment_tag text NOT NULL,
        identity_key text NOT NULL
      );
      INSERT INTO bridge_staging_identity (id, environment_tag, identity_key)
      VALUES (1, 'staging_synthetic', 'bridge_staging_synthetic');
    `);
    const matchRes = await verifyStagingDatabaseIdentity(query, 'bridge_staging_synthetic', 'runtime');
    assert.equal(matchRes.ok, true);
    assert.equal(matchRes.verifiedIdentityKey, 'bridge_staging_synthetic');

    const mismatchRes = await verifyStagingDatabaseIdentity(query, 'different_staging_id', 'runtime');
    assert.equal(mismatchRes.ok, false);
    assert.ok((mismatchRes.reason || '').includes('does not match'));

    // Presence of live rows in a non-Bridge production table (`customer_inquiries`) -> FAILS CLOSED!
    await db.exec(`
      CREATE TABLE customer_inquiries (id serial PRIMARY KEY, email text);
      INSERT INTO customer_inquiries (email) VALUES ('real-customer@example.com');
    `);
    const prodRowsRes = await verifyStagingDatabaseIdentity(query, 'bridge_staging_synthetic', 'init');
    assert.equal(prodRowsRes.ok, false);
    assert.ok((prodRowsRes.reason || '').includes('customer_inquiries'));
  } finally {
    await db.close();
  }
});

test('Phase 3E.2 (Section 4) — Unavailable Campaign View Tracking Displays "Unavailable" Instead of Unsupported 0', async () => {
  const db = new PGlite();
  try {
    const root = process.cwd();
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0004_bridge_production_foundation.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0005_bridge_phase3c_issuance_redemption.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0006_bridge_phase3d_operations_bi.sql'), 'utf8'));

    const adapter = createPgliteAdapter(db);
    await seedPhase3dAcceptanceScenarios(adapter);
    const adminId = LOCAL_SYNTHETIC_IDS.users.baratrustAdmin;

    const merch = await createMerchantWithLocation(adapter, adminId, {
      slug: 'views-check-bistro',
      businessName: 'Views Check Bistro',
      industryLabel: 'Restaurant',
      tagline: 'Testing unavailable view tracking',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: 'View tracking test',
      initialLocation: {
        name: 'Main',
        addressLine: '100 Main St',
        city: 'New Albany',
        state: 'IN',
        postalCode: '47150',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });
    const camp = await createGuidedCampaign(adapter, adminId, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      slug: 'untracked-views-offer',
      name: 'Untracked Views Offer',
      description: 'Offer where view tracking was not populated',
      businessObjective: 'increase_slow_period_traffic',
      experienceTemplate: 'guaranteed-offer',
      allowRandomizedLive: false,
      loyaltyMode: 'none',
      businessTimezone: 'America/Kentucky/Louisville',
      startsAtIso: '2026-06-01T00:00:00-04:00',
      endsAtIso: '2026-07-01T23:59:59-04:00',
      eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6],
      windowStartMinute: 480,
      windowEndMinute: 1439,
      headline: '$5 Off',
      subheadline: 'Test',
      ctaLabel: 'Claim',
      termsSummary: 'Min $20',
      rewardExpiryDays: 7,
      participationPolicy: 'rolling_24h',
      cooldownSeconds: 86400,
      allowMultipleOutstanding: false,
      campaignIssuanceCap: 50,
      maxPromotionalExposureCents: 25000,
      budgetWarningThresholdBps: 8000,
      existingRewardPolicyOnStop: 'honor_issued_valid',
      serviceFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      defaultIncrementalityBps: 6000,
      defaultMarginBps: 6500,
      internalNotes: 'Test',
      pulseContext: { originalProblem: 'Test' },
      rewards: [
        {
          codePrefix: 'VCB',
          title: '$5 Off $20+',
          subtitle: 'Test',
          badgeLabel: '$5 OFF',
          isPriceDiscount: true,
          retailValueCents: 500,
          discountCents: 500,
          physicalCogsCents: 0,
          minSpendCents: 2000,
          distributionWeight: 100,
          maxInventory: 50,
          terms: ['Min $20'],
        },
      ],
      activateImmediately: true,
    });

    // Claim 1 reward while campaign_views_count remains 0 -> MUST mark campaignViewsAvailable = false!
    const claim = await issueServerReward(adapter, {
      merchantSlug: 'views-check-bistro',
      campaignSlug: 'untracked-views-offer',
      sessionTokenHash: hashBridgeToken('guest-untracked-1'),
      now: new Date('2026-06-10T18:00:00Z'),
    });
    assert.equal(claim.ok, true);

    const dash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: merch.merchantId,
      campaignId: camp.campaignId,
      now: new Date('2026-06-10T18:05:00Z'),
    });
    assert.ok(dash);
    assert.equal(dash.funnel.campaignViews, 0);
    assert.equal(dash.funnel.campaignViewsAvailable, false);
    assert.ok(dash.intelligence.verifiedObservations[0].detail.includes('unavailable'));

    const draft = await createCampaignReportDraft(adapter, adminId, {
      merchantId: merch.merchantId,
      campaignId: camp.campaignId,
      isFictionalTestData: true,
    });
    await approveCampaignReport(adapter, adminId, draft.id, {
      confirmHumanReview: true,
      confirmedReportId: draft.id,
      reviewerDisplayName: 'Todd, BaraTrust',
    });
    const stored = await loadStoredCampaignReport(adapter, draft.id, merch.merchantId);
    assert.ok(stored);
    const html = renderMerchantReportHtml(stored);
    assert.ok(html.includes('<tr><td>Campaign Page Views</td><td class="num">Unavailable</td></tr>'));
  } finally {
    await db.close();
  }
});
