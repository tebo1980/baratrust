import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  computeSameBrowserRepeatRedemptions,
  SAME_BROWSER_REPEAT_CAVEAT_NOTE,
} from '../src/lib/bridge/financials';
import {
  buildBusinessPulseHandoffExport,
  loadMerchantDashboardAnalytics,
} from '../src/lib/bridge/analytics-ledger';
import {
  approveCampaignReport,
  createCampaignReportDraft,
  createGuidedCampaign,
  createMerchantLocation,
  createMerchantWithLocation,
} from '../src/lib/bridge/operator-service';
import { renderMerchantReportHtml } from '../src/lib/bridge/report-pdf';
import {
  issueServerReward,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
} from '../src/lib/bridge/transactions';
import { createSignedGuestSessionToken } from '../src/lib/bridge/codes';
import {
  CameraSessionLifecycleGuard,
  initializeCameraSession,
  resolveNextSwitchCameraTarget,
  stopMediaStreamTracks,
  type MinimalMediaStreamLike,
  type MinimalMediaTrackLike,
  type VideoDeviceDescriptor,
} from '../src/lib/bridge/qr-scanner-engine';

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

interface MockStream extends MinimalMediaStreamLike {
  readonly deviceId: string;
  readonly facingMode?: string;
  readonly track: MinimalMediaTrackLike & { stopped: boolean; stopCount: number };
}

