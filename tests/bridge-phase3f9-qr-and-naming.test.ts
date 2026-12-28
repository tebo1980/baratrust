import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '@/db/bridge-pool';
import {
  buildCampaignEntryUrl,
  buildIndividualRewardQrPayload,
  generateLocalQrDataUrl,
  generateLocalQrPngBuffer,
  parseBridgeScannedInput,
} from '@/lib/bridge/qr';
import {
  classifyCameraStartError,
  decodeQrFromImageData,
  selectPreferredRearCameraId,
} from '@/lib/bridge/qr-scanner-engine';
import { generateOpaqueRewardReference, createSignedGuestSessionToken } from '@/lib/bridge/codes';
import {
  issueServerReward,
  listRecentMerchantRedemptions,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
} from '@/lib/bridge/transactions';
import { loadMerchantDashboardAnalytics } from '@/lib/bridge/analytics-ledger';
import {
  approveCampaignReport,
  createCampaignReportDraft,
  loadStoredCampaignReport,
} from '@/lib/bridge/operator-service';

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

/**
 * Composites a real PNG QR image onto a larger RGBA camera frame with optional
 * background color, offset, scale, and glare/low-contrast compression.
 */
function compositeQrIntoCameraFrame(params: {
  qrPng: PNG;
  frameW: number;
  frameH: number;
  destX: number;
  destY: number;
  destSize: number;
  bgRgb: [number, number, number];
  glareLowContrast?: { darkVal: number; lightVal: number };
}): Uint8ClampedArray {
  const { qrPng, frameW, frameH, destX, destY, destSize, bgRgb, glareLowContrast } = params;
  const frame = new Uint8ClampedArray(frameW * frameH * 4);
  for (let i = 0; i < frameW * frameH; i++) {
    const p = i * 4;
    frame[p] = bgRgb[0];
    frame[p + 1] = bgRgb[1];
    frame[p + 2] = bgRgb[2];
    frame[p + 3] = 255;
  }

  for (let y = 0; y < destSize; y++) {
    const fy = destY + y;
    if (fy < 0 || fy >= frameH) continue;
    const sy = Math.min(qrPng.height - 1, Math.floor((y / destSize) * qrPng.height));
    for (let x = 0; x < destSize; x++) {
      const fx = destX + x;
      if (fx < 0 || fx >= frameW) continue;
      const sx = Math.min(qrPng.width - 1, Math.floor((x / destSize) * qrPng.width));
      const si = (sy * qrPng.width + sx) * 4;
      let r = qrPng.data[si];
      let g = qrPng.data[si + 1];
      let b = qrPng.data[si + 2];
      if (glareLowContrast) {
        const luma = (r + g + b) / 3 / 255;
        const mapped = Math.round(
          glareLowContrast.darkVal + luma * (glareLowContrast.lightVal - glareLowContrast.darkVal)
        );
        r = mapped;
        g = mapped;
        b = mapped;
      }
      const di = (fy * frameW + fx) * 4;
      frame[di] = r;
      frame[di + 1] = g;
      frame[di + 2] = b;
      frame[di + 3] = 255;
    }
  }
  return frame;
}

