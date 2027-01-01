import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '@/db/bridge-pool';
import { createSignedGuestSessionToken } from '@/lib/bridge/codes';
import { DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG } from '@/lib/bridge/cooldown';
import { parseBridgeScannedInput } from '@/lib/bridge/qr';
import {
  createSignedPrivateCampaignInviteToken,
  evaluateProductionCustomerCampaignAccess,
  evaluateProductionStaffConsoleAccess,
  resolveBridgeProductionAccessConfig,
  verifySignedPrivateCampaignInviteToken,
} from '@/lib/bridge/production-access';
import {
  getGlobalBridgeEmergencyState,
  setGlobalBridgeEmergencyShutdown,
} from '@/lib/bridge/emergency-shutdown';
import {
  buildSanitizedOperationalErrorEvent,
  resolveBridgeMonitoringConfig,
  sanitizeBridgeMonitoringEvent,
} from '@/lib/bridge/monitoring';
import {
  getCustomerCampaignSessionState,
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
} from '@/lib/bridge/transactions';
import {
  isAnonymousBridgeCustomerRoute,
  shouldBypassClerkForBridgeReadinessProbe,
} from '@/middleware';
import { isAllowedBridgeStagingRoute } from '@/lib/bridge/staging-guard';
import { GET as healthRouteGet } from '@/app/api/bridge/health/route';
import { GET as readinessRouteGet } from '@/app/api/bridge/health/ready/route';
import {
  evaluateBridgeLiveness,
  evaluateBridgeReadiness,
  isReadinessProbeTokenAuthorized,
} from '@/lib/bridge/health-probes';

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

