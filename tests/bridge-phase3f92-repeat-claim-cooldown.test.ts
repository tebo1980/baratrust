import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '@/db/bridge-pool';
import {
  evaluateCustomerClaimAvailability,
  evaluateParticipationEligibility,
  formatCooldownRemainingReadable,
  type ParticipationPolicyConfig,
} from '@/lib/bridge/cooldown';
import {
  decideClaimActionAfterLockFailure,
  evaluatePreClaimSessionVerification,
} from '@/lib/bridge/guest-session-coordinator';
import { createSignedGuestSessionToken } from '@/lib/bridge/codes';
import {
  getCustomerCampaignSessionState,
  issueServerReward,
  recordAtomicRedemptionAndTransaction,
} from '@/lib/bridge/transactions';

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

test('Phase 3F.9.2: Pre-claim coordinator & claimAvailability handle all 5 repeat-claim states without reload loops', () => {
  const tz = 'America/Kentucky/Louisville';
  const startsAtIso = '2026-01-01T05:00:00.000Z';
  const endsAtIso = '2028-01-01T04:59:59.000Z';
  const rolling24Config: ParticipationPolicyConfig = {
    policy: 'rolling_24h',
    cooldownSeconds: 86_400,
    businessTimezone: tz,
    allowMultipleOutstanding: false,
  };

  // Multi-day, 24h, and minute cooldown formatting
  assert.equal(formatCooldownRemainingReadable(2 * 86_400 + 3 * 3600 + 4 * 60 + 5), '2d 03:04:05');
  assert.equal(formatCooldownRemainingReadable(23 * 3600 + 59 * 60 + 12), '23:59:12');
  assert.equal(formatCooldownRemainingReadable(299), '04:59');

  // State 1: Active unredeemed reward -> blocked from duplicate claim, coordinator MUST restore_existing
  const state1Cooldown = evaluateParticipationEligibility({
    now: new Date('2026-12-26T15:00:00Z'), // even past 24h cooldown, outstanding reward blocks
    config: rolling24Config,
    existingRewards: [
      {
        id: 'rew-1',
        status: 'issued',
        issuedAtIso: '2026-12-24T22:38:03Z',
        expiresAtIso: '2027-01-07T22:38:03Z',
        nextEligibleAtIso: '2026-12-25T22:38:03Z',
      },
    ],
  });
  const state1Avail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso,
    endsAtIso,
    now: new Date('2026-12-26T15:00:00Z'),
    inventoryExhausted: false,
    cooldown: state1Cooldown,
  });
  assert.equal(state1Avail.canClaim, false);
  assert.equal(state1Avail.status, 'outstanding_reward_active');
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: true,
      canClaimAnother: state1Avail.canClaim,
      guestCookieEstablished: true,
      alreadyAttemptedReinit: false,
    }),
    'restore_existing'
  );

  // State 2: Redeemed reward with active cooldown -> returns exact nextEligibleAtIso & remainingCooldownSeconds
  const state2Now = new Date('2026-12-28T16:00:00Z');
  const state2Cooldown = evaluateParticipationEligibility({
    now: state2Now,
    config: rolling24Config,
    existingRewards: [
      {
        id: 'rew-2',
        status: 'redeemed',
        issuedAtIso: '2026-12-28T14:00:00Z',
        expiresAtIso: '2027-01-11T14:00:00Z',
        nextEligibleAtIso: '2026-12-29T14:00:00Z',
      },
    ],
  });
  const state2Avail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso,
    endsAtIso,
    now: state2Now,
    inventoryExhausted: false,
    cooldown: state2Cooldown,
  });
  assert.equal(state2Avail.canClaim, false);
  assert.equal(state2Avail.status, 'cooldown_active');
  assert.equal(state2Avail.nextEligibleAtIso, '2026-12-29T14:00:00.000Z');
  assert.equal(state2Avail.remainingCooldownSeconds, 22 * 3600);
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: true,
      canClaimAnother: state2Avail.canClaim,
      guestCookieEstablished: true,
      alreadyAttemptedReinit: false,
    }),
    'restore_existing'
  );

  // State 3: Redeemed reward with EXPIRED cooldown (exact Riverview Dec 24 -> Dec 28 scenario!)
  // MUST proceed_to_claim rather than trapping in restore_existing!
  const state3Now = new Date('2026-12-29T01:30:00Z');
  const state3Cooldown = evaluateParticipationEligibility({
    now: state3Now,
    config: rolling24Config,
    existingRewards: [
      {
        id: 'rew-3',
        status: 'redeemed',
        issuedAtIso: '2026-12-24T22:38:03.840Z',
        expiresAtIso: '2027-01-07T22:38:03.840Z',
        nextEligibleAtIso: '2026-12-25T22:38:03.840Z',
      },
    ],
  });
  const state3Avail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso,
    endsAtIso,
    now: state3Now,
    inventoryExhausted: false,
    cooldown: state3Cooldown,
  });
  assert.equal(state3Avail.canClaim, true);
  assert.equal(state3Avail.status, 'eligible');
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: true,
      canClaimAnother: state3Avail.canClaim,
      guestCookieEstablished: true,
      alreadyAttemptedReinit: false,
    }),
    'proceed_to_claim'
  );
  // If cookies are blocked even when eligible, MUST still fail closed (never orphan!)
  assert.equal(
    evaluatePreClaimSessionVerification({
      probeSucceeded: true,
      hasActiveReward: true,
      canClaimAnother: state3Avail.canClaim,
      guestCookieEstablished: false,
      alreadyAttemptedReinit: true,
    }),
    'block_cookies_required'
  );
  // Storage unavailable + verified cookie + eligible repeat claim -> proceed_cookie_verified_fallback
  assert.equal(
    decideClaimActionAfterLockFailure({
      failureReason: 'storage_unavailable',
      probeSucceeded: true,
      hasActiveRewardAfterSessionCheck: true,
      canClaimAnother: true,
      guestCookieEstablished: true,
    }),
    'proceed_cookie_verified_fallback'
  );
  // Contended timeout STILL blocks even when eligible so two tabs never race
  assert.equal(
    decideClaimActionAfterLockFailure({
      failureReason: 'contended_timeout',
      probeSucceeded: true,
      hasActiveRewardAfterSessionCheck: true,
      canClaimAnother: true,
      guestCookieEstablished: true,
    }),
    'block_contended'
  );

  // State 4: Campaign paused, ended, outside date range, or inventory exhausted -> clear unavailable status
  const pausedAvail = evaluateCustomerClaimAvailability({
    campaignStatus: 'paused',
    startsAtIso,
    endsAtIso,
    now: state3Now,
    inventoryExhausted: false,
    cooldown: state3Cooldown,
  });
  assert.equal(pausedAvail.canClaim, false);
  assert.equal(pausedAvail.status, 'campaign_paused');

  const outsideDateAvail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso,
    endsAtIso: '2026-12-28T23:59:59.000Z',
    now: state3Now,
    inventoryExhausted: false,
    cooldown: state3Cooldown,
  });
  assert.equal(outsideDateAvail.canClaim, false);
  assert.equal(outsideDateAvail.status, 'campaign_ended');

  const exhaustedAvail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso,
    endsAtIso,
    now: state3Now,
    inventoryExhausted: true,
    cooldown: state3Cooldown,
  });
  assert.equal(exhaustedAvail.canClaim, false);
  assert.equal(exhaustedAvail.status, 'inventory_exhausted');

  // State 5: Permanently limited campaign (one_per_campaign)
  const onePerCooldown = evaluateParticipationEligibility({
    now: new Date('2027-02-01T12:00:00Z'),
    config: {
      policy: 'one_per_campaign',
      cooldownSeconds: 0,
      businessTimezone: tz,
      allowMultipleOutstanding: false,
    },
    existingRewards: [
      {
        id: 'rew-once',
        status: 'redeemed',
        issuedAtIso: '2026-12-24T22:38:03Z',
        expiresAtIso: '2027-01-07T22:38:03Z',
        nextEligibleAtIso: null,
      },
    ],
  });
  const onePerAvail = evaluateCustomerClaimAvailability({
    campaignStatus: 'active',
    startsAtIso,
    endsAtIso,
    now: new Date('2027-02-01T12:00:00Z'),
    inventoryExhausted: false,
    cooldown: onePerCooldown,
  });
  assert.equal(onePerAvail.canClaim, false);
  assert.equal(onePerAvail.status, 'one_per_campaign_reached');
  assert.match(onePerAvail.message, /one reward per participant/i);
});

