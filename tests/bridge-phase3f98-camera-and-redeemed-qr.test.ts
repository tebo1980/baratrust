import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PNG } from 'pngjs';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  CameraSessionLifecycleGuard,
  decodeQrFromImageData,
  initializeCameraSession,
  resolveCameraFacingMode,
  resolveNextSwitchCameraTarget,
  selectPreferredFrontCameraId,
  selectPreferredRearCameraId,
  stopMediaStreamTracks,
  type MinimalMediaStreamLike,
  type MinimalMediaTrackLike,
  type VideoDeviceDescriptor,
} from '../src/lib/bridge/qr-scanner-engine';
import {
  buildIndividualRewardQrPayload,
  generateLocalQrPngBuffer,
  parseBridgeScannedInput,
} from '../src/lib/bridge/qr';
import { createSignedGuestSessionToken } from '../src/lib/bridge/codes';
import {
  createGuidedCampaign,
  createMerchantWithLocation,
} from '../src/lib/bridge/operator-service';
import {
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
} from '../src/lib/bridge/transactions';
import { loadMerchantDashboardAnalytics } from '../src/lib/bridge/analytics-ledger';

interface MockTrackedStream extends MinimalMediaStreamLike {
  readonly deviceId: string;
  readonly facingMode: string | undefined;
  readonly track: MinimalMediaTrackLike & { stopped: boolean; stopCount: number };
}

function makeTrackedStream(
  deviceId: string,
  label: string,
  facingMode?: 'environment' | 'user'
): MockTrackedStream {
  const track: MinimalMediaTrackLike & { stopped: boolean; stopCount: number } = {
    stopped: false,
    stopCount: 0,
    label,
    stop() {
      this.stopped = true;
      this.stopCount += 1;
    },
    getSettings: () => ({
      deviceId,
      facingMode,
      width: 1280,
      height: 720,
    }),
    getCapabilities: () => ({ focusMode: ['continuous'], torch: false }),
    applyConstraints: async () => {},
  };
  return {
    deviceId,
    facingMode,
    track,
    getTracks: () => [track],
    getVideoTracks: () => [track],
  };
}

