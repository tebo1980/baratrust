import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  computeNextEligibleAt,
  DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
  evaluateParticipationEligibility,
  formatCountdownMmSs,
  getMerchantLocalMidnightUtc,
} from '../src/lib/bridge/cooldown';
import {
  buildCampaignEntryUrl,
  buildIndividualRewardQrPayload,
  buildPublicDemoVerifyUrl,
  generateLocalQrPngBuffer,
  parseBridgeScannedInput,
} from '../src/lib/bridge/qr';
import {
  createSignedGuestSessionToken,
  generateManualRedemptionCode,
  generateOpaqueRewardReference,
  verifySignedGuestSessionToken,
} from '../src/lib/bridge/codes';
import {
  BridgeAuthorizationError,
  BridgeFinancialValidationError,
  BridgeIdempotencyConflictError,
  getCustomerCampaignSessionState,
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
} from '../src/lib/bridge/transactions';
import { LOCAL_SYNTHETIC_IDS, seedLocalSyntheticBridgeData } from '../src/lib/bridge/local-seed';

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

test('Phase 3C Unit — All 6 Participation & Cooldown Policies, Expiration Boundaries, Outstanding Rewards, Midnight & DST Transitions', () => {
  const tz = 'America/Kentucky/Louisville';

  // 1. one_per_campaign
  const onePerCamp = evaluateParticipationEligibility({
    now: new Date('2026-06-20T18:00:00Z'),
    config: { policy: 'one_per_campaign', cooldownSeconds: 0, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      {
        id: 'r1',
        status: 'redeemed',
        issuedAtIso: '2026-06-01T18:00:00Z',
        expiresAtIso: '2026-06-15T18:00:00Z',
      },
    ],
  });
  assert.equal(onePerCamp.canClaimNew, false);
  assert.equal(onePerCamp.reason, 'one_per_campaign_reached');

  // 2. rolling_24h — 1s before end vs exact end
  const issuedAt = new Date('2026-06-16T17:00:00Z');
  const before24h = evaluateParticipationEligibility({
    now: new Date('2026-06-17T16:59:59Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      {
        id: 'r2',
        status: 'redeemed',
        issuedAtIso: issuedAt.toISOString(),
        expiresAtIso: '2026-06-30T17:00:00Z',
      },
    ],
  });
  assert.equal(before24h.canClaimNew, false);
  assert.equal(before24h.reason, 'cooldown_active');
  assert.equal(before24h.remainingCooldownSeconds, 1);

  const at24h = evaluateParticipationEligibility({
    now: new Date('2026-06-17T17:00:00Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      {
        id: 'r2',
        status: 'redeemed',
        issuedAtIso: issuedAt.toISOString(),
        expiresAtIso: '2026-06-30T17:00:00Z',
      },
    ],
  });
  assert.equal(at24h.canClaimNew, true);

  // 3. Outstanding unexpired reward preservation:
  const outstandingBlocked = evaluateParticipationEligibility({
    now: new Date('2026-06-18T17:00:00Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      {
        id: 'r3',
        status: 'issued',
        issuedAtIso: issuedAt.toISOString(),
        expiresAtIso: '2026-06-30T17:00:00Z',
      },
    ],
  });
  assert.equal(outstandingBlocked.canClaimNew, false);
  assert.equal(outstandingBlocked.reason, 'outstanding_reward_active');
  assert.match(outstandingBlocked.friendlyMessage, /still here/i);

  // If allowMultipleOutstanding=true, once cooldown ends, customer can claim again while keeping prior reward!
  const outstandingAllowed = evaluateParticipationEligibility({
    now: new Date('2026-06-18T17:00:00Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: true },
    existingRewards: [
      {
        id: 'r3',
        status: 'issued',
        issuedAtIso: issuedAt.toISOString(),
        expiresAtIso: '2026-06-30T17:00:00Z',
      },
    ],
  });
  assert.equal(outstandingAllowed.canClaimNew, true);

  // 4. Expiration boundary (-1s still outstanding vs +1s expired -> eligible!)
  const expIso = '2026-06-18T20:00:00Z';
  const beforeExp = evaluateParticipationEligibility({
    now: new Date('2026-06-18T19:59:59Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      { id: 'r4', status: 'issued', issuedAtIso: '2026-06-16T17:00:00Z', expiresAtIso: expIso },
    ],
  });
  assert.equal(beforeExp.canClaimNew, false);
  assert.equal(beforeExp.reason, 'outstanding_reward_active');

  const afterExp = evaluateParticipationEligibility({
    now: new Date('2026-06-18T20:00:01Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      { id: 'r4', status: 'issued', issuedAtIso: '2026-06-16T17:00:00Z', expiresAtIso: expIso },
    ],
  });
  assert.equal(afterExp.canClaimNew, true);

  // 5. Cancelled reward is NOT outstanding (does not block after cooldown ends)
  const cancelledCheck = evaluateParticipationEligibility({
    now: new Date('2026-06-18T17:00:00Z'),
    config: { policy: 'rolling_24h', cooldownSeconds: 86400, businessTimezone: tz, allowMultipleOutstanding: false },
    existingRewards: [
      { id: 'r5', status: 'cancelled', issuedAtIso: '2026-06-16T17:00:00Z', expiresAtIso: '2026-06-30T17:00:00Z' },
    ],
  });
  assert.equal(cancelledCheck.canClaimNew, true);

  // 6. Merchant-local midnight transition (America/Kentucky/Louisville EDT = UTC-4 in June)
  const lateNightUtc = new Date('2026-06-17T03:30:00Z');
  const nextMidnightEdt = getMerchantLocalMidnightUtc(lateNightUtc, tz, 1);
  assert.equal(nextMidnightEdt.toISOString(), '2026-06-17T04:00:00.000Z');

  // 7. DST Spring-Forward transition (2026-03-08 in America/Kentucky/Louisville: 23-hour day!)
  const springDstUtc = new Date('2026-03-08T14:00:00Z');
  assert.equal(getMerchantLocalMidnightUtc(springDstUtc, tz, 1).toISOString(), '2026-03-09T04:00:00.000Z');

  // Evening BEFORE spring-forward (2026-03-07 22:00 EST = 2026-03-08T03:00:00Z):
  const beforeSpringDst = new Date('2026-03-08T03:00:00Z');
  assert.equal(getMerchantLocalMidnightUtc(beforeSpringDst, tz, 1).toISOString(), '2026-03-08T05:00:00.000Z');

  // 8. DST Fall-Back transition (2026-11-01 in America/Kentucky/Louisville: 25-hour day!)
  const fallDstUtc = new Date('2026-11-01T15:00:00Z');
  assert.equal(getMerchantLocalMidnightUtc(fallDstUtc, tz, 1).toISOString(), '2026-11-02T05:00:00.000Z');

  // 9. Weekly + demo_mode (5-minute cooldown) + countdown mm:ss formatting
  const weeklyNext = computeNextEligibleAt(new Date('2026-06-16T17:00:00Z'), {
    policy: 'weekly',
    cooldownSeconds: 0,
    businessTimezone: tz,
    allowMultipleOutstanding: false,
  });
  assert.equal(weeklyNext?.toISOString(), '2026-06-23T04:00:00.000Z');

  const demoCooldown = evaluateParticipationEligibility({
    now: new Date('2026-06-16T17:00:28Z'),
    config: DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
    existingRewards: [
      { id: 'd1', status: 'issued', issuedAtIso: '2026-06-16T17:00:00Z', expiresAtIso: '2026-06-23T17:00:00Z' },
    ],
  });
  assert.equal(demoCooldown.canClaimNew, false);
  assert.equal(demoCooldown.remainingCooldownSeconds, 272);
  assert.equal(formatCountdownMmSs(272), '04:32');
});