test('Phase 4B.1: Default-closed private production access enforces allowlists, signed invites, leadership public gate, and public demo preservation', () => {
  const prodSecret = 'prod-test-secret-0123456789abcdef0123456789abcdef';
  const prodBase: Record<string, string | undefined> = {
    VERCEL_ENV: 'production',
    BRIDGE_RUNTIME_ENV: 'production',
    BRIDGE_PRODUCTION_DB_ENABLED: 'true',
    BRIDGE_SESSION_SECRET: prodSecret,
  };

  // 1. Default-closed when mode is omitted
  const defaultCfg = resolveBridgeProductionAccessConfig(prodBase);
  assert.equal(defaultCfg.effectiveMode, 'closed');
  assert.equal(
    evaluateProductionCustomerCampaignAccess({
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      env: prodBase,
    }).httpStatus,
    404
  );
  assert.equal(
    evaluateProductionStaffConsoleAccess({
      principal: {
        clerkUserId: 'user_op_1',
        email: 'todd@example.test',
        displayName: 'Todd',
        isBaratrustAdmin: true,
        memberships: [],
      },
      activeMerchantSlugs: [],
      env: prodBase,
    }).httpStatus,
    403
  );

  // 2. public_campaigns without explicit BRIDGE_PUBLIC_CAMPAIGNS_APPROVED=true MUST stay closed!
  const unapprovedPublicEnv = {
    ...prodBase,
    BRIDGE_PRODUCTION_ACCESS_MODE: 'public_campaigns',
  };
  assert.equal(resolveBridgeProductionAccessConfig(unapprovedPublicEnv).effectiveMode, 'closed');
  assert.equal(
    evaluateProductionCustomerCampaignAccess({
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      env: unapprovedPublicEnv,
    }).allowed,
    false
  );

  // 3. private_allowlist mode: explicit merchant slugs (wildcards rejected), signed customer invite tokens, operator + allowlisted staff
  const privateEnv: Record<string, string | undefined> = {
    ...prodBase,
    BRIDGE_PRODUCTION_ACCESS_MODE: 'private_allowlist',
    BRIDGE_PRIVATE_ALLOWED_MERCHANT_SLUGS: 'pilot-coffee, *, invalid slug',
  };
  const privateCfg = resolveBridgeProductionAccessConfig(privateEnv);
  assert.equal(privateCfg.effectiveMode, 'private_allowlist');
  assert.deepEqual(privateCfg.allowedMerchantSlugs, ['pilot-coffee']);

  const now = new Date('2027-01-10T15:00:00.000Z');
  const validInvite = createSignedPrivateCampaignInviteToken({
    merchantSlug: 'pilot-coffee',
    campaignSlug: 'midweek-offer',
    expiresAtIso: '2027-01-11T15:00:00.000Z',
    issuedLabel: 'internal-acceptance',
    env: privateEnv,
  });

  // Unauthorized public visitor without invite -> 404
  assert.equal(
    evaluateProductionCustomerCampaignAccess({
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      privateInviteToken: null,
      now,
      env: privateEnv,
    }).httpStatus,
    404
  );

  // Valid signed invite -> allowed for matching merchant + campaign ONLY
  assert.equal(
    evaluateProductionCustomerCampaignAccess({
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      privateInviteToken: validInvite,
      now,
      env: privateEnv,
    }).allowed,
    true
  );

  // Wrong campaign / tampered / expired / wrong merchant -> strictly denied (404)
  assert.equal(
    verifySignedPrivateCampaignInviteToken(validInvite, {
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'other-campaign',
      now,
      env: privateEnv,
    }).reason,
    'scope_mismatch'
  );
  assert.equal(
    verifySignedPrivateCampaignInviteToken(validInvite + 'x', {
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      now,
      env: privateEnv,
    }).reason,
    'invalid_signature'
  );
  assert.equal(
    verifySignedPrivateCampaignInviteToken(validInvite, {
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      now: new Date('2027-01-12T00:00:00.000Z'),
      env: privateEnv,
    }).reason,
    'expired'
  );
  assert.equal(
    evaluateProductionCustomerCampaignAccess({
      merchantSlug: 'other-bistro',
      campaignSlug: 'midweek-offer',
      privateInviteToken: validInvite,
      now,
      env: privateEnv,
    }).httpStatus,
    404
  );

  // Staff console access: Operator allowed; allowlisted merchant staff allowed; non-allowlisted merchant staff denied (403)
  assert.equal(
    evaluateProductionStaffConsoleAccess({
      principal: {
        clerkUserId: 'user_op_1',
        email: 'todd@example.test',
        displayName: 'Todd',
        isBaratrustAdmin: true,
        memberships: [],
      },
      activeMerchantSlugs: [],
      env: privateEnv,
    }).allowed,
    true
  );
  const allowedStaff = evaluateProductionStaffConsoleAccess({
    principal: {
      clerkUserId: 'user_staff_1',
      email: 'owner@pilot-coffee.test',
      displayName: 'Pilot Owner',
      isBaratrustAdmin: false,
      memberships: [],
    },
    activeMerchantSlugs: ['pilot-coffee', 'other-bistro'],
    env: privateEnv,
  });
  assert.equal(allowedStaff.allowed, true);
  assert.deepEqual(allowedStaff.authorizedMerchantSlugs, ['pilot-coffee']);

  assert.equal(
    evaluateProductionStaffConsoleAccess({
      principal: {
        clerkUserId: 'user_staff_2',
        email: 'owner@other-bistro.test',
        displayName: 'Other Owner',
        isBaratrustAdmin: false,
        memberships: [],
      },
      activeMerchantSlugs: ['other-bistro'],
      env: privateEnv,
    }).httpStatus,
    403
  );

  // 4. Approved public_campaigns mode opens customer access cleanly
  const approvedPublicEnv: Record<string, string | undefined> = {
    ...prodBase,
    BRIDGE_PRODUCTION_ACCESS_MODE: 'public_campaigns',
    BRIDGE_PUBLIC_CAMPAIGNS_APPROVED: 'true',
  };
  assert.equal(
    evaluateProductionCustomerCampaignAccess({
      merchantSlug: 'pilot-coffee',
      campaignSlug: 'midweek-offer',
      env: approvedPublicEnv,
    }).allowed,
    true
  );

  // 5. Public Bridge fictional demo cooldown & health route routing preserved
  assert.equal(DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG.policy, 'demo_mode');
  assert.equal(DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG.cooldownSeconds, 300);
  assert.equal(isAnonymousBridgeCustomerRoute('/api/bridge/health'), true);
  assert.equal(isAnonymousBridgeCustomerRoute('/api/bridge/health/ready'), false);
  assert.equal(
    shouldBypassClerkForBridgeReadinessProbe(
      '/api/bridge/health/ready',
      new Headers({ 'x-bridge-readiness-token': 'probe-token-0123456789abcdef' })
    ),
    true
  );
  assert.equal(
    shouldBypassClerkForBridgeReadinessProbe('/api/bridge/health/ready', new Headers()),
    false
  );
  assert.equal(isAllowedBridgeStagingRoute('/api/bridge/health'), true);
  assert.equal(isAllowedBridgeStagingRoute('/api/bridge/health/ready'), true);
});