test('Phase 3F.9.2 (DB behavioral): Complete repeat-claim & cooldown lifecycle preserves prior redeemed transaction and blocks duplicates', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const merchantId = 'a1000000-0000-4000-8000-000000000001';
    const locationId = 'a2000000-0000-4000-8000-000000000001';
    const campaignRollingId = 'a3000000-0000-4000-8000-000000000001';
    const campaignOnceId = 'a3000000-0000-4000-8000-000000000002';
    const cashierId = 'a5000000-0000-4000-8000-000000000001';

    await db.query(
      `INSERT INTO bridge_merchants (id, slug, business_name, industry_label, tagline, status)
       VALUES ($1, 'repeat-qa-lounge', 'Repeat QA Lounge', 'Entertainment', 'Repeat QA', 'active')`,
      [merchantId]
    );
    await db.query(
      `INSERT INTO bridge_locations (id, merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active)
       VALUES ($1, $2, 'Main Room', '100 QA Ave', 'Jeffersonville', 'IN', '47130', 'America/Kentucky/Louisville', true)`,
      [locationId, merchantId]
    );
    await db.query(
      `INSERT INTO bridge_users (id, clerk_user_id, email, display_name)
       VALUES ($1, 'user_qa_cashier_3f92', 'cashier-3f92@example.com', 'Sam QA Cashier')`,
      [cashierId]
    );

    // Campaign A: rolling_24h (inventory=2 so we can test claim #1, claim #2, AND inventory exhaustion!)
    await db.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description, experience_template, status,
         business_timezone, starts_at, ends_at, max_promotional_exposure_cents, campaign_issuance_cap
       ) VALUES (
         $1, $2, $3, 'rolling-offer', 'Rolling 24h Offer', 'QA', 'guaranteed-offer', 'active',
         'America/Kentucky/Louisville', '2026-01-01T05:00:00Z', '2028-01-01T04:59:59Z', 50000, 2
       )`,
      [campaignRollingId, merchantId, locationId]
    );
    await db.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, reward_expiry_days
       ) VALUES (
         $1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439,
         '$10 Off Your $55+ Visit', 'Repeat test', 'Claim Pass', 'rolling_24h', 86400, false, 14
       )`,
      [campaignRollingId, merchantId]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (
         id, campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
         is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents,
         distribution_weight, max_inventory, terms_json, is_active
       ) VALUES (
         'a4000000-0000-4000-8000-000000000001', $1, $2, 'RQA', '$10 Off $55+ Visit', 'Save $10', '$10 OFF',
         true, 1000, 1000, 0, 5500, 100, 2, '["Min $55"]'::jsonb, true
       )`,
      [campaignRollingId, merchantId]
    );

    // Campaign B: one_per_campaign
    await db.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description, experience_template, status,
         business_timezone, starts_at, ends_at, max_promotional_exposure_cents, campaign_issuance_cap
       ) VALUES (
         $1, $2, $3, 'once-offer', 'One-Per-Campaign Offer', 'QA', 'guaranteed-offer', 'active',
         'America/Kentucky/Louisville', '2026-01-01T05:00:00Z', '2028-01-01T04:59:59Z', 50000, 50
       )`,
      [campaignOnceId, merchantId, locationId]
    );
    await db.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, reward_expiry_days
       ) VALUES (
         $1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439,
         '$10 One-Time Welcome Offer', 'Once only', 'Claim Welcome Pass', 'one_per_campaign', 0, false, 14
       )`,
      [campaignOnceId, merchantId]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (
         id, campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
         is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents,
         distribution_weight, max_inventory, terms_json, is_active
       ) VALUES (
         'a4000000-0000-4000-8000-000000000002', $1, $2, 'ONE', '$10 One-Time Welcome Offer', 'Once per campaign', '$10 OFF',
         true, 1000, 1000, 0, 5500, 100, 50, '["Limit 1 per campaign"]'::jsonb, true
       )`,
      [campaignOnceId, merchantId]
    );

    const guest = createSignedGuestSessionToken({ now: new Date('2026-12-24T22:38:00Z') });

    // --- STATE 1: Initial claim & restoration without duplicate issuance ---
    const t0 = new Date('2026-12-24T22:38:03.840Z');
    const firstClaim = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: t0,
    });
    assert.equal(firstClaim.ok, true);
    assert.equal(firstClaim.newlyIssued, true);
    assert.equal(firstClaim.claimAvailability.canClaim, false);
    assert.equal(firstClaim.claimAvailability.status, 'cooldown_active');
    const pass1 = firstClaim.reward;

    // Duplicate attempt while unredeemed (even after 24h) MUST restore Pass #1, never duplicate!
    const tAfter24hUnredeemed = new Date('2026-12-26T15:00:00Z');
    const state1Session = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: tAfter24hUnredeemed,
    });
    assert.equal(state1Session.found, true);
    assert.equal(state1Session.activeReward?.issuedRewardId, pass1.issuedRewardId);
    assert.equal(state1Session.claimAvailability.canClaim, false);
    assert.equal(state1Session.claimAvailability.status, 'outstanding_reward_active');

    const dupUnredeemed = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: tAfter24hUnredeemed,
    });
    assert.equal(dupUnredeemed.ok, true);
    assert.equal(dupUnredeemed.newlyIssued, false);
    assert.equal(dupUnredeemed.reward.issuedRewardId, pass1.issuedRewardId);

    // --- STATE 2: Redeem Pass #1 WITHIN active cooldown (1 hour after issuance) ---
    const tRedeemWithinCooldown = new Date('2026-12-24T23:38:03.840Z');
    const redeem1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId,
      locationId,
      campaignId: campaignRollingId,
      issuedRewardId: pass1.issuedRewardId,
      redeemedByUserId: cashierId,
      idempotencyKey: 'p3f92-redeem-1',
      subtotalCents: 6500,
      now: tRedeemWithinCooldown,
      enforceRedemptionWindow: false,
    });
    assert.equal(redeem1.ok, true);
    assert.equal(redeem1.netPaidCents, 5500);

    const state2Session = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-25T02:38:03.840Z'), // 20 hours remaining in 24h cooldown!
    });
    assert.equal(state2Session.found, true);
    assert.equal(state2Session.activeReward?.effectiveStatus, 'redeemed');
    assert.equal(state2Session.claimAvailability.canClaim, false);
    assert.equal(state2Session.claimAvailability.status, 'cooldown_active');
    assert.equal(state2Session.claimAvailability.nextEligibleAtIso, '2026-12-25T22:38:03.840Z');
    assert.equal(state2Session.claimAvailability.remainingCooldownSeconds, 20 * 3600);

    // Server refuses new issuance during active cooldown (restores redeemed pass without incrementing inventory)
    const blockedDuringCooldown = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-25T02:38:03.840Z'),
    });
    assert.equal(blockedDuringCooldown.ok, true);
    assert.equal(blockedDuringCooldown.newlyIssued, false);
    assert.equal(blockedDuringCooldown.reward.issuedRewardId, pass1.issuedRewardId);

    // --- STATE 3: Cooldown expired (Dec 29) -> legitimate subsequent claim creates distinct Pass #2 ---
    const tExpiredCooldown = new Date('2026-12-29T01:30:00.000Z');
    const state3BeforeClaim = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: tExpiredCooldown,
    });
    assert.equal(state3BeforeClaim.found, true);
    assert.equal(state3BeforeClaim.activeReward?.effectiveStatus, 'redeemed');
    assert.equal(state3BeforeClaim.claimAvailability.canClaim, true);
    assert.equal(state3BeforeClaim.claimAvailability.status, 'eligible');

    // Fire legitimate second claim (and verify sequential/concurrent follow-up cannot duplicate Pass #2)
    const secondClaim = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: tExpiredCooldown,
    });
    assert.equal(secondClaim.ok, true);
    assert.equal(secondClaim.newlyIssued, true);
    const pass2 = secondClaim.reward;
    assert.notEqual(pass2.issuedRewardId, pass1.issuedRewardId);
    assert.notEqual(pass2.manualCode, pass1.manualCode);
    assert.notEqual(pass2.qrPayload, pass1.qrPayload);
    assert.equal(pass2.effectiveStatus, 'available');
    assert.equal(secondClaim.existingRewards.length, 2);

    // Immediate concurrent/retry claim on same session returns Pass #2 without issuing Pass #3
    const retryAfterPass2 = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-29T01:30:05.000Z'),
    });
    assert.equal(retryAfterPass2.ok, true);
    assert.equal(retryAfterPass2.newlyIssued, false);
    assert.equal(retryAfterPass2.reward.issuedRewardId, pass2.issuedRewardId);

    // Refresh / browser reopen restores Pass #2 (available) while keeping Pass #1 (redeemed) & original tx intact!
    const afterRefresh = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-29T01:35:00.000Z'),
    });
    assert.equal(afterRefresh.found, true);
    assert.equal(afterRefresh.activeReward?.issuedRewardId, pass2.issuedRewardId);
    assert.equal(afterRefresh.activeReward?.effectiveStatus, 'available');
    assert.equal(afterRefresh.existingRewards.length, 2);

    const origTxCheck = await db.query<{ status: string; subtotal_cents: number; discount_cents: number; net_paid_cents: number }>(
      `SELECT status, subtotal_cents, discount_cents, net_paid_cents FROM bridge_transactions WHERE id = $1`,
      [redeem1.transactionId]
    );
    assert.deepEqual(origTxCheck.rows[0], {
      status: 'completed',
      subtotal_cents: 6500,
      discount_cents: 1000,
      net_paid_cents: 5500,
    });

    // --- STATE 4: Inventory exhausted & Paused / Outside Dates after redeeming Pass #2 ---
    const redeem2 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId,
      locationId,
      campaignId: campaignRollingId,
      issuedRewardId: pass2.issuedRewardId,
      redeemedByUserId: cashierId,
      idempotencyKey: 'p3f92-redeem-2',
      subtotalCents: 7000,
      now: new Date('2026-12-29T02:00:00.000Z'),
      enforceRedemptionWindow: false,
    });
    assert.equal(redeem2.ok, true);

    // Past Pass #2's cooldown, max_inventory=2 is exhausted -> claimAvailability reports inventory_exhausted
    const state4Exhausted = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-31T05:00:00.000Z'),
    });
    assert.equal(state4Exhausted.found, true);
    assert.equal(state4Exhausted.inventoryExhausted, true);
    assert.equal(state4Exhausted.claimAvailability.canClaim, false);
    assert.equal(state4Exhausted.claimAvailability.status, 'inventory_exhausted');

    // Campaign paused -> claimAvailability reports campaign_paused while preserving redeemed pass visibility
    await db.query(`UPDATE bridge_campaigns SET status = 'paused' WHERE id = $1`, [campaignRollingId]);
    const state4Paused = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-31T05:00:00.000Z'),
    });
    assert.equal(state4Paused.found, true);
    assert.equal(state4Paused.claimAvailability.canClaim, false);
    assert.equal(state4Paused.claimAvailability.status, 'campaign_paused');

    // Campaign outside scheduled dates -> claimAvailability reports campaign_ended
    await db.query(`UPDATE bridge_campaigns SET status = 'active' WHERE id = $1`, [campaignRollingId]);
    const state4OutsideDate = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'rolling-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2028-02-01T12:00:00.000Z'),
    });
    assert.equal(state4OutsideDate.found, true);
    assert.equal(state4OutsideDate.claimAvailability.canClaim, false);
    assert.equal(state4OutsideDate.claimAvailability.status, 'campaign_ended');

    // --- STATE 5: Permanently limited campaign (one_per_campaign) ---
    const onceClaim = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'once-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2026-12-24T22:00:00.000Z'),
    });
    assert.equal(onceClaim.ok, true);
    assert.equal(onceClaim.newlyIssued, true);

    const onceRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId,
      locationId,
      campaignId: campaignOnceId,
      issuedRewardId: onceClaim.reward.issuedRewardId,
      redeemedByUserId: cashierId,
      idempotencyKey: 'p3f92-once-redeem',
      subtotalCents: 6000,
      now: new Date('2026-12-24T23:00:00.000Z'),
      enforceRedemptionWindow: false,
    });
    assert.equal(onceRedeem.ok, true);

    // Even 30 days later, one_per_campaign permanently blocks a second claim!
    const state5Session = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'once-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2027-01-25T12:00:00.000Z'),
    });
    assert.equal(state5Session.found, true);
    assert.equal(state5Session.activeReward?.effectiveStatus, 'redeemed');
    assert.equal(state5Session.claimAvailability.canClaim, false);
    assert.equal(state5Session.claimAvailability.status, 'one_per_campaign_reached');

    const onceSecondAttempt = await issueServerReward(adapter, {
      merchantSlug: 'repeat-qa-lounge',
      campaignSlug: 'once-offer',
      sessionTokenHash: guest.sessionTokenHash,
      now: new Date('2027-01-25T12:00:00.000Z'),
    });
    assert.equal(onceSecondAttempt.ok, true);
    assert.equal(onceSecondAttempt.newlyIssued, false);
    assert.equal(onceSecondAttempt.reward.issuedRewardId, onceClaim.reward.issuedRewardId);
  } finally {
    await db.close();
  }
});