test('Phase 3C Unit — Local QR Generation, Independent PNG/jsQR Decoding & Strict QR Namespace Separation', async () => {
  // 1. Type B Individual Production Reward QR round-trip decode via pngjs + jsQR
  const opaqueRef = generateOpaqueRewardReference();
  assert.match(opaqueRef, /^bt_r_[A-Za-z0-9_-]{20,}$/);
  const payload = buildIndividualRewardQrPayload(opaqueRef);
  const pngBuffer = await generateLocalQrPngBuffer(payload, { width: 320 });
  const parsedPng = PNG.sync.read(pngBuffer);
  const decoded = jsQR(new Uint8ClampedArray(parsedPng.data), parsedPng.width, parsedPng.height);
  assert.ok(decoded, 'Rendered Type B QR PNG must decode cleanly with jsQR');
  assert.equal(decoded.data, payload);

  const parsedScan = parseBridgeScannedInput(decoded.data);
  assert.equal(parsedScan.kind, 'merchant_reward');
  if (parsedScan.kind === 'merchant_reward') {
    assert.equal(parsedScan.publicReference, opaqueRef);
  }

  // 2. Type A Campaign Entry QR is explicitly separated and never treated as a reward ticket
  const entryUrl = buildCampaignEntryUrl('https://www.baratrust.com', 'fairway-pines-golf', 'tuesday-bay-pass');
  const entryPng = await generateLocalQrPngBuffer(entryUrl, { width: 320 });
  const entryParsedPng = PNG.sync.read(entryPng);
  const entryDecoded = jsQR(
    new Uint8ClampedArray(entryParsedPng.data),
    entryParsedPng.width,
    entryParsedPng.height
  );
  assert.ok(entryDecoded);
  const parsedEntry = parseBridgeScannedInput(entryDecoded.data);
  assert.equal(parsedEntry.kind, 'campaign_entry');

  // 3. Public Sales Demo QR (`BTDEMO-*` / `/bridge/demo/verify/...`) is strictly rejected as non-merchant demo
  const demoUrl = buildPublicDemoVerifyUrl('https://www.baratrust.com', 'BTDEMO-7K9M-4P2W');
  const parsedDemoUrl = parseBridgeScannedInput(demoUrl);
  assert.equal(parsedDemoUrl.kind, 'public_demo');
  assert.equal(parseBridgeScannedInput('LL-WED-48K9-DEMO').kind, 'public_demo');

  // 4. Manual Crockford code generation & parsing
  const manual = generateManualRedemptionCode('FP');
  assert.match(manual, /^FP-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
  const parsedManual = parseBridgeScannedInput(manual.toLowerCase());
  assert.equal(parsedManual.kind, 'manual_code');
  if (parsedManual.kind === 'manual_code') {
    assert.equal(parsedManual.manualCode, manual);
  }

  // 5. Signed guest session cookies reject tampering
  const minted = createSignedGuestSessionToken();
  const okVerify = verifySignedGuestSessionToken(minted.cookieValue);
  assert.equal(okVerify.valid, true);
  if (okVerify.valid) {
    assert.equal(okVerify.sessionTokenHash, minted.sessionTokenHash);
  }
  assert.equal(verifySignedGuestSessionToken(`${minted.cookieValue}tamper`).valid, false);
  assert.equal(verifySignedGuestSessionToken('not-valid-cookie').valid, false);
});

test('Phase 3C Local PostgreSQL — End-to-End Issuance, Non-Consuming Lookup, Refined Option A Server Derivation, Cooldown Persistence & RBAC Reversal', async () => {
  const db = new PGlite();
  try {
    const up0004 = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle', '0004_bridge_production_foundation.sql'),
      'utf8'
    );
    const up0005 = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle', '0005_bridge_phase3c_issuance_redemption.sql'),
      'utf8'
    );
    const up0006 = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle', '0006_bridge_phase3d_operations_bi.sql'),
      'utf8'
    );
    await db.exec(up0004);
    await db.exec(up0005);
    await db.exec(up0006);

    const adapter = createPgliteAdapter(db);
    const seedRes = await seedLocalSyntheticBridgeData(adapter);
    assert.equal(seedRes.merchantsSeeded, 3);

    const tueEligibleClock = new Date('2026-06-16T17:00:00.000Z');
    const wedEligibleClock = new Date('2026-06-17T17:00:00.000Z');
    const sunOutsideClock = new Date('2026-06-14T13:00:00.000Z');

    // 1. Customer A claims Fairway Pines Guaranteed Offer (physical item: $0 discount, $2.00 COGS, $50 min spend)
    const claim1 = await issueServerReward(adapter, {
      merchantSlug: 'fairway-pines-golf',
      campaignSlug: 'tuesday-bay-pass',
      sessionTokenHash: 'sess-hash-customer-a',
      now: tueEligibleClock,
    });
    assert.equal(claim1.ok, true);
    if (!claim1.ok) throw new Error('Expected claim1 ok');
    assert.equal(claim1.newlyIssued, true);
    assert.equal(claim1.reward.discountCents, 0);
    assert.equal(claim1.reward.physicalCogsCents, 200);

    // 2. Duplicate claim attempt from same customer session restores SAME reward without consuming extra inventory!
    const claim1Repeat = await issueServerReward(adapter, {
      merchantSlug: 'fairway-pines-golf',
      campaignSlug: 'tuesday-bay-pass',
      sessionTokenHash: 'sess-hash-customer-a',
      now: new Date(tueEligibleClock.getTime() + 30_000),
    });
    assert.equal(claim1Repeat.ok, true);
    if (claim1Repeat.ok) {
      assert.equal(claim1Repeat.newlyIssued, false);
      assert.equal(claim1Repeat.reward.issuedRewardId, claim1.reward.issuedRewardId);
      assert.equal(claim1Repeat.reward.manualCode, claim1.reward.manualCode);
    }

    // 3. Randomized live campaign (Lantern Lane Mystery Lantern) is BLOCKED unless allowSyntheticPreview or allow_randomized_live!
    const blockedRandom = await issueServerReward(adapter, {
      merchantSlug: 'lantern-lane',
      campaignSlug: 'wednesday-mystery',
      sessionTokenHash: 'sess-hash-customer-a',
      now: wedEligibleClock,
      allowSyntheticPreview: false,
    });
    assert.equal(blockedRandom.ok, false);
    if (!blockedRandom.ok) {
      assert.equal(blockedRandom.reason, 'randomized_disabled');
    }

    // 4. Merchant lookup does NOT consume reward; outside window returns AMBER; unrelated merchant returns RED!
    const unrelatedLookup = await lookupRewardForMerchant(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.riverbendGoods,
      locationId: LOCAL_SYNTHETIC_IDS.locations.riverbendDowntown,
      parsedInput: parseBridgeScannedInput(claim1.reward.qrPayload),
      now: tueEligibleClock,
    });
    assert.equal(unrelatedLookup.tone, 'red');
    assert.equal(unrelatedLookup.statusCode, 'not_found_or_wrong_merchant');

    const outsideWindowLookup = await lookupRewardForMerchant(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
      locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
      parsedInput: parseBridgeScannedInput(claim1.reward.qrPayload),
      now: sunOutsideClock,
    });
    assert.equal(outsideWindowLookup.tone, 'amber');
    assert.equal(outsideWindowLookup.statusCode, 'outside_redemption_window');
    assert.equal(outsideWindowLookup.canRedeem, false);

    // Valid lookup returns GREEN and does NOT mark reward redeemed
    const validLookup = await lookupRewardForMerchant(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
      locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
      parsedInput: parseBridgeScannedInput(claim1.reward.qrPayload),
      now: tueEligibleClock,
    });
    assert.equal(validLookup.tone, 'green');
    assert.equal(validLookup.canRedeem, true);

    const sessionStillAvailable = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'fairway-pines-golf',
      campaignSlug: 'tuesday-bay-pass',
      sessionTokenHash: 'sess-hash-customer-a',
      now: tueEligibleClock,
    });
    assert.equal(sessionStillAvailable.found, true);
    if (sessionStillAvailable.found) {
      assert.equal(sessionStillAvailable.activeReward?.effectiveStatus, 'available');
    }

    // 5. Below minimum spend ($49.99 < $50.00) is rejected with BridgeFinancialValidationError
    await assert.rejects(
      () =>
        recordAtomicRedemptionAndTransaction(adapter, {
          merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
          locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
          campaignId: LOCAL_SYNTHETIC_IDS.campaigns.fairwayTuesday,
          issuedRewardId: claim1.reward.issuedRewardId,
          redeemedByUserId: LOCAL_SYNTHETIC_IDS.users.fairwayEmployeeA,
          idempotencyKey: 'idem-low-spend-1',
          subtotalCents: 4999,
          now: tueEligibleClock,
          enforceRedemptionWindow: true,
        }),
      BridgeFinancialValidationError
    );

    // 6. Successful Fairway Pines redemption ($60.00 subtotal -> $0 discount, $60.00 net paid, $2.00 physical COGS)
    const redeemOk = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
      locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
      campaignId: LOCAL_SYNTHETIC_IDS.campaigns.fairwayTuesday,
      issuedRewardId: claim1.reward.issuedRewardId,
      redeemedByUserId: LOCAL_SYNTHETIC_IDS.users.fairwayEmployeeA,
      idempotencyKey: 'idem-fp-valid-1',
      subtotalCents: 6000,
      now: tueEligibleClock,
      enforceRedemptionWindow: true,
    });
    assert.equal(redeemOk.ok, true);
    if (!redeemOk.ok) throw new Error('Expected redeemOk');
    assert.equal(redeemOk.discountCents, 0);
    assert.equal(redeemOk.netPaidCents, 6000);
    assert.equal(redeemOk.physicalCogsCents, 200);

    // Customer session now automatically reflects 'redeemed' status!
    const sessionAfterRedeem = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: 'fairway-pines-golf',
      campaignSlug: 'tuesday-bay-pass',
      sessionTokenHash: 'sess-hash-customer-a',
      now: tueEligibleClock,
    });
    assert.equal(sessionAfterRedeem.found, true);
    if (sessionAfterRedeem.found) {
      assert.equal(sessionAfterRedeem.activeReward?.effectiveStatus, 'redeemed');
    }

    // 7. Riverbend Goods price-discount Refined Option A test ($8 off $40+):
    const rbClaim = await issueServerReward(adapter, {
      merchantSlug: 'riverbend-goods',
      campaignSlug: 'midweek-shop-perk',
      sessionTokenHash: 'sess-hash-customer-rb',
      now: wedEligibleClock,
    });
    assert.equal(rbClaim.ok, true);
    if (!rbClaim.ok) throw new Error('Expected rbClaim ok');

    const rbRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.riverbendGoods,
      locationId: LOCAL_SYNTHETIC_IDS.locations.riverbendDowntown,
      campaignId: LOCAL_SYNTHETIC_IDS.campaigns.riverbendMidweek,
      issuedRewardId: rbClaim.reward.issuedRewardId,
      redeemedByUserId: LOCAL_SYNTHETIC_IDS.users.riverbendEmployee,
      idempotencyKey: 'idem-rb-valid-1',
      subtotalCents: 5000,
      now: wedEligibleClock,
      enforceRedemptionWindow: true,
    });
    assert.equal(rbRedeem.ok, true);
    if (rbRedeem.ok) {
      assert.equal(rbRedeem.subtotalCents, 5000);
      assert.equal(rbRedeem.discountCents, 800);
      assert.equal(rbRedeem.netPaidCents, 4200);
      assert.equal(rbRedeem.physicalCogsCents, 0);
    }

    // 8. Conflicting idempotency key reuse throws 409 BridgeIdempotencyConflictError
    await assert.rejects(
      () =>
        recordAtomicRedemptionAndTransaction(adapter, {
          merchantId: LOCAL_SYNTHETIC_IDS.merchants.riverbendGoods,
          locationId: LOCAL_SYNTHETIC_IDS.locations.riverbendDowntown,
          campaignId: LOCAL_SYNTHETIC_IDS.campaigns.riverbendMidweek,
          issuedRewardId: rbClaim.reward.issuedRewardId,
          redeemedByUserId: LOCAL_SYNTHETIC_IDS.users.riverbendEmployee,
          idempotencyKey: 'idem-rb-valid-1',
          subtotalCents: 7500,
          now: wedEligibleClock,
          enforceRedemptionWindow: true,
        }),
      BridgeIdempotencyConflictError
    );

    // 9. Elevated RBAC on reversal: merchant_employee MUST be rejected with BridgeAuthorizationError!
    await assert.rejects(
      () =>
        recordTransactionReversal(adapter, {
          merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
          transactionId: redeemOk.transactionId,
          reversalType: 'void_recoverable',
          reason: 'Employee attempted unauthorized void',
          actorUserId: LOCAL_SYNTHETIC_IDS.users.fairwayEmployeeA,
          actorRole: 'merchant_employee',
          idempotencyKey: 'idem-rev-unauth',
        }),
      BridgeAuthorizationError
    );

    // Merchant Owner void succeeds and marks physical COGS ($2.00) recoverable
    const ownerVoid = await recordTransactionReversal(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
      transactionId: redeemOk.transactionId,
      reversalType: 'void_recoverable',
      reason: 'Customer cancelled bay before session began',
      actorUserId: LOCAL_SYNTHETIC_IDS.users.fairwayOwner,
      actorRole: 'merchant_owner',
      idempotencyKey: 'idem-rev-owner-1',
    });
    assert.equal(ownerVoid.newStatus, 'voided');
    assert.equal(ownerVoid.recoveredCogsCents, 200);
    assert.equal(ownerVoid.incurredCogsCents, 0);
  } finally {
    await db.close();
  }
});