async function setupPglite(): Promise<{ db: PGlite; adapter: BridgeTransactionAdapter }> {
  const db = new PGlite();
  const root = process.cwd();
  for (const mig of [
    'drizzle/0004_bridge_production_foundation.sql',
    'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
    'drizzle/0006_bridge_phase3d_operations_bi.sql',
  ]) {
    await db.exec(fs.readFileSync(path.join(root, mig), 'utf8'));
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

test('Phase 3F.9.8 Camera Switching: Samsung Galaxy S25 Ultra (4 rear lenses + 1 front camera) flips Rear <-> Front on EVERY single press with zero wasted rear-lens hops', async () => {
  const s25UltraDevices: VideoDeviceDescriptor[] = [
    { deviceId: 'cam_front', label: 'camera2 1, facing front', kind: 'videoinput' },
    { deviceId: 'cam_main_rear', label: 'camera2 0, facing back', kind: 'videoinput' },
    { deviceId: 'cam_uw_rear', label: 'camera2 2, facing back ultra-wide', kind: 'videoinput' },
    { deviceId: 'cam_tele3_rear', label: 'camera2 3, facing back telephoto 3x', kind: 'videoinput' },
    { deviceId: 'cam_tele5_rear', label: 'camera2 4, facing back telephoto 5x', kind: 'videoinput' },
  ];

  assert.equal(selectPreferredRearCameraId(s25UltraDevices), 'cam_main_rear');
  assert.equal(selectPreferredFrontCameraId(s25UltraDevices), 'cam_front');

  const guard = new CameraSessionLifecycleGuard();
  const createdStreams: MockTrackedStream[] = [];
  const acquireStream = async (
    deviceId: string | null,
    facingMode?: 'environment' | 'user' | null
  ) => {
    const resolvedId =
      deviceId ??
      (facingMode === 'user' ? 'cam_front' : 'cam_uw_rear'); // simulate Chrome defaulting to ultrawide first
    const dev = s25UltraDevices.find((d) => d.deviceId === resolvedId)!;
    const facing = resolveCameraFacingMode({ label: dev.label }) === 'user' ? 'user' : 'environment';
    const s = makeTrackedStream(dev.deviceId, dev.label, facing);
    createdStreams.push(s);
    return s;
  };

  // Startup: auto-selects main rear 1x wide (`cam_main_rear`) and stops initial ultrawide stream
  const gen1 = guard.beginSession();
  const init1 = await initializeCameraSession({
    generation: gen1,
    guard,
    explicitDeviceId: null,
    acquireStream,
    enumerateVideoDevices: async () => s25UltraDevices,
  });
  assert.equal(init1.status, 'ready');
  if (init1.status !== 'ready') return;
  assert.equal(init1.resolvedDeviceId, 'cam_main_rear');
  assert.equal(init1.resolvedFacingMode, 'environment');
  assert.equal(createdStreams[0].track.stopped, true); // initial ultrawide stopped cleanly
  assert.equal(init1.stream.track.stopped, false);

  // PRESS #1: Must flip IMMEDIATELY to front camera (`cam_front`, `user`) — NOT rear ultrawide!
  const target1 = resolveNextSwitchCameraTarget({
    devices: init1.devices,
    activeDeviceId: init1.resolvedDeviceId,
    activeFacingMode: init1.resolvedFacingMode,
  });
  assert.ok(target1);
  assert.equal(target1.deviceId, 'cam_front');
  assert.equal(target1.targetFacingMode, 'user');

  stopMediaStreamTracks(init1.stream);
  const gen2 = guard.beginSession();
  const init2 = await initializeCameraSession({
    generation: gen2,
    guard,
    explicitDeviceId: target1.deviceId,
    preferredFacingMode: target1.targetFacingMode,
    acquireStream,
    enumerateVideoDevices: async () => s25UltraDevices,
  });
  assert.equal(init2.status, 'ready');
  if (init2.status !== 'ready') return;
  assert.equal(init2.resolvedDeviceId, 'cam_front');
  assert.equal(init2.resolvedFacingMode, 'user');
  assert.equal(init1.stream.track.stopped, true);
  assert.equal(init2.stream.track.stopped, false);

  // PRESS #2: Must flip IMMEDIATELY back to primary rear camera (`cam_main_rear`, `environment`)!
  const target2 = resolveNextSwitchCameraTarget({
    devices: init2.devices,
    activeDeviceId: init2.resolvedDeviceId,
    activeFacingMode: init2.resolvedFacingMode,
  });
  assert.ok(target2);
  assert.equal(target2.deviceId, 'cam_main_rear');
  assert.equal(target2.targetFacingMode, 'environment');

  stopMediaStreamTracks(init2.stream);
  const gen3 = guard.beginSession();
  const init3 = await initializeCameraSession({
    generation: gen3,
    guard,
    explicitDeviceId: target2.deviceId,
    preferredFacingMode: target2.targetFacingMode,
    acquireStream,
    enumerateVideoDevices: async () => s25UltraDevices,
  });
  assert.equal(init3.status, 'ready');
  if (init3.status !== 'ready') return;
  assert.equal(init3.resolvedDeviceId, 'cam_main_rear');
  assert.equal(init3.resolvedFacingMode, 'environment');

  // Stop final stream -> zero abandoned live tracks across all 4 created streams!
  stopMediaStreamTracks(init3.stream);
  assert.equal(
    createdStreams.filter((s) => !s.track.stopped).length,
    0,
    'Zero live camera tracks should remain after cleanup'
  );
});

test('Phase 3F.9.8 Camera Switching: Generic/unlabeled cameras and missing deviceIds never waste Press #1 re-selecting the active camera', () => {
  const genericDevices: VideoDeviceDescriptor[] = [
    { deviceId: 'dev_0', label: 'Camera 1', kind: 'videoinput' },
    { deviceId: 'dev_1', label: 'Camera 2', kind: 'videoinput' },
  ];

  // Even if activeDeviceId is null/unmatched, press #1 picks index 1 (not index 0 default!)
  const tUnmatched = resolveNextSwitchCameraTarget({
    devices: genericDevices,
    activeDeviceId: null,
    activeFacingMode: 'unknown',
  });
  assert.deepEqual(tUnmatched, { deviceId: 'dev_1', targetFacingMode: null });

  // From dev_1 -> dev_0; from dev_0 -> dev_1
  const tFrom1 = resolveNextSwitchCameraTarget({
    devices: genericDevices,
    activeDeviceId: 'dev_1',
    activeFacingMode: 'unknown',
  });
  assert.deepEqual(tFrom1, { deviceId: 'dev_0', targetFacingMode: null });

  const tFrom0 = resolveNextSwitchCameraTarget({
    devices: genericDevices,
    activeDeviceId: 'dev_0',
    activeFacingMode: 'unknown',
  });
  assert.deepEqual(tFrom0, { deviceId: 'dev_1', targetFacingMode: null });

  // FacingMode-only fallback when enumerateDevices returns only 1 entry
  const tFacingFallback = resolveNextSwitchCameraTarget({
    devices: [{ deviceId: 'only_0', label: '', kind: 'videoinput' }],
    activeDeviceId: 'only_0',
    activeFacingMode: 'environment',
  });
  assert.deepEqual(tFacingFallback, { deviceId: null, targetFacingMode: 'user' });
});

test('Phase 3F.9.8 Redeemed QR & Repeat Visit Analytics (DB + real QR PNG behavioral): unfaded redeemed QR screenshot & manual code both return already_redeemed, faded+REDEEMED overlay intentionally obscures optical scan, duplicate tx impossible, and same-session repeat visits reconcile honestly', async () => {
  const { db, adapter } = await setupPglite();
  try {
    const adminId = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_op_3f98', 'op3f98@baratrust.com', 'Todd Operator', true)
         RETURNING id`
      )
    ).rows[0].id;

    const m = await createMerchantWithLocation(adapter, adminId, {
      slug: 'riverview-sim-3f98',
      businessName: 'Riverview Links & Sim Lounge',
      industryLabel: 'Hospitality',
      tagline: 'Indoor Sim Lounge',
      logoUrl: '',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#FAF7F0',
      internalNotes: '',
      initialLocation: {
        name: 'Riverfront Lounge — Main Bay Floor',
        addressLine: '100 Riverfront Dr',
        city: 'Jeffersonville',
        state: 'IN',
        postalCode: '47130',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });
    const camp = await createGuidedCampaign(adapter, adminId, {
      merchantId: m.merchantId,
      locationId: m.locationId,
      slug: 'midweek-play-and-save',
      name: 'Midweek Play & Save',
      description: '',
      businessObjective: 'increase_slow_period_traffic',
      experienceTemplate: 'guaranteed-offer',
      allowRandomizedLive: false,
      loyaltyMode: 'none',
      businessTimezone: 'America/Kentucky/Louisville',
      startsAtIso: '2026-12-01T05:00:00.000Z',
      endsAtIso: '2027-02-01T04:59:59.000Z',
      eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6],
      windowStartMinute: 0,
      windowEndMinute: 1439,
      headline: '$10 Off $55+ Simulator Bay & Lounge Visit',
      subheadline: 'Test',
      ctaLabel: 'Claim',
      termsSummary: 'Min $55',
      rewardExpiryDays: 14,
      participationPolicy: 'rolling_24h',
      cooldownSeconds: 86400,
      allowMultipleOutstanding: false,
      campaignIssuanceCap: 150,
      maxPromotionalExposureCents: 150000,
      budgetWarningThresholdBps: 8000,
      existingRewardPolicyOnStop: 'honor_issued_valid',
      serviceFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      defaultIncrementalityBps: 6000,
      defaultMarginBps: 6500,
      internalNotes: '',
      pulseContext: {},
      rewards: [
        {
          codePrefix: 'RVL',
          title: '$10 Off $55+ Simulator Bay & Lounge Visit',
          subtitle: 'Valid on qualifying visits',
          badgeLabel: '$10 OFF',
          isPriceDiscount: true,
          retailValueCents: 1000,
          discountCents: 1000,
          physicalCogsCents: 0,
          minSpendCents: 5500,
          distributionWeight: 100,
          maxInventory: 150,
          terms: ['Min $55'],
        },
      ],
      activateImmediately: true,
    });

    const day1 = new Date('2026-12-28T22:41:58.000Z');
    const day2Issue = new Date('2026-12-29T05:20:55.000Z');
    const day2Redeem = new Date('2026-12-30T04:26:55.000Z');
    const guestSession = createSignedGuestSessionToken({ now: new Date('2026-12-24T22:38:03.000Z') });

    // Issue Pass #1 & capture its unfaded original QR PNG (like a customer screenshot taken before redemption)
    const iss1 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: camp.slug,
      sessionTokenHash: guestSession.sessionTokenHash,
      now: new Date('2026-12-24T22:38:03.000Z'),
    });
    assert.ok(iss1.ok);
    if (!iss1.ok) return;

    const qrPayload1 = buildIndividualRewardQrPayload(iss1.reward.publicReference);
    const originalQrPng = PNG.sync.read(await generateLocalQrPngBuffer(qrPayload1, { width: 320 }));

    // Redeem Pass #1 ($65 / -$10 / $55)
    const tx1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: m.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: iss1.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: '3f98-day1-tx',
      subtotalCents: 6500,
      now: day1,
    });
    assert.ok(tx1.ok);

    // 2A. Unfaded original screenshot of redeemed QR decodes cleanly and server returns `already_redeemed`!
    const decodedOriginal = decodeQrFromImageData(
      new Uint8ClampedArray(originalQrPng.data),
      originalQrPng.width,
      originalQrPng.height
    );
    assert.ok(decodedOriginal, 'Unfaded screenshot of redeemed QR must still decode optically');
    assert.equal(decodedOriginal.payload, qrPayload1);
    const parsedQr = parseBridgeScannedInput(decodedOriginal.payload);
    const lookupFromScreenshot = await lookupRewardForMerchant(adapter, {
      merchantId: m.merchantId,
      locationId: m.locationId,
      parsedInput: parsedQr,
      now: day1,
    });
    assert.equal(lookupFromScreenshot.canRedeem, false);
    assert.equal(lookupFromScreenshot.statusCode, 'already_redeemed');

    // 2B. Intentional REDEEMED overlay (opacity-55 + bg-white/75 + centered solid REDEEMED pill over center modules)
    //     obscures optical scanning on live redeemed ticket screen (confirming intentional UI stamp, not scanner bug)
    const overlayData = new Uint8ClampedArray(originalQrPng.data.length);
    for (let y = 0; y < originalQrPng.height; y++) {
      for (let x = 0; x < originalQrPng.width; x++) {
        const idx = (y * originalQrPng.width + x) * 4;
        // Simulate opacity-55 + bg-white/75 veil (~13.75% residual contrast)
        const r = Math.round(255 - (255 - originalQrPng.data[idx]) * 0.1375);
        const g = Math.round(255 - (255 - originalQrPng.data[idx + 1]) * 0.1375);
        const b = Math.round(255 - (255 - originalQrPng.data[idx + 2]) * 0.1375);
        // Simulate opaque centered REDEEMED badge covering middle ~160x64 px of 320x320 QR
        const inBadge = x >= 80 && x <= 240 && y >= 128 && y <= 192;
        overlayData[idx] = inBadge ? 254 : r;
        overlayData[idx + 1] = inBadge ? 242 : g;
        overlayData[idx + 2] = inBadge ? 242 : b;
        overlayData[idx + 3] = 255;
      }
    }
    const decodedWithStamp = decodeQrFromImageData(overlayData, originalQrPng.width, originalQrPng.height);
    assert.equal(
      decodedWithStamp,
      null,
      'Intentional faded QR + centered REDEEMED stamp obscures center modules so live redeemed ticket is visually non-scannable'
    );

    // 2C. Manual code lookup returns already_redeemed & duplicate redemption attempt is impossible
    const lookupManual = await lookupRewardForMerchant(adapter, {
      merchantId: m.merchantId,
      locationId: m.locationId,
      parsedInput: { kind: 'manual_code', manualCode: iss1.reward.manualCode },
      now: day1,
    });
    assert.equal(lookupManual.canRedeem, false);
    assert.equal(lookupManual.statusCode, 'already_redeemed');

    const dupAttempt = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: m.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: iss1.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: '3f98-day1-dup',
      subtotalCents: 6500,
      now: day1,
    });
    assert.equal(dupAttempt.ok, false);
    if (!dupAttempt.ok) {
      assert.equal(dupAttempt.reason, 'already_redeemed');
    }

    // 3. Repeat-visit analytics reproduction: same anonymous session issues & redeems Pass #2 on Day 2 ($65 / -$10 / $55)
    const iss2 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: camp.slug,
      sessionTokenHash: guestSession.sessionTokenHash,
      now: day2Issue,
    });
    assert.ok(iss2.ok);
    if (!iss2.ok) return;
    assert.notEqual(iss2.reward.issuedRewardId, iss1.reward.issuedRewardId);

    const tx2 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: m.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: iss2.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: '3f98-day2-tx',
      subtotalCents: 6500,
      now: day2Redeem,
    });
    assert.ok(tx2.ok);

    // Exact Riverview dashboard ledger reconciliation:
    const dash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      now: day2Redeem,
    });
    assert.ok(dash);
    assert.equal(dash.funnel.uniqueParticipants, 1);
    assert.equal(dash.funnel.rewardsIssued, 2);
    assert.equal(dash.funnel.rewardsRedeemed, 2);
    assert.equal(dash.financials.recorded.completedTransactionCount, 2);
    assert.equal(dash.financials.recorded.preDiscountSubtotalCents, 13000); // $130.00
    assert.equal(dash.financials.recorded.customerBillDiscountsCents, 2000); // $20.00
    assert.equal(dash.financials.recorded.actualNetPaidCents, 11000); // $110.00
    assert.equal(dash.financials.activeModel.totalCampaignCostCents, 51900); // $519.00
    assert.equal(dash.financials.activeModel.estimatedIncrementalRevenueCents, 7800); // $78.00 (60% of $130)
    // Strictly conservative identity semantics: 0 staff-classified returning & 0 identity-linked repeat visits
    assert.equal(dash.financials.recorded.returningCustomerCount, 0);
    assert.equal(dash.financials.recorded.confirmedSubsequentVisitCount, 0);
    assert.equal(dash.financials.recorded.confirmedSubsequentVisitRevenueCents, 0);
  } finally {
    await db.close();
  }
});
