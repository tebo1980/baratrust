import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '@/db/bridge-pool';
import {
  DEFAULT_MERCHANT_PARTICIPATION_CONFIG,
  DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
} from '@/lib/bridge/cooldown';
import { createSignedGuestSessionToken } from '@/lib/bridge/codes';
import { parseBridgeScannedInput } from '@/lib/bridge/qr';
import {
  applyTemporaryStagingCooldownOverrideToPolicy,
  MAX_STAGING_COOLDOWN_OVERRIDE_HOURS,
  MAX_STAGING_COOLDOWN_OVERRIDE_MS,
  resolveTemporaryStagingCooldownOverride,
  STAGING_COOLDOWN_OVERRIDE_NOTICE,
  STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE,
} from '@/lib/bridge/staging-cooldown-override';
import {
  getCustomerCampaignSessionState,
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
} from '@/lib/bridge/transactions';
import { restoreStagingCooldownOverride } from '@/lib/bridge/operator-service';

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

async function seedTwoSyntheticCampaigns(db: PGlite) {
  const merchRes = await db.query<{ id: string }>(
    `INSERT INTO bridge_merchants (slug, business_name, industry_label, status)
     VALUES ('synth-riverview-test', 'Synth Riverview Staging Test', 'Entertainment', 'active')
     RETURNING id`
  );
  const merchantId = merchRes.rows[0].id;

  const locRes = await db.query<{ id: string }>(
    `INSERT INTO bridge_locations (merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
     VALUES ($1, 'Main Bay Floor', '100 Test Way', 'Louisville', 'KY', '40202', 'America/Kentucky/Louisville', true)
     RETURNING id`,
    [merchantId]
  );
  const locationId = locRes.rows[0].id;

  const userRes = await db.query<{ id: string }>(
    `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
     VALUES ('clerk_synth_op_3f121', 'op3f121@example.test', 'Synth Operator', true)
     RETURNING id`
  );
  const operatorUserId = userRes.rows[0].id;

  const createCamp = async (slug: string, name: string, maxInventory: number, maxExpCents: number) => {
    const campRes = await db.query<{ id: string }>(
      `INSERT INTO bridge_campaigns (
         merchant_id, location_id, slug, name, experience_template, status,
         business_timezone, starts_at, ends_at, max_promotional_exposure_cents, campaign_issuance_cap
       )
       VALUES ($1, $2, $3, $4, 'guaranteed-offer', 'active', 'America/Kentucky/Louisville',
               '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', $5, $6)
       RETURNING id`,
      [merchantId, locationId, slug, name, maxExpCents, maxInventory]
    );
    const campaignId = campRes.rows[0].id;

    await db.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, headline, subheadline, cta_label,
         eligible_weekdays, window_start_minute, window_end_minute,
         participation_policy, cooldown_seconds, allow_multiple_outstanding, reward_expiry_days
       )
       VALUES ($1, $2, '$10 Off $55+ Visit', 'Synth Test', 'Claim Offer',
               '[0,1,2,3,4,5,6]'::jsonb, 0, 1439,
               'rolling_24h', 86400, false, 14)`,
      [campaignId, merchantId]
    );

    await db.query(
      `INSERT INTO bridge_reward_definitions (
         campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
         is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
         min_spend_cents, distribution_weight, max_inventory, terms_json, is_active
       )
       VALUES ($1, $2, 'RVL', '$10 Off $55+ Visit', 'Synth Test', '$10 OFF',
               true, 1000, 1000, 0, 5500, 100, $3, '["Single-use", "Min $55"]'::jsonb, true)`,
      [campaignId, merchantId, maxInventory]
    );
    return campaignId;
  };

  const targetCampaignId = await createCamp('synth-target-campaign', 'Targeted Campaign', 3, 3000);
  const otherCampaignId = await createCamp('synth-other-campaign', 'Non-Targeted Campaign', 10, 10000);
  return { merchantId, locationId, operatorUserId, targetCampaignId, otherCampaignId };
}

function withScopedOverrideEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = [
    'VERCEL_ENV',
    'BRIDGE_RUNTIME_ENV',
    'BRIDGE_STAGING_COOLDOWN_OVERRIDE_ENABLED',
    'BRIDGE_STAGING_COOLDOWN_OVERRIDE_MERCHANT_SLUG',
    'BRIDGE_STAGING_COOLDOWN_OVERRIDE_CAMPAIGN_SLUG',
    'BRIDGE_STAGING_COOLDOWN_OVERRIDE_ACTIVATED_AT',
    'BRIDGE_STAGING_COOLDOWN_OVERRIDE_EXPIRES_AT',
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    if (Object.prototype.hasOwnProperty.call(overrides, k)) {
      if (overrides[k] === undefined) delete process.env[k];
      else process.env[k] = overrides[k];
    }
  }
  return fn().finally(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test('Phase 3F.12.1: Production hard-block, single-campaign scoping, 48h cap, manual restore, and public demo isolation', () => {
  const activatedAt = '2027-01-01T01:30:00.000Z';
  const expiresAt48h = '2027-01-03T01:30:00.000Z';
  const baseStagingEnv: Record<string, string | undefined> = {
    VERCEL_ENV: 'preview',
    BRIDGE_RUNTIME_ENV: 'staging',
    BRIDGE_STAGING_COOLDOWN_OVERRIDE_ENABLED: 'true',
    BRIDGE_STAGING_COOLDOWN_OVERRIDE_MERCHANT_SLUG: 'riverview-links',
    BRIDGE_STAGING_COOLDOWN_OVERRIDE_CAMPAIGN_SLUG: 'midweek-play-and-save',
    BRIDGE_STAGING_COOLDOWN_OVERRIDE_ACTIVATED_AT: activatedAt,
    BRIDGE_STAGING_COOLDOWN_OVERRIDE_EXPIRES_AT: expiresAt48h,
  };

  // 1. Active strictly for targeted campaign in staging within 48h window
  const activeRes = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date('2027-01-01T12:00:00.000Z'),
    env: baseStagingEnv,
  });
  assert.equal(activeRes.active, true);
  assert.equal(activeRes.reason, 'active');
  assert.equal(activeRes.noticeText, STAGING_COOLDOWN_OVERRIDE_NOTICE);
  assert.equal(activeRes.noticeText, 'Testing Mode — Reward Cooldown Temporarily Disabled');
  assert.equal(activeRes.expiresAtIso, expiresAt48h);

  // 2. Hard-blocked in production even if all override env vars are accidentally copied
  const prodVercel = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date('2027-01-01T12:00:00.000Z'),
    env: { ...baseStagingEnv, VERCEL_ENV: 'production' },
  });
  assert.equal(prodVercel.active, false);
  assert.equal(prodVercel.reason, 'production_blocked');

  const prodRuntime = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date('2027-01-01T12:00:00.000Z'),
    env: { ...baseStagingEnv, VERCEL_ENV: undefined, BRIDGE_RUNTIME_ENV: 'production' },
  });
  assert.equal(prodRuntime.active, false);
  assert.equal(prodRuntime.reason, 'production_blocked');

  // 3. Single-campaign scoping & wildcard rejection
  const otherCamp = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'another-campaign',
    now: new Date('2027-01-01T12:00:00.000Z'),
    env: baseStagingEnv,
  });
  assert.equal(otherCamp.active, false);
  assert.equal(otherCamp.reason, 'campaign_not_targeted');

  const wildcardRes = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date('2027-01-01T12:00:00.000Z'),
    env: { ...baseStagingEnv, BRIDGE_STAGING_COOLDOWN_OVERRIDE_CAMPAIGN_SLUG: '*' },
  });
  assert.equal(wildcardRes.active, false);
  assert.equal(wildcardRes.reason, 'campaign_not_targeted');

  // 4. Hard 48-hour duration cap & exact automatic expiration
  assert.equal(MAX_STAGING_COOLDOWN_OVERRIDE_HOURS, 48);
  assert.equal(MAX_STAGING_COOLDOWN_OVERRIDE_MS, 48 * 3600 * 1000);
  const capped = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date('2027-01-02T01:30:00.000Z'),
    env: {
      ...baseStagingEnv,
      BRIDGE_STAGING_COOLDOWN_OVERRIDE_EXPIRES_AT: '2027-02-01T01:30:00.000Z',
    },
  });
  assert.equal(capped.active, true);
  assert.equal(capped.expiresAtIso, expiresAt48h, 'Must hard-cap expiration at activatedAt + 48h');

  const expiredExact = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date(expiresAt48h),
    env: baseStagingEnv,
  });
  assert.equal(expiredExact.active, false);
  assert.equal(expiredExact.reason, 'expired');

  // 5. Manual early restoration immediately disables override
  const manuallyRestored = resolveTemporaryStagingCooldownOverride({
    merchantSlug: 'riverview-links',
    campaignSlug: 'midweek-play-and-save',
    now: new Date('2027-01-01T12:00:00.000Z'),
    manuallyRestoredAtIso: '2027-01-01T06:00:00.000Z',
    env: baseStagingEnv,
  });
  assert.equal(manuallyRestored.active, false);
  assert.equal(manuallyRestored.reason, 'manually_restored');

  // 6. Preserves allowMultipleOutstanding = false and leaves public website demo cooldown untouched (300s)
  const applied = applyTemporaryStagingCooldownOverrideToPolicy(
    DEFAULT_MERCHANT_PARTICIPATION_CONFIG,
    activeRes
  );
  assert.equal(applied.effectivePolicyConfig.cooldownSeconds, 0);
  assert.equal(applied.effectivePolicyConfig.allowMultipleOutstanding, false);
  assert.equal(applied.ignoreStoredNextEligibleAt, true);
  assert.equal(DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG.policy, 'demo_mode');
  assert.equal(DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG.cooldownSeconds, 300);
});

test('Phase 3F.12.1: End-to-end PostgreSQL verification of immediate repeat claims, distinct codes, concurrency, single-use redemption, automatic 48h expiry, and manual restoration', async () => {
  const { db, adapter } = await setupMigratedPglite();
  const { merchantId, locationId, operatorUserId, targetCampaignId, otherCampaignId } =
    await seedTwoSyntheticCampaigns(db);

  const activatedAt = '2027-01-01T01:30:00.000Z';
  const expiresAt48h = '2027-01-03T01:30:00.000Z';
  const sessionHash = createSignedGuestSessionToken({ now: new Date(activatedAt) }).sessionTokenHash;

  await withScopedOverrideEnv(
    {
      VERCEL_ENV: 'preview',
      BRIDGE_RUNTIME_ENV: 'staging',
      BRIDGE_STAGING_COOLDOWN_OVERRIDE_ENABLED: 'true',
      BRIDGE_STAGING_COOLDOWN_OVERRIDE_MERCHANT_SLUG: 'synth-riverview-test',
      BRIDGE_STAGING_COOLDOWN_OVERRIDE_CAMPAIGN_SLUG: 'synth-target-campaign',
      BRIDGE_STAGING_COOLDOWN_OVERRIDE_ACTIVATED_AT: activatedAt,
      BRIDGE_STAGING_COOLDOWN_OVERRIDE_EXPIRES_AT: expiresAt48h,
    },
    async () => {
      const t1 = new Date('2027-01-01T02:00:00.000Z');

      // Step 1: Issue Pass #1 on targeted campaign
      const claim1 = await issueServerReward(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: t1,
      });
      assert.equal(claim1.ok, true);
      if (!claim1.ok) return;
      assert.equal(claim1.newlyIssued, true);
      assert.equal(claim1.stagingCooldownOverride?.active, true);
      assert.equal(
        claim1.stagingCooldownOverride?.noticeText,
        'Testing Mode — Reward Cooldown Temporarily Disabled'
      );

      // Step 2: Outstanding unredeemed Pass #1 MUST still be restored without issuing a duplicate!
      const duplicateWhileActive = await issueServerReward(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-01T02:01:00.000Z'),
      });
      assert.equal(duplicateWhileActive.ok, true);
      if (!duplicateWhileActive.ok) return;
      assert.equal(duplicateWhileActive.newlyIssued, false);
      assert.equal(duplicateWhileActive.restoredReason, 'outstanding_reward_active');
      assert.equal(duplicateWhileActive.reward.issuedRewardId, claim1.reward.issuedRewardId);

      // Step 3: Redeem Pass #1 ($65 gross / $10 discount / $55 net)
      const redeem1 = await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId,
        locationId,
        campaignId: targetCampaignId,
        issuedRewardId: claim1.reward.issuedRewardId,
        redeemedByUserId: operatorUserId,
        idempotencyKey: 'idem-3f121-r1',
        subtotalCents: 6500,
        now: new Date('2027-01-01T02:02:00.000Z'),
      });
      assert.equal(redeem1.ok, true);

      // Step 4: Previously redeemed Pass #1 code remains strictly unusable (lookup + redeem blocked)
      const lookupUsed = await lookupRewardForMerchant(adapter, {
        merchantId,
        locationId,
        parsedInput: parseBridgeScannedInput(claim1.reward.manualCode),
        now: new Date('2027-01-01T02:02:30.000Z'),
      });
      assert.equal(lookupUsed.canRedeem, false);
      assert.equal(lookupUsed.statusCode, 'already_redeemed');

      const dupRedeem1 = await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId,
        locationId,
        campaignId: targetCampaignId,
        issuedRewardId: claim1.reward.issuedRewardId,
        redeemedByUserId: operatorUserId,
        idempotencyKey: 'idem-3f121-r1-dup',
        subtotalCents: 6500,
        now: new Date('2027-01-01T02:02:30.000Z'),
      });
      assert.equal(dupRedeem1.ok, false);
      if (!dupRedeem1.ok) {
        assert.equal(dupRedeem1.reason, 'already_redeemed');
      }

      // Step 5: Immediately after redemption (30s later, well inside 24h), customer is eligible for Pass #2!
      const stateAfterRedeem1 = await getCustomerCampaignSessionState(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-01T02:02:30.000Z'),
      });
      assert.equal(stateAfterRedeem1.found, true);
      if (!stateAfterRedeem1.found) return;
      assert.equal(stateAfterRedeem1.claimAvailability.canClaim, true);
      assert.equal(stateAfterRedeem1.claimAvailability.status, 'eligible');
      assert.equal(stateAfterRedeem1.cooldown.remainingCooldownSeconds, 0);
      assert.equal(stateAfterRedeem1.stagingCooldownOverride?.active, true);

      // Step 6: Concurrent clicks immediately after redemption MUST issue strictly ONE distinct Pass #2!
      const concurrentClaims = await Promise.all(
        Array.from({ length: 4 }, () =>
          issueServerReward(adapter, {
            merchantSlug: 'synth-riverview-test',
            campaignSlug: 'synth-target-campaign',
            sessionTokenHash: sessionHash,
            now: new Date('2027-01-01T02:03:00.000Z'),
          })
        )
      );
      const okClaims = concurrentClaims.filter(
        (r): r is Extract<typeof r, { ok: true }> => r.ok
      );
      assert.equal(okClaims.length, 4);
      const newlyIssuedList = okClaims.filter((r) => r.newlyIssued);
      assert.equal(newlyIssuedList.length, 1, 'Concurrent clicks must create strictly 1 new reward');
      const pass2 = newlyIssuedList[0].reward;
      assert.notEqual(pass2.issuedRewardId, claim1.reward.issuedRewardId);
      assert.notEqual(pass2.manualCode, claim1.reward.manualCode, 'Pass #2 must have a distinct manual code');
      assert.notEqual(pass2.publicReference, claim1.reward.publicReference);
      for (const r of okClaims) {
        assert.equal(r.reward.issuedRewardId, pass2.issuedRewardId);
      }

      // Redeem Pass #2 as well
      const redeem2 = await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId,
        locationId,
        campaignId: targetCampaignId,
        issuedRewardId: pass2.issuedRewardId,
        redeemedByUserId: operatorUserId,
        idempotencyKey: 'idem-3f121-r2',
        subtotalCents: 6500,
        now: new Date('2027-01-01T02:05:00.000Z'),
      });
      assert.equal(redeem2.ok, true);

      // Step 7: Non-targeted campaign in the SAME staging database STILL enforces 24h rolling cooldown!
      const otherClaim = await issueServerReward(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-other-campaign',
        sessionTokenHash: sessionHash,
        now: t1,
      });
      assert.equal(otherClaim.ok, true);
      if (!otherClaim.ok) return;
      assert.equal(otherClaim.stagingCooldownOverride, null);
      await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId,
        locationId,
        campaignId: otherCampaignId,
        issuedRewardId: otherClaim.reward.issuedRewardId,
        redeemedByUserId: operatorUserId,
        idempotencyKey: 'idem-3f121-other',
        subtotalCents: 6500,
        now: new Date('2027-01-01T02:02:00.000Z'),
      });
      const otherAfter = await getCustomerCampaignSessionState(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-other-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-01T02:03:00.000Z'),
      });
      assert.equal(otherAfter.found, true);
      if (!otherAfter.found) return;
      assert.equal(otherAfter.claimAvailability.canClaim, false);
      assert.equal(otherAfter.claimAvailability.status, 'cooldown_active');
      assert.equal(otherAfter.stagingCooldownOverride, null);

      // Step 8: Automatic 48-hour expiration restores original rolling_24h cooldown (zero manual action!)
      // Issue & redeem Pass #3 at hour 47.5 so its preserved 24h next_eligible_at extends past hour 48
      const claim3 = await issueServerReward(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-03T01:00:00.000Z'),
      });
      assert.equal(claim3.ok, true);
      if (!claim3.ok) return;
      assert.equal(claim3.newlyIssued, true);
      await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId,
        locationId,
        campaignId: targetCampaignId,
        issuedRewardId: claim3.reward.issuedRewardId,
        redeemedByUserId: operatorUserId,
        idempotencyKey: 'idem-3f121-r3',
        subtotalCents: 6500,
        now: new Date('2027-01-03T01:10:00.000Z'),
      });
      // Even while override is STILL active (at 47h 45m), inventory/exposure cap (3/3) MUST still block Pass #4!
      const exhaustedClaim = await issueServerReward(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-03T01:15:00.000Z'),
      });
      assert.equal(exhaustedClaim.ok, false);
      if (!exhaustedClaim.ok) {
        assert.equal(exhaustedClaim.reason, 'inventory_exhausted');
      }
      // At exactly 48h + 1s (2027-01-03T01:30:01Z), override expires and Pass #3's preserved 24h cooldown kicks in!
      const autoRestoredState = await getCustomerCampaignSessionState(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-03T01:30:01.000Z'),
      });
      assert.equal(autoRestoredState.found, true);
      if (!autoRestoredState.found) return;
      assert.equal(autoRestoredState.stagingCooldownOverride, null);
      assert.equal(autoRestoredState.claimAvailability.canClaim, false);
      assert.equal(autoRestoredState.claimAvailability.status, 'cooldown_active');

      // Step 9: Manual early restoration while STILL inside the 48-hour window immediately restores rolling_24h!
      const manualRestoreResult = await restoreStagingCooldownOverride(adapter, operatorUserId, {
        campaignId: targetCampaignId,
        reason: 'Physical testing completed early',
        now: new Date('2027-01-01T03:00:00.000Z'),
      });
      assert.equal(manualRestoreResult.preservedPolicy, 'rolling_24h');
      assert.equal(manualRestoreResult.preservedCooldownSeconds, 86400);

      const manuallyRestoredState = await getCustomerCampaignSessionState(adapter, {
        merchantSlug: 'synth-riverview-test',
        campaignSlug: 'synth-target-campaign',
        sessionTokenHash: sessionHash,
        now: new Date('2027-01-01T03:05:00.000Z'),
      });
      assert.equal(manuallyRestoredState.found, true);
      if (!manuallyRestoredState.found) return;
      assert.equal(manuallyRestoredState.stagingCooldownOverride, null);
      assert.equal(manuallyRestoredState.claimAvailability.canClaim, false);
      assert.equal(manuallyRestoredState.claimAvailability.status, 'cooldown_active');

      // Verify DB config row was NEVER altered & audit event was recorded cleanly
      const cfgRow = await db.query<{ participation_policy: string; cooldown_seconds: number }>(
        `SELECT participation_policy, cooldown_seconds FROM bridge_campaign_configs WHERE campaign_id = $1`,
        [targetCampaignId]
      );
      assert.equal(cfgRow.rows[0].participation_policy, 'rolling_24h');
      assert.equal(Number(cfgRow.rows[0].cooldown_seconds), 86400);

      const auditRows = await db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM bridge_audit_events WHERE entity_id = $1 AND event_type = $2`,
        [targetCampaignId, STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE]
      );
      assert.equal(Number(auditRows.rows[0].cnt), 1);

      const txCount = await db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM bridge_transactions WHERE campaign_id = $1 AND status = 'completed'`,
        [targetCampaignId]
      );
      assert.equal(Number(txCount.rows[0].cnt), 3);
    }
  );

  // Step 10: Verify restoreStagingCooldownOverride refuses to run in production!
  await withScopedOverrideEnv(
    { VERCEL_ENV: 'production', BRIDGE_RUNTIME_ENV: 'production' },
    async () => {
      await assert.rejects(
        () =>
          restoreStagingCooldownOverride(adapter, operatorUserId, {
            campaignId: targetCampaignId,
          }),
        /disabled in production/i
      );
    }
  );

  await db.close();
});

test('Phase 3F.12.1: Customer UI renders visible staging-only override notice gated against production', () => {
  const clientPath = path.join(
    process.cwd(),
    'src/components/bridge/MerchantCampaignPreviewClient.tsx'
  );
  const clientSrc = fs.readFileSync(clientPath, 'utf8');
  assert.ok(
    clientSrc.includes("previewEnvironment !== 'production' && stagingCooldownOverride?.active"),
    'Staging cooldown override notice must be gated against production'
  );
  assert.ok(
    clientSrc.includes('data-testid="bridge-staging-cooldown-override-notice"'),
    'Staging cooldown override notice must expose deterministic test id'
  );
});