test('Phase 4B.1: Database-backed real-time global & merchant emergency shutdown halts issuance/redemption without redeploy, preserves historical transactions, and recovers cleanly', async () => {
  const { db, adapter } = await setupMigratedPglite();

  const opRes = await db.query<{ id: string }>(
    `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
     VALUES ('clerk_op_4b1', 'op4b1@example.test', 'Operator 4B1', true)
     RETURNING id`
  );
  const operatorId = opRes.rows[0].id;

  async function seedMerchant(slug: string, name: string) {
    const m = await db.query<{ id: string }>(
      `INSERT INTO bridge_merchants (slug, business_name, industry_label, status)
       VALUES ($1, $2, 'Hospitality', 'active') RETURNING id`,
      [slug, name]
    );
    const l = await db.query<{ id: string }>(
      `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, 'Main Floor', '100 Main', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true) RETURNING id`,
      [m.rows[0].id]
    );
    const c = await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents, campaign_issuance_cap)
       VALUES ($1, $2, 'midweek', 'Midweek Offer', 'guaranteed-offer', 'active', 'America/Kentucky/Louisville', '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 50000, 50) RETURNING id`,
      [m.rows[0].id, l.rows[0].id]
    );
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, headline, subheadline, cta_label, eligible_weekdays, window_start_minute, window_end_minute, participation_policy, cooldown_seconds, allow_multiple_outstanding, reward_expiry_days)
       VALUES ($1, $2, '$10 Off $55+', 'Sub', 'Claim', '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'rolling_24h', 86400, false, 14)`,
      [c.rows[0].id, m.rows[0].id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, subtitle, badge_label, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, distribution_weight, max_inventory, terms_json, is_active)
       VALUES ($1, $2, 'TST', '$10 Off $55+', 'Sub', '$10 OFF', true, 1000, 1000, 0, 5500, 100, 50, '["Single use"]'::jsonb, true)`,
      [c.rows[0].id, m.rows[0].id]
    );
    return { merchantId: m.rows[0].id, locationId: l.rows[0].id, campaignId: c.rows[0].id, slug };
  }

  const mAlpha = await seedMerchant('alpha-lounge', 'Alpha Lounge');
  const mBeta = await seedMerchant('beta-bistro', 'Beta Bistro');

  const now = new Date('2027-01-10T18:00:00.000Z');
  const sessAlpha1 = createSignedGuestSessionToken({ now }).sessionTokenHash;
  const sessAlpha2 = createSignedGuestSessionToken({ now }).sessionTokenHash;
  const sessBeta1 = createSignedGuestSessionToken({ now }).sessionTokenHash;
  const sessBeta2 = createSignedGuestSessionToken({ now }).sessionTokenHash;

  // Baseline: issue 1 reward on Alpha and 1 reward on Beta before emergency suspension
  const issuedAlpha = await issueServerReward(adapter, {
    merchantSlug: mAlpha.slug,
    campaignSlug: 'midweek',
    sessionTokenHash: sessAlpha1,
    now,
  });
  const issuedBeta = await issueServerReward(adapter, {
    merchantSlug: mBeta.slug,
    campaignSlug: 'midweek',
    sessionTokenHash: sessBeta1,
    now,
  });
  assert.equal(issuedAlpha.ok, true);
  assert.equal(issuedBeta.ok, true);
  if (!issuedAlpha.ok || !issuedBeta.ok) return;

  // 1. Trigger global emergency shutdown with policy = 'honor_issued_valid'
  const suspHonor = await setGlobalBridgeEmergencyShutdown(adapter, operatorId, {
    action: 'suspend',
    existingRewardPolicy: 'honor_issued_valid',
    reason: 'Local Phase 4B.1 test — halt new claims while honoring issued passes',
    now: new Date('2027-01-10T18:01:00.000Z'),
  });
  assert.equal(suspHonor.suspended, true);
  assert.equal(suspHonor.existingRewardPolicy, 'honor_issued_valid');

  // New claims on BOTH merchants are immediately blocked!
  const blockedAlphaNew = await issueServerReward(adapter, {
    merchantSlug: mAlpha.slug,
    campaignSlug: 'midweek',
    sessionTokenHash: sessAlpha2,
    now: new Date('2027-01-10T18:02:00.000Z'),
  });
  const blockedBetaNew = await issueServerReward(adapter, {
    merchantSlug: mBeta.slug,
    campaignSlug: 'midweek',
    sessionTokenHash: sessBeta2,
    now: new Date('2027-01-10T18:02:00.000Z'),
  });
  assert.equal(blockedAlphaNew.ok, false);
  assert.equal(blockedBetaNew.ok, false);
  if (!blockedAlphaNew.ok && !blockedBetaNew.ok) {
    assert.equal(blockedAlphaNew.reason, 'campaign_paused');
    assert.equal(blockedBetaNew.reason, 'campaign_paused');
  }

  // Previously issued pass on Alpha STILL displays available & redeems cleanly under honor_issued_valid!
  const lookupAlphaHonor = await lookupRewardForMerchant(adapter, {
    merchantId: mAlpha.merchantId,
    locationId: mAlpha.locationId,
    parsedInput: parseBridgeScannedInput(issuedAlpha.reward.manualCode),
    now: new Date('2027-01-10T18:02:30.000Z'),
  });
  assert.equal(lookupAlphaHonor.canRedeem, true);
  const redeemAlphaHonor = await recordAtomicRedemptionAndTransaction(adapter, {
    merchantId: mAlpha.merchantId,
    locationId: mAlpha.locationId,
    campaignId: mAlpha.campaignId,
    issuedRewardId: issuedAlpha.reward.issuedRewardId,
    redeemedByUserId: operatorId,
    idempotencyKey: 'idem-4b1-alpha-honor',
    subtotalCents: 6500,
    now: new Date('2027-01-10T18:02:45.000Z'),
  });
  assert.equal(redeemAlphaHonor.ok, true);

  // 2. Escalate global emergency shutdown to policy = 'suspend_all_redemptions'
  const suspAll = await setGlobalBridgeEmergencyShutdown(adapter, operatorId, {
    action: 'suspend',
    existingRewardPolicy: 'suspend_all_redemptions',
    reason: 'Local Phase 4B.1 test — halt all claims and counter redemptions globally',
    now: new Date('2027-01-10T18:05:00.000Z'),
  });
  assert.equal(suspAll.suspended, true);
  assert.equal(suspAll.existingRewardPolicy, 'suspend_all_redemptions');

  // Previously issued Beta pass is now blocked from lookup/redemption and shown temporarily_unavailable!
  const betaSessDuringAll = await getCustomerCampaignSessionState(adapter, {
    merchantSlug: mBeta.slug,
    campaignSlug: 'midweek',
    sessionTokenHash: sessBeta1,
    now: new Date('2027-01-10T18:05:30.000Z'),
  });
  assert.equal(betaSessDuringAll.found, true);
  if (betaSessDuringAll.found) {
    assert.equal(betaSessDuringAll.activeReward?.effectiveStatus, 'temporarily_unavailable');
    assert.equal(betaSessDuringAll.claimAvailability.canClaim, false);
  }

  const lookupBetaSuspended = await lookupRewardForMerchant(adapter, {
    merchantId: mBeta.merchantId,
    locationId: mBeta.locationId,
    parsedInput: parseBridgeScannedInput(issuedBeta.reward.manualCode),
    now: new Date('2027-01-10T18:05:30.000Z'),
  });
  assert.equal(lookupBetaSuspended.canRedeem, false);
  assert.equal(lookupBetaSuspended.statusCode, 'campaign_paused');

  const redeemBetaSuspended = await recordAtomicRedemptionAndTransaction(adapter, {
    merchantId: mBeta.merchantId,
    locationId: mBeta.locationId,
    campaignId: mBeta.campaignId,
    issuedRewardId: issuedBeta.reward.issuedRewardId,
    redeemedByUserId: operatorId,
    idempotencyKey: 'idem-4b1-beta-blocked',
    subtotalCents: 6500,
    now: new Date('2027-01-10T18:05:45.000Z'),
  });
  assert.equal(redeemBetaSuspended.ok, false);
  if (!redeemBetaSuspended.ok) {
    assert.equal(redeemBetaSuspended.reason, 'campaign_paused');
  }

  // 3. Lift global emergency shutdown -> normal issuance & Beta pass redemption immediately resume!
  const resumed = await setGlobalBridgeEmergencyShutdown(adapter, operatorId, {
    action: 'resume',
    reason: 'Incident resolved — resuming normal Bridge operations',
    now: new Date('2027-01-10T18:10:00.000Z'),
  });
  assert.equal(resumed.suspended, false);
  assert.equal((await getGlobalBridgeEmergencyState(adapter)).suspended, false);

  const redeemBetaResumed = await recordAtomicRedemptionAndTransaction(adapter, {
    merchantId: mBeta.merchantId,
    locationId: mBeta.locationId,
    campaignId: mBeta.campaignId,
    issuedRewardId: issuedBeta.reward.issuedRewardId,
    redeemedByUserId: operatorId,
    idempotencyKey: 'idem-4b1-beta-resumed',
    subtotalCents: 6500,
    now: new Date('2027-01-10T18:11:00.000Z'),
  });
  assert.equal(redeemBetaResumed.ok, true);

  const newBetaAfterResume = await issueServerReward(adapter, {
    merchantSlug: mBeta.slug,
    campaignSlug: 'midweek',
    sessionTokenHash: sessBeta2,
    now: new Date('2027-01-10T18:12:00.000Z'),
  });
  assert.equal(newBetaAfterResume.ok, true);

  // Verify historical Alpha transaction remained 100% intact throughout suspend/resume cycle
  const txRows = await db.query<{ merchant_id: string; net_paid_cents: number; status: string }>(
    `SELECT merchant_id, net_paid_cents, status FROM bridge_transactions ORDER BY created_at ASC`
  );
  assert.equal(txRows.rows.length, 2);
  assert.equal(Number(txRows.rows[0].net_paid_cents), 5500);
  assert.equal(Number(txRows.rows[1].net_paid_cents), 5500);

  await db.close();
});

test('Phase 4B.1: Minimal /api/bridge/health leaks zero sensitive diagnostics and monitoring stays disabled-by-default with strict data scrubbing', async () => {
  // 1. Lightweight liveness endpoint returns minimal JSON with ZERO DB queries and zero secret/host leakage
  const res = await healthRouteGet();
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  const rawBody = await res.text();
  const parsed = JSON.parse(rawBody);
  assert.equal(parsed.service, 'baratrust-bridge');
  assert.equal(parsed.probe, 'liveness');
  assert.equal(parsed.databaseChecked, false);
  assert.equal(parsed.commercialAvailabilityVerified, false);
  assert.ok(['alive', 'misconfigured'].includes(parsed.status));
  assert.ok(parsed.checks && typeof parsed.checks.runtimeGuard === 'string');
  for (const forbidden of ['postgres://', 'postgresql://', 'sk_test_', 'sk_live_', 'neon.tech', 'clerk.accounts.dev', 'DATABASE_URL', 'BRIDGE_SESSION_SECRET']) {
    assert.equal(rawBody.includes(forbidden), false, `Health endpoint must never leak ${forbidden}`);
  }

  // 1B. Pure liveness never executes DB calls even in production mode; readiness rejects unauth & query-param tokens
  const prodLiveness = evaluateBridgeLiveness({
    VERCEL_ENV: 'production',
    BRIDGE_RUNTIME_ENV: 'production',
    BRIDGE_PRODUCTION_DB_ENABLED: 'false',
  });
  assert.equal(prodLiveness.httpStatus, 200);
  assert.equal(prodLiveness.payload.databaseChecked, false);
  assert.equal(prodLiveness.payload.commercialAvailabilityVerified, false);

  const unauthReady = await readinessRouteGet(new Request('http://localhost/api/bridge/health/ready'));
  assert.equal(unauthReady.status, 401);

  const queryParamTokenReady = await readinessRouteGet(
    new Request('http://localhost/api/bridge/health/ready?token=never-allow-in-query-string-1234567890')
  );
  assert.equal(queryParamTokenReady.status, 400);

  const probeSecret = 'bridge-readiness-probe-secret-0123456789abcdef';
  assert.equal(
    isReadinessProbeTokenAuthorized(
      new Request('http://localhost/api/bridge/health/ready', {
        headers: { 'x-bridge-readiness-token': probeSecret },
      }),
      { BRIDGE_READINESS_PROBE_TOKEN: probeSecret }
    ),
    true
  );
  assert.equal(
    isReadinessProbeTokenAuthorized(
      new Request('http://localhost/api/bridge/health/ready', {
        headers: { 'x-bridge-readiness-token': 'wrong-token' },
      }),
      { BRIDGE_READINESS_PROBE_TOKEN: probeSecret }
    ),
    false
  );

  // 1C. Readiness distinguishes ready vs honor_issued_valid vs suspend_all_redemptions vs DB failure cleanly
  const { db: rDb, adapter: rAdapter } = await setupMigratedPglite();
  const rOpId = (
    await rDb.query<{ id: string }>(
      `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
       VALUES ('clerk_op_ready', 'opready@example.test', 'Op Ready', true) RETURNING id`
    )
  ).rows[0].id;
  const rEnv = {
    VERCEL_ENV: 'production',
    BRIDGE_RUNTIME_ENV: 'production',
    BRIDGE_PRODUCTION_DB_ENABLED: 'true',
    BRIDGE_PRODUCTION_ACCESS_MODE: 'private_allowlist',
    BRIDGE_DATABASE_URL: 'postgresql://local/test',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_mock',
    CLERK_SECRET_KEY: 'sk_live_mock',
    BRIDGE_SESSION_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
  };
  const rNormal = await evaluateBridgeReadiness({ adapter: rAdapter, env: rEnv });
  assert.equal(rNormal.httpStatus, 200);
  assert.equal(rNormal.payload.status, 'ready');
  assert.equal(rNormal.payload.commercialIssuanceAvailable, true);
  assert.equal(rNormal.payload.commercialRedemptionAvailable, true);

  await setGlobalBridgeEmergencyShutdown(rAdapter, rOpId, {
    action: 'suspend',
    existingRewardPolicy: 'honor_issued_valid',
    reason: 'Test readiness honor_issued_valid',
  });
  const rHonor = await evaluateBridgeReadiness({ adapter: rAdapter, env: rEnv });
  assert.equal(rHonor.httpStatus, 200);
  assert.equal(rHonor.payload.status, 'suspended');
  assert.equal(rHonor.payload.commercialIssuanceAvailable, false);
  assert.equal(rHonor.payload.commercialRedemptionAvailable, true);
  const rHonorStrict = await evaluateBridgeReadiness({
    adapter: rAdapter,
    env: rEnv,
    failOnSuspended: true,
  });
  assert.equal(rHonorStrict.httpStatus, 503);

  await setGlobalBridgeEmergencyShutdown(rAdapter, rOpId, {
    action: 'suspend',
    existingRewardPolicy: 'suspend_all_redemptions',
    reason: 'Test readiness suspend_all_redemptions',
  });
  const rSuspendAll = await evaluateBridgeReadiness({ adapter: rAdapter, env: rEnv });
  assert.equal(rSuspendAll.payload.status, 'suspended');
  assert.equal(rSuspendAll.payload.commercialIssuanceAvailable, false);
  assert.equal(rSuspendAll.payload.commercialRedemptionAvailable, false);
  const rSuspendAllStrict = await evaluateBridgeReadiness({
    adapter: rAdapter,
    env: rEnv,
    failOnSuspended: true,
  });
  assert.equal(rSuspendAllStrict.httpStatus, 503);
  assert.equal(rSuspendAllStrict.payload.ok, false);

  // Reactivation restores ready (even with failOnSuspended=true)
  await setGlobalBridgeEmergencyShutdown(rAdapter, rOpId, {
    action: 'resume',
    reason: 'Test readiness reactivation',
  });
  const rReactivated = await evaluateBridgeReadiness({
    adapter: rAdapter,
    env: rEnv,
    failOnSuspended: true,
  });
  assert.equal(rReactivated.httpStatus, 200);
  assert.equal(rReactivated.payload.ok, true);
  assert.equal(rReactivated.payload.status, 'ready');
  assert.equal(rReactivated.payload.commercialIssuanceAvailable, true);
  assert.equal(rReactivated.payload.commercialRedemptionAvailable, true);

  // Commercial access closed (DB connected) reports status='closed' and commercial availability false
  const rClosedWithDb = await evaluateBridgeReadiness({
    adapter: rAdapter,
    env: { ...rEnv, BRIDGE_PRODUCTION_ACCESS_MODE: 'closed' },
  });
  assert.equal(rClosedWithDb.httpStatus, 200);
  assert.equal(rClosedWithDb.payload.ok, true);
  assert.equal(rClosedWithDb.payload.status, 'closed');
  assert.equal(rClosedWithDb.payload.accessMode, 'closed');
  assert.equal(rClosedWithDb.payload.databaseChecked, true);
  assert.equal(rClosedWithDb.payload.commercialAvailabilityVerified, true);
  assert.equal(rClosedWithDb.payload.commercialIssuanceAvailable, false);
  assert.equal(rClosedWithDb.payload.commercialRedemptionAvailable, false);

  // Commercial access closed (default production with DB disabled) reports status='closed' and databaseChecked=false
  const rClosedNoDb = await evaluateBridgeReadiness({
    adapter: null,
    env: {
      VERCEL_ENV: 'production',
      BRIDGE_RUNTIME_ENV: 'production',
      BRIDGE_PRODUCTION_DB_ENABLED: 'false',
    },
  });
  assert.equal(rClosedNoDb.httpStatus, 200);
  assert.equal(rClosedNoDb.payload.status, 'closed');
  assert.equal(rClosedNoDb.payload.databaseChecked, false);
  assert.equal(rClosedNoDb.payload.checks.database, 'unconfigured');
  assert.equal(rClosedNoDb.payload.commercialAvailabilityVerified, false);
  assert.equal(rClosedNoDb.payload.commercialIssuanceAvailable, false);
  assert.equal(rClosedNoDb.payload.commercialRedemptionAvailable, false);

  // Database unavailable (connection error) reports HTTP 503 degraded with zero secret leakage
  const brokenAdapter: BridgeTransactionAdapter = {
    async executeInTransaction() {
      throw new Error('connect ECONNREFUSED postgresql://user:secret@127.0.0.1:5432/db');
    },
  };
  const rDbDown = await evaluateBridgeReadiness({ adapter: brokenAdapter, env: rEnv });
  assert.equal(rDbDown.httpStatus, 503);
  assert.equal(rDbDown.payload.ok, false);
  assert.equal(rDbDown.payload.status, 'degraded');
  assert.equal(rDbDown.payload.databaseChecked, true);
  assert.equal(rDbDown.payload.checks.database, 'fail');
  assert.equal(rDbDown.payload.checks.emergencyShutdown, 'unavailable');
  assert.equal(rDbDown.payload.commercialAvailabilityVerified, false);
  assert.equal(rDbDown.payload.commercialIssuanceAvailable, false);
  assert.equal(rDbDown.payload.commercialRedemptionAvailable, false);
  assert.equal(JSON.stringify(rDbDown.payload).includes('ECONNREFUSED'), false);

  // Database required (BRIDGE_PRODUCTION_DB_ENABLED=true) but adapter null -> HTTP 503 degraded
  const rDbMissing = await evaluateBridgeReadiness({ adapter: null, env: rEnv });
  assert.equal(rDbMissing.httpStatus, 503);
  assert.equal(rDbMissing.payload.status, 'degraded');
  assert.equal(rDbMissing.payload.databaseChecked, false);
  assert.equal(rDbMissing.payload.checks.database, 'unconfigured');
  assert.equal(rDbMissing.payload.commercialIssuanceAvailable, false);
  assert.equal(rDbMissing.payload.commercialRedemptionAvailable, false);

  // Route handler handles missing DB URL cleanly (503 degraded JSON instead of uncaught HTTP 500)
  const savedEnv = {
    VERCEL_ENV: process.env.VERCEL_ENV,
    BRIDGE_RUNTIME_ENV: process.env.BRIDGE_RUNTIME_ENV,
    BRIDGE_PRODUCTION_DB_ENABLED: process.env.BRIDGE_PRODUCTION_DB_ENABLED,
    BRIDGE_PRODUCTION_ACCESS_MODE: process.env.BRIDGE_PRODUCTION_ACCESS_MODE,
    BRIDGE_READINESS_PROBE_TOKEN: process.env.BRIDGE_READINESS_PROBE_TOKEN,
    BRIDGE_DATABASE_URL: process.env.BRIDGE_DATABASE_URL,
    BRIDGE_LOCAL_DATABASE_URL: process.env.BRIDGE_LOCAL_DATABASE_URL,
    DATABASE_URL: process.env.DATABASE_URL,
  };
  try {
    process.env.VERCEL_ENV = 'production';
    process.env.BRIDGE_RUNTIME_ENV = 'production';
    process.env.BRIDGE_PRODUCTION_DB_ENABLED = 'true';
    process.env.BRIDGE_PRODUCTION_ACCESS_MODE = 'private_allowlist';
    process.env.BRIDGE_READINESS_PROBE_TOKEN = probeSecret;
    delete process.env.BRIDGE_DATABASE_URL;
    delete process.env.BRIDGE_LOCAL_DATABASE_URL;
    delete process.env.DATABASE_URL;
    const degradedRouteRes = await readinessRouteGet(
      new Request('http://localhost/api/bridge/health/ready', {
        headers: { 'x-bridge-readiness-token': probeSecret },
      })
    );
    assert.equal(degradedRouteRes.status, 503);
    const degradedRouteJson = await degradedRouteRes.json();
    assert.equal(degradedRouteJson.status, 'degraded');
    assert.equal(degradedRouteJson.commercialIssuanceAvailable, false);
    assert.equal(degradedRouteJson.commercialRedemptionAvailable, false);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  await rDb.close();

  // 2. Monitoring disabled by default (and unconditionally disabled under NODE_ENV=test)
  const defaultMon = resolveBridgeMonitoringConfig({
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
  });
  assert.equal(defaultMon.enabled, false);
  assert.equal(defaultMon.provider, 'none');

  const testMon = resolveBridgeMonitoringConfig({
    NODE_ENV: 'test',
    BRIDGE_MONITORING_ENABLED: 'true',
    BRIDGE_SENTRY_DSN: 'https://abc123@o12345.ingest.sentry.io/67890',
  });
  assert.equal(testMon.enabled, false);

  // 3. Sensitive-data filter scrubs secrets, cookies, reward codes, QR payloads, emails, phones, IPs, and hostnames
  const scrubbed = sanitizeBridgeMonitoringEvent({
    authorization: 'Bearer sk_live_supersecret999',
    cookie: 'bt_bridge_sess=v2.abc.def',
    manualCode: 'RVL-7K9M-4P2W',
    note: 'Failed connecting to postgresql://user:pass@ep-cool-123.us-east-2.aws.neon.tech/db for jane@example.com (502-555-0199) code RVL-7K9M-4P2W qr BTR:bt_r_abc123xyz ?invite=tok123&_vercel_share=xyz 192.168.1.44',
  }) as Record<string, string>;

  assert.equal(scrubbed.authorization, '[REDACTED]');
  assert.equal(scrubbed.cookie, '[REDACTED]');
  assert.equal(scrubbed.manualCode, '[REDACTED]');
  assert.equal(scrubbed.note.includes('postgresql://'), false);
  assert.equal(scrubbed.note.includes('neon.tech'), false);
  assert.equal(scrubbed.note.includes('jane@example.com'), false);
  assert.equal(scrubbed.note.includes('502-555-0199'), false);
  assert.equal(scrubbed.note.includes('RVL-7K9M-4P2W'), false);
  assert.equal(scrubbed.note.includes('bt_r_abc123xyz'), false);
  assert.equal(scrubbed.note.includes('tok123'), false);
  assert.equal(scrubbed.note.includes('192.168.1.44'), false);

  const opEvt = buildSanitizedOperationalErrorEvent({
    eventCode: 'BRIDGE_DB_RETRY',
    error: new Error('Connection failed to ep-secret.neon.tech with sk_test_abc123456'),
    context: { email: 'cashier@merchant.test', campaignId: 'camp-1' },
  });
  assert.equal(opEvt.emittedToExternalProvider, false);
  assert.equal(JSON.stringify(opEvt).includes('neon.tech'), false);
  assert.equal(JSON.stringify(opEvt).includes('sk_test_'), false);
  assert.equal(JSON.stringify(opEvt).includes('cashier@merchant.test'), false);
});