test('Phase 3F.9 Assignment 1: real generated Bridge QR decodes across 1280x720 dark-lounge ROI, portrait 1080x1920 off-center, and low-contrast OLED glare frames', async () => {
  const publicRef = generateOpaqueRewardReference();
  const expectedPayload = buildIndividualRewardQrPayload(publicRef);

  // Verify high-contrast data URL + PNG buffer generation
  const dataUrl = await generateLocalQrDataUrl(expectedPayload);
  assert.ok(dataUrl.startsWith('data:image/png;base64,'));
  const pngBuf = await generateLocalQrPngBuffer(expectedPayload, { width: 360 });
  const qrPng = PNG.sync.read(pngBuf);
  assert.equal(qrPng.width, 360);
  assert.equal(qrPng.height, 360);

  // Scenario A: 1280x720 landscape smartphone camera frame in dark lounge with QR centered inside reticle
  const frame1280 = compositeQrIntoCameraFrame({
    qrPng,
    frameW: 1280,
    frameH: 720,
    destX: 460,
    destY: 180,
    destSize: 360,
    bgRgb: [16, 18, 22],
  });
  const res1280 = decodeQrFromImageData(frame1280, 1280, 720);
  assert.ok(res1280, 'Must decode real Bridge QR from 1280x720 dark-background frame');
  assert.equal(res1280.payload, expectedPayload);
  assert.equal(res1280.pass, 'jsqr_center_roi');
  assert.deepEqual(parseBridgeScannedInput(res1280.payload), {
    kind: 'merchant_reward',
    publicReference: publicRef,
  });

  // Scenario B: Portrait 1080x1920 camera frame (Samsung Galaxy S25 Ultra portrait) with QR held slightly high/off-center
  const framePortrait = compositeQrIntoCameraFrame({
    qrPng,
    frameW: 1080,
    frameH: 1920,
    destX: 300,
    destY: 220,
    destSize: 440,
    bgRgb: [24, 26, 30],
  });
  const resPortrait = decodeQrFromImageData(framePortrait, 1080, 1920);
  assert.ok(resPortrait, 'Must decode real Bridge QR from portrait 1080x1920 frame even when off-center');
  assert.equal(resPortrait.payload, expectedPayload);

  // Scenario C: Low-contrast washed-out OLED screen glare (dark=#7C7C7C, light=#BCBCBC)
  const frameGlare = compositeQrIntoCameraFrame({
    qrPng,
    frameW: 960,
    frameH: 720,
    destX: 300,
    destY: 180,
    destSize: 360,
    bgRgb: [220, 224, 228],
    glareLowContrast: { darkVal: 124, lightVal: 188 },
  });
  const resGlare = decodeQrFromImageData(frameGlare, 960, 720, { includeContrastPass: true });
  assert.ok(resGlare, 'Must decode real Bridge QR under low-contrast OLED glare');
  assert.equal(resGlare.payload, expectedPayload);

  // Scenario D: Type A campaign-entry QR is decoded accurately and discriminated from Type B reward QR
  const entryUrl = buildCampaignEntryUrl('https://staging.example.com', 'riverview-links', 'midweek-play-and-save');
  const entryPng = PNG.sync.read(await generateLocalQrPngBuffer(entryUrl, { width: 320 }));
  const entryFrame = compositeQrIntoCameraFrame({
    qrPng: entryPng,
    frameW: 640,
    frameH: 480,
    destX: 160,
    destY: 80,
    destSize: 320,
    bgRgb: [255, 255, 255],
  });
  const resEntry = decodeQrFromImageData(entryFrame, 640, 480);
  assert.ok(resEntry);
  assert.equal(parseBridgeScannedInput(resEntry.payload).kind, 'campaign_entry');
});

test('Phase 3F.9 Assignment 1: multi-lens rear camera selector prefers main back camera on Samsung S25 Ultra and classifies camera errors clearly', () => {
  const s25UltraDevices = [
    { deviceId: 'cam_front', kind: 'videoinput', label: 'camera2 1, facing front' },
    { deviceId: 'cam_uw', kind: 'videoinput', label: 'camera2 2, facing back ultra-wide 0.6x' },
    { deviceId: 'cam_tele3', kind: 'videoinput', label: 'camera2 3, facing back telephoto 3x' },
    { deviceId: 'cam_main', kind: 'videoinput', label: 'camera2 0, facing back' },
    { deviceId: 'cam_tele5', kind: 'videoinput', label: 'camera2 4, facing back telephoto 5x' },
  ];
  assert.equal(selectPreferredRearCameraId(s25UltraDevices), 'cam_main');

  // When labels are blank (pre-permission), returns null cleanly without throwing
  assert.equal(
    selectPreferredRearCameraId([{ deviceId: 'a', kind: 'videoinput', label: '' }]),
    null
  );

  // Actionable error classifications
  const denied = new Error('User denied');
  denied.name = 'NotAllowedError';
  assert.equal(classifyCameraStartError(denied).kind, 'permission_denied');

  const busy = new Error('Device in use');
  busy.name = 'NotReadableError';
  assert.equal(classifyCameraStartError(busy).kind, 'camera_in_use');

  const missing = new Error('No camera');
  missing.name = 'NotFoundError';
  assert.equal(classifyCameraStartError(missing).kind, 'unsupported');

  const over = new Error('Cannot satisfy');
  over.name = 'OverconstrainedError';
  assert.equal(classifyCameraStartError(over).kind, 'overconstrained');
});