function makeMockStream(
  deviceId: string,
  label: string,
  facingMode?: 'environment' | 'user'
): MockStream {
  const track: MinimalMediaTrackLike & { stopped: boolean; stopCount: number } = {
    stopped: false,
    stopCount: 0,
    label,
    stop() {
      this.stopped = true;
      this.stopCount += 1;
    },
    getSettings: () => ({ deviceId, facingMode, width: 1280, height: 720 }),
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

test('Phase 3F.9.9 Pure Repeat Engine: handles distinct sessions, repeated sessions, deterministic timestamp+ID ordering, voids/refunds exclusion, and prior-period date filtering', () => {
  // 1. Different sessions -> 0 repeats
  const distinct = computeSameBrowserRepeatRedemptions({
    transactions: [
      { id: 'tx-1', sessionId: 'sess-a', status: 'completed', subtotalCents: 6500, discountCents: 1000, transactionAtIso: '2026-12-28T18:00:00Z' },
      { id: 'tx-2', sessionId: 'sess-b', status: 'completed', subtotalCents: 7500, discountCents: 1000, transactionAtIso: '2026-12-29T18:00:00Z' },
    ],
  });
  assert.deepEqual(distinct, {
    sameBrowserRepeatRedemptionsCount: 0,
    sameBrowserRepeatRevenueCents: 0,
    sameBrowserRepeatSessionsCount: 0,
  });

  // 2. Deterministic ordering (input intentionally out-of-order, including equal-timestamp ID tie-break)
  //    First tx for sess-a is tx-01 ($45 net), second is tx-02 ($55 net), third is tx-03 ($70 net)
  //    Voided & refunded transactions are strictly excluded!
  const ordered = computeSameBrowserRepeatRedemptions({
    transactions: [
      { id: 'tx-03', sessionId: 'sess-a', status: 'completed', subtotalCents: 8000, discountCents: 1000, transactionAtIso: '2026-12-29T18:00:00Z' },
      { id: 'tx-02', sessionId: 'sess-a', status: 'completed', subtotalCents: 6500, discountCents: 1000, transactionAtIso: '2026-12-28T18:00:00Z' },
      { id: 'tx-01', sessionId: 'sess-a', status: 'completed', subtotalCents: 5500, discountCents: 1000, transactionAtIso: '2026-12-28T18:00:00Z' },
      { id: 'tx-void', sessionId: 'sess-a', status: 'voided', subtotalCents: 9900, discountCents: 1000, transactionAtIso: '2026-12-30T18:00:00Z' },
      { id: 'tx-refund', sessionId: 'sess-a', status: 'refunded', subtotalCents: 9900, discountCents: 1000, transactionAtIso: '2026-12-30T19:00:00Z' },
      // sess-c has voided visit #1 and completed visit #2 -> visit #2 is its FIRST completed visit (0 repeats!)
      { id: 'tx-c1', sessionId: 'sess-c', status: 'voided', subtotalCents: 6500, discountCents: 1000, transactionAtIso: '2026-12-28T10:00:00Z' },
      { id: 'tx-c2', sessionId: 'sess-c', status: 'completed', subtotalCents: 6500, discountCents: 1000, transactionAtIso: '2026-12-29T10:00:00Z' },
    ],
  });
  assert.deepEqual(ordered, {
    sameBrowserRepeatRedemptionsCount: 2,
    sameBrowserRepeatRevenueCents: 5500 + 7000,
    sameBrowserRepeatSessionsCount: 1,
  });

  // 3. Date-filtered window with qualifying prior visit outside reporting window
  const dateFiltered = computeSameBrowserRepeatRedemptions({
    transactions: [
      { id: 'tx-in-window', sessionId: 'sess-prior', status: 'completed', subtotalCents: 6500, discountCents: 1000, transactionAtIso: '2026-12-30T04:26:55Z' },
    ],
    priorCompletedSessionIds: ['sess-prior'],
  });
  assert.deepEqual(dateFiltered, {
    sameBrowserRepeatRedemptionsCount: 1,
    sameBrowserRepeatRevenueCents: 5500,
    sameBrowserRepeatSessionsCount: 1,
  });
});

test('Phase 3F.9.9 Repeat Engagement DB Behavioral: exact Riverview parity (1 session, 2 completed, 1 same-browser repeat, $55 repeat / $110 total), reversals, date filtering, location isolation, BI, Pulse export, and HTML report', async () => {
  const { db, adapter } = await setupPglite();
  try {
    const adminId = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('clerk_op_3f99', 'op3f99@baratrust.com', 'Todd Operator', true)
         RETURNING id`
      )
    ).rows[0].id;

    const m = await createMerchantWithLocation(adapter, adminId, {
      slug: 'riverview-3f99',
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
    const locA = m.locationId;
    const locB = (
      await createMerchantLocation(adapter, adminId, {
        merchantId: m.merchantId,
        name: 'Westside Annex (Loc B)',
        addressLine: '200 West Dr',
        city: 'Jeffersonville',
        state: 'IN',
        postalCode: '47130',
        businessTimezone: 'America/Kentucky/Louisville',
      })
    ).id;

    const makeCamp = async (locationId: string, slug: string, name: string, prefix: string) =>
      createGuidedCampaign(adapter, adminId, {
        merchantId: m.merchantId,
        locationId,
        slug,
        name,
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
            codePrefix: prefix,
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

    const campA = await makeCamp(locA, 'midweek-play-and-save', 'Midweek Play & Save', 'RVL');
    const campB = await makeCamp(locB, 'westside-offer', 'Westside Offer', 'WSO');

    const sess1 = createSignedGuestSessionToken({ now: new Date('2026-12-24T22:38:03Z') });
    const day1Redeem = new Date('2026-12-28T22:41:58Z');
    const day2Issue = new Date('2026-12-29T05:20:55Z');
    const day2Redeem = new Date('2026-12-30T04:26:55Z');

    // Exact Riverview scenario at Loc A: 1 session, 2 completed $65/$10/$55 visits across Dec 28 & Dec 30
    const iss1 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: sess1.sessionTokenHash,
      now: new Date('2026-12-24T22:38:03Z'),
    });
    assert.ok(iss1.ok);
    if (!iss1.ok) return;
    const tx1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: iss1.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'rv-tx-1',
      subtotalCents: 6500,
      now: day1Redeem,
    });
    assert.ok(tx1.ok);

    const iss2 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: sess1.sessionTokenHash,
      now: day2Issue,
    });
    assert.ok(iss2.ok);
    if (!iss2.ok) return;
    const tx2 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: iss2.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 'rv-tx-2',
      subtotalCents: 6500,
      now: day2Redeem,
    });
    assert.ok(tx2.ok);

    // Verify exact Riverview dashboard numbers on Loc A!
    const dashRv = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      now: day2Redeem,
    });
    assert.ok(dashRv);
    assert.equal(dashRv.funnel.uniqueParticipants, 1);
    assert.equal(dashRv.financials.recorded.completedTransactionCount, 2);
    assert.equal(dashRv.financials.recorded.actualNetPaidCents, 11000); // $110 total net sales
    assert.equal(dashRv.loyalty.sameBrowserRepeatRedemptionsCount, 1); // 1 same-browser repeat
    assert.equal(dashRv.loyalty.sameBrowserRepeatRevenueCents, 5500); // $55 associated repeat net sales
    assert.equal(dashRv.loyalty.sameBrowserRepeatSessionsCount, 1);
    assert.equal(dashRv.loyalty.verifiedLinkedRepeatTrackingAvailable, false); // unavailable != measured 0
    assert.equal(dashRv.loyalty.confirmedSubsequentVisitsCount, 0);
    assert.equal(dashRv.financials.recorded.returningCustomerCount, 0); // never fabricates returning
    assert.equal(dashRv.loyalty.sameBrowserRepeatCaveatNote, SAME_BROWSER_REPEAT_CAVEAT_NOTE);

    // Verify BI observation, Business Pulse export, and HTML report all display Same-Browser Repeat Redemptions & caveats!
    const mixObs = dashRv.intelligence.verifiedObservations.find((o) => o.id === 'obs_customer_mix');
    assert.ok(mixObs);
    assert.ok(mixObs.detail.includes('Same-Browser Repeat Redemption'));
    assert.ok(mixObs.detail.includes('$55.00'));
    assert.ok(mixObs.detail.includes('unavailable for this anonymous campaign'));
    assert.ok(/shared devices|browser storage/i.test(mixObs.detail));

    const pulse = buildBusinessPulseHandoffExport(dashRv);
    assert.equal(pulse.verifiedMetrics.sameBrowserRepeatRedemptionsCount, 1);
    assert.equal(pulse.verifiedMetrics.sameBrowserRepeatRevenueCents, 5500);
    assert.equal(pulse.verifiedMetrics.verifiedLinkedRepeatTrackingAvailable, false);

    const draft = await createCampaignReportDraft(adapter, adminId, {
      merchantId: m.merchantId,
      campaignId: campA.campaignId,
      isFictionalTestData: true,
      now: day2Redeem,
    });
    const approved = await approveCampaignReport(adapter, adminId, draft.id, {
      confirmHumanReview: true,
      confirmedReportId: draft.id,
      approvedAt: day2Redeem,
    });
    const html = renderMerchantReportHtml(approved);
    assert.ok(html.includes('Same-Browser Repeat Redemptions'));
    assert.ok(html.includes('$55.00'));
    assert.ok(html.includes('Unavailable (anonymous participation'));
    assert.ok(html.includes('Shared devices, cleared browser storage'));

    // Verify date-filtered reporting: filter strictly to Dec 29..Dec 31 (Tx #1 Dec 28 is outside window!)
    // Qualifying prior visit on Dec 28 MUST still make Dec 30 count as 1 Same-Browser Repeat Redemption ($55)!
    const dashDateFiltered = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      dateFromIso: '2026-12-29T00:00:00.000Z',
      dateToIso: '2026-12-31T23:59:59.000Z',
      now: day2Redeem,
    });
    assert.ok(dashDateFiltered);
    assert.equal(dashDateFiltered.financials.recorded.completedTransactionCount, 1);
    assert.equal(dashDateFiltered.financials.recorded.actualNetPaidCents, 5500);
    assert.equal(dashDateFiltered.loyalty.sameBrowserRepeatRedemptionsCount, 1);
    assert.equal(dashDateFiltered.loyalty.sameBrowserRepeatRevenueCents, 5500);

    // Verify reversals/refunds exclusion: add sess2 with a voided visit #1 + completed visit #2 -> 0 extra repeats,
    // and sess3 with a completed visit #1 + refunded visit #2 -> 0 extra repeats!
    const sess2 = createSignedGuestSessionToken({ now: day1Redeem });
    const s2Iss1 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: sess2.sessionTokenHash,
      now: new Date('2026-12-25T12:00:00Z'),
    });
    assert.ok(s2Iss1.ok);
    if (!s2Iss1.ok) return;
    const s2Tx1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: s2Iss1.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 's2-tx1-void',
      subtotalCents: 6500,
      now: new Date('2026-12-26T12:00:00Z'),
    });
    assert.ok(s2Tx1.ok);
    if (!s2Tx1.ok) return;
    await recordTransactionReversal(adapter, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      transactionId: s2Tx1.transactionId,
      reversalType: 'void_recoverable',
      reason: 'Void first visit',
      actorUserId: adminId,
      actorRole: 'baratrust_admin',
      idempotencyKey: 's2-void-1',
    });
    const s2Iss2 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: sess2.sessionTokenHash,
      now: new Date('2026-12-29T12:00:00Z'),
    });
    assert.ok(s2Iss2.ok);
    if (!s2Iss2.ok) return;
    const s2Tx2 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: s2Iss2.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 's2-tx2-ok',
      subtotalCents: 7500,
      now: new Date('2026-12-30T05:00:00Z'),
    });
    assert.ok(s2Tx2.ok);

    // Refunded 2nd visit on sess1 must NOT add a 2nd repeat!
    const s1Iss3 = await issueServerReward(adapter, {
      merchantSlug: m.slug,
      campaignSlug: campA.slug,
      sessionTokenHash: sess1.sessionTokenHash,
      now: new Date('2026-12-31T06:00:00Z'),
    });
    assert.ok(s1Iss3.ok);
    if (!s1Iss3.ok) return;
    const s1Tx3 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      campaignId: campA.campaignId,
      issuedRewardId: s1Iss3.reward.issuedRewardId,
      redeemedByUserId: adminId,
      idempotencyKey: 's1-tx3-refund',
      subtotalCents: 8500,
      now: new Date('2026-12-31T07:00:00Z'),
    });
    assert.ok(s1Tx3.ok);
    if (!s1Tx3.ok) return;
    await recordTransactionReversal(adapter, {
      merchantId: m.merchantId,
      scopedLocationId: locA,
      transactionId: s1Tx3.transactionId,
      reversalType: 'refund_cogs_incurred',
      reason: 'Refund third visit',
      actorUserId: adminId,
      actorRole: 'baratrust_admin',
      idempotencyKey: 's1-refund-3',
    });

    // Location B repeat redemptions must NEVER leak into Location A dashboard!
    const sessB = createSignedGuestSessionToken({ now: day1Redeem });
    for (const [idx, ts] of [
      ['b1', new Date('2026-12-26T15:00:00Z')],
      ['b2', new Date('2026-12-29T15:00:00Z')],
    ] as const) {
      const ib = await issueServerReward(adapter, {
        merchantSlug: m.slug,
        campaignSlug: campB.slug,
        sessionTokenHash: sessB.sessionTokenHash,
        now: ts,
      });
      assert.ok(ib.ok);
      if (!ib.ok) return;
      const tb = await recordAtomicRedemptionAndTransaction(adapter, {
        merchantId: m.merchantId,
        locationId: locB,
        campaignId: campB.campaignId,
        issuedRewardId: ib.reward.issuedRewardId,
        redeemedByUserId: adminId,
        idempotencyKey: `locb-${idx}`,
        subtotalCents: 9000,
        now: ts,
      });
      assert.ok(tb.ok);
    }

    const dashLocAAfter = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      now: new Date('2026-12-31T12:00:00Z'),
    });
    assert.ok(dashLocAAfter);
    // Still ONLY 1 same-browser repeat ($55) at Loc A (voided sess2 visit #1, refunded sess1 visit #3, and Loc B repeat all excluded!)
    assert.equal(dashLocAAfter.loyalty.sameBrowserRepeatRedemptionsCount, 1);
    assert.equal(dashLocAAfter.loyalty.sameBrowserRepeatRevenueCents, 5500);

    // Date-filtered Loc A check on Dec 29..Dec 31: sess2's voided Dec 26 visit does NOT qualify as prior visit!
    const dashLocADateAfter = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: locA,
      dateFromIso: '2026-12-29T00:00:00.000Z',
      dateToIso: '2026-12-31T23:59:59.000Z',
      now: new Date('2026-12-31T12:00:00Z'),
    });
    assert.ok(dashLocADateAfter);
    assert.equal(dashLocADateAfter.loyalty.sameBrowserRepeatRedemptionsCount, 1);
    assert.equal(dashLocADateAfter.loyalty.sameBrowserRepeatRevenueCents, 5500);

    // Merchant-wide owner sees BOTH Loc A repeat ($55) + Loc B repeat ($80) = 2 repeats, $135!
    const dashWide = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: m.merchantId,
      locationId: null,
      now: new Date('2026-12-31T12:00:00Z'),
    });
    assert.ok(dashWide);
    assert.equal(dashWide.loyalty.sameBrowserRepeatRedemptionsCount, 2);
    assert.equal(dashWide.loyalty.sameBrowserRepeatRevenueCents, 5500 + 8000);
  } finally {
    await db.close();
  }
});

test('Phase 3F.9.9 Camera Fallback: unlabeled multiple rear cameras prioritize opposite facingMode FIRST, handle missing labels/IDs, unavailable front cameras, and rapid switching with 0 leaked tracks', async () => {
  // 1. Multiple unlabeled rear cameras + 1 unlabeled front camera, activeFacingMode='environment'
  const unlabeledMultiRear: VideoDeviceDescriptor[] = [
    { deviceId: 'u_rear_1', label: '', kind: 'videoinput' },
    { deviceId: 'u_rear_2', label: 'Camera 2', kind: 'videoinput' },
    { deviceId: 'u_front', label: 'Camera 3', kind: 'videoinput' },
  ];
  const target1 = resolveNextSwitchCameraTarget({
    devices: unlabeledMultiRear,
    activeDeviceId: 'u_rear_1',
    activeFacingMode: 'environment',
  });
  assert.ok(target1);
  assert.equal(target1.preferFacingModeFirst, true);
  assert.equal(target1.deviceId, null);
  assert.equal(target1.targetFacingMode, 'user');
  assert.equal(target1.fallbackDeviceId, 'u_rear_2');

  // Verify initializeCameraSession requests opposite facingMode FIRST and flips straight to front!
  const guard = new CameraSessionLifecycleGuard();
  const createdStreams: MockStream[] = [];
  const callOrder: Array<{ deviceId: string | null; facingMode?: string | null; preferFacingModeFirst?: boolean }> = [];
  const gen1 = guard.beginSession();
  const flipOk = await initializeCameraSession({
    generation: gen1,
    guard,
    explicitDeviceId: target1.deviceId,
    preferredFacingMode: target1.targetFacingMode,
    preferFacingModeFirst: target1.preferFacingModeFirst,
    fallbackDeviceId: target1.fallbackDeviceId,
    previousFacingMode: 'environment',
    acquireStream: async (deviceId, facingMode, opts) => {
      callOrder.push({ deviceId, facingMode, preferFacingModeFirst: opts?.preferFacingModeFirst });
      const s = makeMockStream('u_front', '', 'user');
      createdStreams.push(s);
      return s;
    },
    enumerateVideoDevices: async () => unlabeledMultiRear,
  });
  assert.equal(flipOk.status, 'ready');
  if (flipOk.status !== 'ready') return;
  assert.equal(flipOk.resolvedFacingMode, 'user');
  assert.equal(flipOk.resolvedDeviceId, 'u_front');
  assert.equal(callOrder[0].preferFacingModeFirst, true);
  assert.equal(callOrder[0].facingMode, 'user');
  stopMediaStreamTracks(flipOk.stream);

  // 2. Missing labels & missing deviceIds (enumerateDevices returns empty or blank IDs)
  const targetMissingIds = resolveNextSwitchCameraTarget({
    devices: [{ deviceId: '', label: '', kind: 'videoinput' }],
    activeDeviceId: null,
    activeFacingMode: 'environment',
  });
  assert.deepEqual(targetMissingIds, {
    deviceId: null,
    targetFacingMode: 'user',
  });

  // 3. Unavailable front camera (facingMode:'user' throws OverconstrainedError -> falls back cleanly to fallbackDeviceId!)
  const gen2 = guard.beginSession();
  let frontAttempts = 0;
  const unavailFrontRes = await initializeCameraSession({
    generation: gen2,
    guard,
    explicitDeviceId: null,
    preferredFacingMode: 'user',
    preferFacingModeFirst: true,
    fallbackDeviceId: 'u_rear_2',
    previousFacingMode: 'environment',
    acquireStream: async (deviceId, facingMode) => {
      if (facingMode === 'user') {
        frontAttempts += 1;
        const err = new Error('Front camera unavailable');
        err.name = 'OverconstrainedError';
        throw err;
      }
      const s = makeMockStream(deviceId || 'u_rear_2', 'Camera 2', 'environment');
      createdStreams.push(s);
      return s;
    },
    enumerateVideoDevices: async () => unlabeledMultiRear,
  });
  assert.equal(frontAttempts, 1);
  assert.equal(unavailFrontRes.status, 'ready');
  if (unavailFrontRes.status !== 'ready') return;
  assert.equal(unavailFrontRes.resolvedDeviceId, 'u_rear_2');
  stopMediaStreamTracks(unavailFrontRes.stream);

  // 4. Browser silently ignores ideal facingMode:'user' and returns same 'environment' track ->
  //    initializeCameraSession detects non-flip, stops duplicate stream, and falls back to fallbackDeviceId with 0 leaks!
  const gen3 = guard.beginSession();
  let silentRearStream: MockStream | null = null;
  const silentFallbackRes = await initializeCameraSession({
    generation: gen3,
    guard,
    explicitDeviceId: null,
    preferredFacingMode: 'user',
    preferFacingModeFirst: true,
    fallbackDeviceId: 'u_rear_2',
    previousDeviceId: 'u_rear_1',
    previousFacingMode: 'environment',
    acquireStream: async (deviceId, facingMode) => {
      if (facingMode === 'user') {
        // Simulate browser silently returning u_rear_1 (still environment)
        silentRearStream = makeMockStream('u_rear_1', '', 'environment');
        createdStreams.push(silentRearStream);
        return silentRearStream;
      }
      const s = makeMockStream(deviceId || 'u_rear_2', '', 'environment');
      createdStreams.push(s);
      return s;
    },
    enumerateVideoDevices: async () => unlabeledMultiRear,
  });
  assert.equal(silentFallbackRes.status, 'ready');
  if (silentFallbackRes.status !== 'ready') return;
  assert.equal(silentRearStream!.track.stopped, true, 'Duplicate non-flipped stream must be stopped immediately');
  assert.equal(silentFallbackRes.resolvedDeviceId, 'u_rear_2');
  stopMediaStreamTracks(silentFallbackRes.stream);

  // 4b. Rear-only device where track.getSettings() omits facingMode AND silently returns previousDeviceId ->
  //     sameDeviceAsBefore detects the no-op, stops it cleanly, and falls back to fallbackDeviceId!
  const gen3b = guard.beginSession();
  let sameDevStream: MockStream | null = null;
  const sameDevFallbackRes = await initializeCameraSession({
    generation: gen3b,
    guard,
    explicitDeviceId: null,
    preferredFacingMode: 'user',
    preferFacingModeFirst: true,
    fallbackDeviceId: 'u_rear_2',
    previousDeviceId: 'u_rear_1',
    previousFacingMode: 'environment',
    acquireStream: async (deviceId, facingMode) => {
      if (facingMode === 'user') {
        sameDevStream = makeMockStream('u_rear_1', '', undefined);
        createdStreams.push(sameDevStream);
        return sameDevStream;
      }
      const s = makeMockStream(deviceId || 'u_rear_2', '', undefined);
      createdStreams.push(s);
      return s;
    },
    enumerateVideoDevices: async () => unlabeledMultiRear,
  });
  assert.equal(sameDevFallbackRes.status, 'ready');
  if (sameDevFallbackRes.status !== 'ready') return;
  assert.equal(sameDevStream!.track.stopped, true);
  assert.equal(sameDevFallbackRes.resolvedDeviceId, 'u_rear_2');
  stopMediaStreamTracks(sameDevFallbackRes.stream);

  // 5. Rapid switching during async initialization -> every superseded stream stopped, 0 leaks!
  let resolveSlow!: (s: MockStream) => void;
  const slowPromise = new Promise<MockStream>((r) => {
    resolveSlow = r;
  });
  const genRapid1 = guard.beginSession();
  const rapid1 = initializeCameraSession({
    generation: genRapid1,
    guard,
    explicitDeviceId: null,
    preferredFacingMode: 'user',
    preferFacingModeFirst: true,
    acquireStream: () => slowPromise,
    enumerateVideoDevices: async () => unlabeledMultiRear,
  });
  const genRapid2 = guard.beginSession();
  const rapid2 = await initializeCameraSession({
    generation: genRapid2,
    guard,
    explicitDeviceId: null,
    preferredFacingMode: 'environment',
    preferFacingModeFirst: true,
    acquireStream: async () => {
      const s = makeMockStream('u_rear_1', '', 'environment');
      createdStreams.push(s);
      return s;
    },
    enumerateVideoDevices: async () => unlabeledMultiRear,
  });
  const lateStream = makeMockStream('u_front', '', 'user');
  createdStreams.push(lateStream);
  resolveSlow(lateStream);
  const rapid1Res = await rapid1;
  assert.equal(rapid1Res.status, 'cancelled');
  assert.equal(lateStream.track.stopped, true);
  assert.equal(rapid2.status, 'ready');
  if (rapid2.status === 'ready') stopMediaStreamTracks(rapid2.stream);

  assert.equal(
    createdStreams.filter((s) => !s.track.stopped).length,
    0,
    'Zero leaked camera tracks across all fallback & rapid-switch scenarios'
  );
});