test('Phase 3F.9 Assignment 2 (DB behavioral): canonical reward wording matches across Cashier Console & Dashboard without rewriting immutable issued snapshots or approved reports', async () => {
  const { db, adapter } = await setupMigratedPglite();
  try {
    const admin = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_p3f9_admin', 'admin@baratrust.test', 'Todd, BaraTrust', true) RETURNING id`
      )
    ).rows[0];
    const cashier = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ('user_p3f9_cashier', 'sam@riverview.test', 'Sam Rivera', false) RETURNING id`
      )
    ).rows[0];
    const merch = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status)
         VALUES ('riverview-links', 'Riverview Links & Sim Lounge', 'active') RETURNING id`
      )
    ).rows[0];
    const loc = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active)
         VALUES ($1, 'Main Bay Floor', 'America/Kentucky/Louisville', true) RETURNING id`,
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
           $1, $2, 'midweek-play-and-save', 'Midweek Play & Save', 'guaranteed-offer', 'active',
           'America/Kentucky/Louisville', '2026-12-01T05:00:00Z', '2027-02-01T04:59:59Z', 150000
         ) RETURNING id`,
        [merch.id, loc.id]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding, reward_expiry_days
       )
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 480, 1439, '$10 Off Your $55+ Simulator Bay & Lounge Visit', 'Sub', 'Claim', 'rolling_24h', 86400, false, 14)`,
      [camp.id, merch.id]
    );
    const rd = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_reward_definitions (
           campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
           is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
           min_spend_cents, distribution_weight, max_inventory, terms_json, is_active
         )
         VALUES (
           $1, $2, 'RVL', '$10 Off $55+ Bay & Kitchen Visit', 'Valid on $55+', '$10 OFF',
           true, 1000, 1000, 0, 5500, 100, 150, '["Min $55"]'::jsonb, true
         ) RETURNING id`,
        [camp.id, merch.id]
      )
    ).rows[0];

    // 1. Issue Pass #1 BEFORE Option A wording standardization (simulating Noelah's Dec 24 pass)
    const sess1 = createSignedGuestSessionToken();
    const issue1 = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: sess1.sessionTokenHash,
      now: new Date('2026-12-24T22:38:03Z'),
    });
    assert.equal(issue1.ok, true);
    if (!issue1.ok) throw new Error('Expected issue1 ok');
    assert.equal(issue1.reward.title, '$10 Off $55+ Bay & Kitchen Visit');

    // Create & approve a historical report snapshot BEFORE rename to prove approved reports stay immutable
    const preReportDraft = await createCampaignReportDraft(adapter, admin.id, {
      merchantId: merch.id,
      campaignId: camp.id,
      isFictionalTestData: false,
      now: new Date('2026-12-25T15:00:00Z'),
    });
    const preReportApproved = await approveCampaignReport(adapter, admin.id, preReportDraft.id, {
      confirmHumanReview: true,
      confirmedReportId: preReportDraft.id,
      approvedAt: new Date('2026-12-25T15:05:00Z'),
    });
    assert.equal(
      preReportApproved.frozenSnapshot.inventory.rewards[0]?.title,
      '$10 Off $55+ Bay & Kitchen Visit'
    );

    // 2. Apply canonical Option A wording to bridge_reward_definitions ONLY (NEVER mutating bridge_issued_rewards!)
    await db.query(
      `UPDATE bridge_reward_definitions SET title = '$10 Off $55+ Simulator Bay & Lounge Visit' WHERE id = $1`,
      [rd.id]
    );

    // Confirm DB immutable snapshot_title on Pass #1 was NOT silently overwritten
    const dbSnapBeforeRedeem = (
      await db.query<{ snapshot_title: string }>(
        `SELECT snapshot_title FROM bridge_issued_rewards WHERE id = $1`,
        [issue1.reward.issuedRewardId]
      )
    ).rows[0];
    assert.equal(dbSnapBeforeRedeem.snapshot_title, '$10 Off $55+ Bay & Kitchen Visit');

    // 3. Cashier Lookup on Pass #1 displays canonical wording AND preserves issuedSnapshotTitle transparently
    const lookup1 = await lookupRewardForMerchant(adapter, {
      merchantId: merch.id,
      locationId: loc.id,
      parsedInput: { kind: 'manual_code', manualCode: issue1.reward.manualCode },
      now: new Date('2026-12-28T22:40:00Z'),
    });
    assert.equal(lookup1.canRedeem, true);
    assert.equal(lookup1.reward?.title, '$10 Off $55+ Simulator Bay & Lounge Visit');
    assert.equal(lookup1.reward?.issuedSnapshotTitle, '$10 Off $55+ Bay & Kitchen Visit');

    // 4. Cashier Redemption ($65 / -$10 / $55) returns canonical wording AND preserves issuedSnapshotTitle
    const redeemed1 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: merch.id,
      locationId: loc.id,
      campaignId: camp.id,
      issuedRewardId: issue1.reward.issuedRewardId,
      subtotalCents: 6500,
      redeemedByUserId: cashier.id,
      idempotencyKey: 'p3f9-noelah-65',
      now: new Date('2026-12-28T22:41:58Z'),
    });
    assert.equal(redeemed1.ok, true);
    if (!redeemed1.ok) throw new Error('Expected redeemed1 ok');
    assert.equal(redeemed1.rewardTitle, '$10 Off $55+ Simulator Bay & Lounge Visit');
    assert.equal(redeemed1.issuedSnapshotTitle, '$10 Off $55+ Bay & Kitchen Visit');
    assert.equal(redeemed1.subtotalCents, 6500);
    assert.equal(redeemed1.discountCents, 1000);
    assert.equal(redeemed1.netPaidCents, 5500);

    // 5. Cashier Recent Redemptions AND Merchant Dashboard BOTH show identical canonical wording!
    const recent = await listRecentMerchantRedemptions(adapter, { merchantId: merch.id, locationId: loc.id });
    assert.equal(recent.length, 1);
    assert.equal(recent[0].rewardTitle, '$10 Off $55+ Simulator Bay & Lounge Visit');
    assert.equal(recent[0].issuedSnapshotTitle, '$10 Off $55+ Bay & Kitchen Visit');

    const dash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: merch.id,
      campaignId: camp.id,
      now: new Date('2026-12-28T23:00:00Z'),
    });
    assert.ok(dash);
    assert.equal(dash.inventory.rewards[0]?.title, '$10 Off $55+ Simulator Bay & Lounge Visit');
    assert.equal(dash.financials.recorded.preDiscountSubtotalCents, 6500);
    assert.equal(dash.financials.recorded.customerBillDiscountsCents, 1000);
    assert.equal(dash.financials.recorded.actualNetPaidCents, 5500);

    // 6. Verify immutable DB snapshot AND previously approved report snapshot were NEVER rewritten
    const dbSnapAfter = (
      await db.query<{ snapshot_title: string }>(
        `SELECT snapshot_title FROM bridge_issued_rewards WHERE id = $1`,
        [issue1.reward.issuedRewardId]
      )
    ).rows[0];
    assert.equal(dbSnapAfter.snapshot_title, '$10 Off $55+ Bay & Kitchen Visit');

    const loadedPreReport = await loadStoredCampaignReport(adapter, preReportApproved.id, merch.id);
    assert.equal(
      loadedPreReport?.frozenSnapshot.inventory.rewards[0]?.title,
      '$10 Off $55+ Bay & Kitchen Visit'
    );

    // 7. New pass issued AFTER Option A has identical canonical & snapshot wording (issuedSnapshotTitle = null)
    const sess2 = createSignedGuestSessionToken();
    const issue2 = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: sess2.sessionTokenHash,
      now: new Date('2026-12-28T23:05:00Z'),
    });
    assert.equal(issue2.ok, true);
    if (!issue2.ok) throw new Error('Expected issue2 ok');
    assert.equal(issue2.reward.title, '$10 Off $55+ Simulator Bay & Lounge Visit');
    const lookup2 = await lookupRewardForMerchant(adapter, {
      merchantId: merch.id,
      locationId: loc.id,
      parsedInput: { kind: 'manual_code', manualCode: issue2.reward.manualCode },
      now: new Date('2026-12-28T23:06:00Z'),
    });
    assert.equal(lookup2.reward?.title, '$10 Off $55+ Simulator Bay & Lounge Visit');
    assert.equal(lookup2.reward?.issuedSnapshotTitle, null);
  } finally {
    await db.close();
  }
});
