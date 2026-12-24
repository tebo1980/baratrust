import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import {
  computeCampaignFinancialSummary,
  computeVolumeDependentBreakEvenProjection,
} from '../src/lib/bridge/financials';
import {
  aggregateDailyToWeeklyPerformance,
  BRIDGE_WEEK_START_CONVENTION,
  getMerchantLocalCalendarParts,
  type DailyLedgerBucket,
} from '../src/lib/bridge/calendar';
import {
  evaluateBridgeProductionConfig,
  isBridgeProductionRuntime,
  isBridgeTestShortcutAllowed,
} from '../src/lib/bridge/production-guard';
import {
  isBridgeLocalTestAuthEnabled,
  resolveServerBridgeStaffSession,
} from '../src/lib/bridge/server-auth';
import { authorizeBridgeOperation } from '../src/lib/bridge/auth';
import {
  loadMerchantDashboardAnalytics,
  buildBusinessPulseHandoffExport,
} from '../src/lib/bridge/analytics-ledger';
import {
  createMerchantWithLocation,
  manageMerchantStaffAccess,
  updateMerchantRecord,
} from '../src/lib/bridge/operator-service';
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

test('Phase 3E (2A) — Variable Reward Costs in Break-Even Projections: Fairway Pines Exact 19 / 33 / 73 Visits & Unprofitable Volume Detection', () => {
  // Exact Fairway Pines regression fixture:
  // Avg net tx $56.00 (5600c), 65% margin (6500 bps), $2.00 variable reward cost/visit (200c),
  // $499 fee + $150 ad expenses = $649 fixed costs (64900c).
  const fpTx = Array.from({ length: 10 }, (_, i) => ({
    id: `fp-3e-${i}`,
    subtotalCents: 5600,
    discountCents: 0,
    netPaidCents: 5600,
    physicalCogsCents: 200,
    status: 'completed' as const,
    partySize: 2,
    customerType: i < 8 ? ('returning' as const) : ('new' as const),
  }));

  const summary = computeCampaignFinancialSummary({
    transactions: fpTx,
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 15000,
    },
  });

  const vb = summary.activeModel.volumeDependentBreakEven;
  assert.ok(vb);
  assert.equal(vb.fixedCampaignCostCents, 64900);
  assert.equal(vb.variableCostPerVisitCents, 200);

  // 100% inc: $56 * 0.65 * 1.0 - $2.00 = $34.40/visit -> ceil($649 / $34.40) = 19 visits
  assert.equal(vb.at100Pct.projectedContributionPerVisitCents, 3440);
  assert.equal(vb.at100Pct.requiredTotalVisits, 19);
  assert.equal(vb.at100Pct.cannotBreakEvenByVolumeAlone, false);

  // 60% inc: $56 * 0.65 * 0.60 - $2.00 = $19.84/visit -> ceil($649 / $19.84) = 33 visits
  assert.equal(vb.at60Pct.projectedContributionPerVisitCents, 1984);
  assert.equal(vb.at60Pct.requiredTotalVisits, 33);
  assert.equal(vb.at60Pct.cannotBreakEvenByVolumeAlone, false);

  // 30% inc: $56 * 0.65 * 0.30 - $2.00 = $8.92/visit -> ceil($649 / $8.92) = 73 visits
  assert.equal(vb.at30Pct.projectedContributionPerVisitCents, 892);
  assert.equal(vb.at30Pct.requiredTotalVisits, 73);
  assert.equal(vb.at30Pct.cannotBreakEvenByVolumeAlone, false);

  // Also test additional variable per-visit expense (e.g. $1.00 packaging/staffing per redemption)
  const withExtraVar = computeVolumeDependentBreakEvenProjection({
    fixedCampaignCostCents: 64900,
    averageNetTransactionCents: 5600,
    contributionMarginBps: 6500,
    incrementalityBps: 6000,
    variableCostPerVisitCents: 300, // $2 reward + $1 variable cost -> $18.84/visit -> ceil(649/18.84) = 35
  });
  assert.equal(withExtraVar.projectedContributionPerVisitCents, 1884);
  assert.equal(withExtraVar.requiredTotalVisits, 35);

  // Zero or negative projected contribution per visit -> volume alone CANNOT break even
  const zeroContrib = computeVolumeDependentBreakEvenProjection({
    fixedCampaignCostCents: 49900,
    averageNetTransactionCents: 2000, // $20 * 50% * 30% = $3.00 gross
    contributionMarginBps: 5000,
    incrementalityBps: 3000,
    variableCostPerVisitCents: 300, // $3.00 variable cost -> $0.00 net/visit
  });
  assert.equal(zeroContrib.projectedContributionPerVisitCents, 0);
  assert.equal(zeroContrib.requiredTotalVisits, null);
  assert.equal(zeroContrib.cannotBreakEvenByVolumeAlone, true);
  assert.match(zeroContrib.unprofitableVolumeReason ?? '', /volume alone cannot produce break-even/i);

  const negContrib = computeVolumeDependentBreakEvenProjection({
    fixedCampaignCostCents: 49900,
    averageNetTransactionCents: 1500,
    contributionMarginBps: 4000,
    incrementalityBps: 3000,
    variableCostPerVisitCents: 500, // $1.80 - $5.00 = -$3.20/visit
  });
  assert.equal(negContrib.projectedContributionPerVisitCents, -320);
  assert.equal(negContrib.requiredTotalVisits, null);
  assert.equal(negContrib.cannotBreakEvenByVolumeAlone, true);
});

test('Phase 3E (2C) — Calendar-Accurate ISO-8601 Weekly Reporting Across Month Boundaries, Leap Years, Year Transitions, DST & Midnight', () => {
  const tz = 'America/Kentucky/Louisville';
  assert.match(BRIDGE_WEEK_START_CONVENTION, /ISO-8601 Monday-start/);

  // 1. Month boundaries (Jan 31 -> Feb 1, Apr 30 -> May 1)
  const jan31 = getMerchantLocalCalendarParts(new Date('2026-01-31T17:00:00Z'), tz); // Sat Jan 31
  const feb01 = getMerchantLocalCalendarParts(new Date('2026-02-01T17:00:00Z'), tz); // Sun Feb 1
  const feb02 = getMerchantLocalCalendarParts(new Date('2026-02-02T17:00:00Z'), tz); // Mon Feb 2
  assert.equal(jan31.dateIso, '2026-01-31');
  assert.equal(feb01.dateIso, '2026-02-01');
  assert.equal(jan31.weekLabel, '2026-W05');
  assert.equal(feb01.weekLabel, '2026-W05'); // Same Monday–Sunday week!
  assert.equal(feb01.weekStartIso, '2026-01-26');
  assert.equal(feb01.weekEndIso, '2026-02-01');
  assert.equal(feb02.weekLabel, '2026-W06'); // New Monday week!

  // 2. February & Leap Year (2024-02-29 & 2028-02-29 vs non-leap 2026-02-28)
  const leap2024 = getMerchantLocalCalendarParts(new Date('2024-02-29T18:00:00Z'), tz);
  assert.equal(leap2024.dateIso, '2024-02-29');
  assert.equal(leap2024.weekLabel, '2024-W09');
  assert.equal(leap2024.weekStartIso, '2024-02-26');
  assert.equal(leap2024.weekEndIso, '2024-03-03');

  const leap2028 = getMerchantLocalCalendarParts(new Date('2028-02-29T18:00:00Z'), tz);
  assert.equal(leap2028.dateIso, '2028-02-29');
  assert.equal(leap2028.weekLabel, '2028-W09');

  const nonLeapFeb28 = getMerchantLocalCalendarParts(new Date('2026-02-28T18:00:00Z'), tz);
  const nonLeapMar01 = getMerchantLocalCalendarParts(new Date('2026-03-01T18:00:00Z'), tz);
  assert.equal(nonLeapFeb28.weekLabel, '2026-W09');
  assert.equal(nonLeapMar01.weekLabel, '2026-W09');
  assert.equal(nonLeapMar01.weekEndIso, '2026-03-01');

  // 3. December / January cross-year transitions
  // 2025-12-31 (Wed) belongs to ISO 2026-W01 (Mon 2025-12-29 .. Sun 2026-01-04)
  const dec31_2025 = getMerchantLocalCalendarParts(new Date('2025-12-31T20:00:00Z'), tz);
  const jan01_2026 = getMerchantLocalCalendarParts(new Date('2026-01-01T20:00:00Z'), tz);
  assert.equal(dec31_2025.weekLabel, '2026-W01');
  assert.equal(jan01_2026.weekLabel, '2026-W01');
  assert.equal(dec31_2025.weekStartIso, '2025-12-29');
  assert.equal(dec31_2025.weekEndIso, '2026-01-04');

  // 2026-12-31 (Thu) belongs to ISO 2026-W53 (Mon 2026-12-28 .. Sun 2027-01-03)
  const dec31_2026 = getMerchantLocalCalendarParts(new Date('2026-12-31T20:00:00Z'), tz);
  const jan03_2027 = getMerchantLocalCalendarParts(new Date('2027-01-03T20:00:00Z'), tz);
  const jan04_2027 = getMerchantLocalCalendarParts(new Date('2027-01-04T20:00:00Z'), tz);
  assert.equal(dec31_2026.weekLabel, '2026-W53');
  assert.equal(jan03_2027.weekLabel, '2026-W53');
  assert.equal(jan04_2027.weekLabel, '2027-W01');

  // 4. Daylight-Saving transitions (2026-03-08 Spring Forward & 2026-11-01 Fall Back)
  const dstSpringBefore = getMerchantLocalCalendarParts(new Date('2026-03-08T06:30:00Z'), tz); // 1:30 AM EST
  const dstSpringAfter = getMerchantLocalCalendarParts(new Date('2026-03-08T07:30:00Z'), tz); // 3:30 AM EDT
  assert.equal(dstSpringBefore.dateIso, '2026-03-08');
  assert.equal(dstSpringAfter.dateIso, '2026-03-08');
  assert.equal(dstSpringBefore.weekLabel, dstSpringAfter.weekLabel);
  assert.equal(dstSpringBefore.hour, 1);
  assert.equal(dstSpringAfter.hour, 3);

  const dstFallBefore = getMerchantLocalCalendarParts(new Date('2026-11-01T04:30:00Z'), tz); // 12:30 AM EDT
  const dstFallAfter = getMerchantLocalCalendarParts(new Date('2026-11-01T06:30:00Z'), tz); // 1:30 AM EST
  assert.equal(dstFallBefore.dateIso, '2026-11-01');
  assert.equal(dstFallAfter.dateIso, '2026-11-01');
  assert.equal(dstFallBefore.weekLabel, dstFallAfter.weekLabel);

  // 5. Midnight boundaries in local merchant timezone (UTC is next day, local is still previous day!)
  const beforeMidnightLocal = getMerchantLocalCalendarParts(
    new Date('2026-05-10T23:59:59-04:00'), // Sun 11:59:59 PM EDT (Mon 03:59:59 UTC!)
    tz
  );
  const afterMidnightLocal = getMerchantLocalCalendarParts(
    new Date('2026-05-11T00:00:01-04:00'), // Mon 12:00:01 AM EDT
    tz
  );
  assert.equal(beforeMidnightLocal.dateIso, '2026-05-10');
  assert.equal(beforeMidnightLocal.hour, 23);
  assert.equal(afterMidnightLocal.dateIso, '2026-05-11');
  assert.equal(afterMidnightLocal.hour, 0);
  assert.notEqual(beforeMidnightLocal.weekLabel, afterMidnightLocal.weekLabel);

  // 6. Multi-year campaign daily -> weekly -> campaign total exact cent reconciliation
  const sampleInstants = [
    { at: new Date('2026-12-30T19:00:00-05:00'), net: 4500, disc: 500, cogs: 0 },
    { at: new Date('2027-01-02T18:30:00-05:00'), net: 6200, disc: 0, cogs: 250 },
    { at: new Date('2027-01-05T17:15:00-05:00'), net: 5100, disc: 0, cogs: 250 },
  ];
  const dailyBuckets: DailyLedgerBucket[] = sampleInstants.map((s) => {
    const p = getMerchantLocalCalendarParts(s.at, tz);
    return {
      dateIso: p.dateIso,
      weekLabel: p.weekLabel,
      weekStartIso: p.weekStartIso,
      weekEndIso: p.weekEndIso,
      issuedCount: 2,
      redemptionCount: 1,
      preDiscountSubtotalCents: s.net + s.disc,
      discountCents: s.disc,
      netPaidCents: s.net,
      physicalCostCents: s.cogs,
    };
  });
  const weekly = aggregateDailyToWeeklyPerformance(dailyBuckets);
  assert.equal(weekly.length, 2);
  assert.equal(weekly[0].weekLabel, '2026-W53'); // Dec 30 + Jan 2 rolled into same ISO week!
  assert.equal(weekly[0].redemptionCount, 2);
  assert.equal(weekly[0].netPaidCents, 10700);
  assert.equal(weekly[1].weekLabel, '2027-W01'); // Jan 5
  assert.equal(weekly[1].netPaidCents, 5100);

  const dailySumNet = dailyBuckets.reduce((a, b) => a + b.netPaidCents, 0);
  const weeklySumNet = weekly.reduce((a, b) => a + b.netPaidCents, 0);
  assert.equal(weeklySumNet, dailySumNet);
  assert.equal(weeklySumNet, 15800);
});

test('Phase 3E (3 & 6) — Fail-Closed Production Guard, Suspended Staff & Merchant Offboarding Immediate Revocation, and Unverified Capacity Fix', async () => {
  // 1. Fail-closed production environment guard
  const unsafeProdEnv = {
    VERCEL_ENV: 'production',
    BRIDGE_LOCAL_TEST_AUTH_ENABLED: 'true',
    BRIDGE_SYNTHETIC_PREVIEWS_ENABLED: 'true',
    TEST_ENV: 'true',
  };
  assert.equal(isBridgeProductionRuntime(unsafeProdEnv), true);
  assert.equal(isBridgeTestShortcutAllowed(unsafeProdEnv), false);
  assert.equal(isBridgeLocalTestAuthEnabled(unsafeProdEnv), false);

  const auditUnsafe = evaluateBridgeProductionConfig(unsafeProdEnv);
  assert.equal(auditUnsafe.readyForProductionTraffic, false);
  assert.ok(auditUnsafe.unsafeFlagsDetectedInProduction.includes('BRIDGE_LOCAL_TEST_AUTH_ENABLED'));
  assert.ok(auditUnsafe.unsafeFlagsDetectedInProduction.includes('BRIDGE_SYNTHETIC_PREVIEWS_ENABLED'));
  assert.ok(auditUnsafe.unsafeFlagsDetectedInProduction.includes('TEST_ENV'));
  assert.ok(auditUnsafe.missingRequiredEnvVars.some((m) => m.includes('BRIDGE_SESSION_SECRET')));

  const cleanProdEnv = {
    VERCEL_ENV: 'production',
    BRIDGE_PRODUCTION_DB_ENABLED: 'true',
    DATABASE_URL: 'postgres://user:secret@host/db',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_example',
    CLERK_SECRET_KEY: 'sk_live_example_very_secret_key',
    BRIDGE_SESSION_SECRET: 'a_dedicated_32_byte_or_longer_random_session_secret_value',
    BRIDGE_PDF_CHROMIUM_PATH: '/usr/bin/chromium',
  };
  const auditClean = evaluateBridgeProductionConfig(cleanProdEnv);
  assert.equal(auditClean.readyForProductionTraffic, true);
  assert.equal(auditClean.missingRequiredEnvVars.length, 0);
  assert.equal(auditClean.unsafeFlagsDetectedInProduction.length, 0);
  // Guard NEVER exposes secret values in output
  assert.equal(JSON.stringify(auditClean).includes('a_dedicated_32_byte'), false);
  assert.equal(JSON.stringify(auditClean).includes('sk_live_example'), false);

  // 2. Real PGlite test: Section 2B Unverified Capacity Fix + Weekly Reconciliation + Immediate Staff/Offboarding Revocation
  const db = new PGlite();
  try {
    const up0004 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0004_bridge_production_foundation.sql'), 'utf8');
    const up0005 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0005_bridge_phase3c_issuance_redemption.sql'), 'utf8');
    const up0006 = fs.readFileSync(path.resolve(process.cwd(), 'drizzle', '0006_bridge_phase3d_operations_bi.sql'), 'utf8');
    await db.exec(up0004);
    await db.exec(up0005);
    await db.exec(up0006);

    const adapter = createPgliteAdapter(db);
    await seedPhase3dAcceptanceScenarios(adapter);

    // Check Lantern Lane: weekly totals === daily totals === campaign totals, AND zero unverified-capacity assertions!
    const llDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.lanternLane,
      campaignId: LOCAL_SYNTHETIC_IDS.campaigns.lanternWednesday,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(llDash);
    assert.equal(llDash.weeklyPerformance.length, 4);
    const weeklyNetSum = llDash.weeklyPerformance.reduce((s, w) => s + w.netPaidCents, 0);
    const dailyNetSum = llDash.dailyPerformance.reduce((s, d) => s + d.netPaidCents, 0);
    assert.equal(weeklyNetSum, dailyNetSum);
    assert.equal(weeklyNetSum, llDash.financials.recorded.actualNetPaidCents);

    // Section 2B: NEVER claim lower redemptions = higher available capacity
    const biJson = JSON.stringify(llDash.intelligence);
    assert.equal(biJson.includes('where open capacity is highest'), false);
    assert.match(biJson, /does not prove available seating, staffing, or profitable spare capacity/i);

    // Business Pulse export carries volume-dependent break-even visit counts
    const fpDash = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
      campaignId: LOCAL_SYNTHETIC_IDS.campaigns.fairwayTuesday,
      now: new Date('2026-06-01T12:00:00Z'),
    });
    assert.ok(fpDash);
    const fpPulse = buildBusinessPulseHandoffExport(fpDash);
    assert.equal(fpPulse.modeledBaselineScenarioB.volumeDependentRequiredVisitsAt100Pct, 19);
    assert.equal(fpPulse.modeledBaselineScenarioB.volumeDependentRequiredVisitsAt60Pct, 33);
    assert.equal(fpPulse.modeledBaselineScenarioB.volumeDependentRequiredVisitsAt30Pct, 73);

    // Section 6: Suspended staff & offboarded merchant immediately lose access on existing session!
    const prevAuthFlag = process.env.BRIDGE_LOCAL_TEST_AUTH_ENABLED;
    process.env.BRIDGE_LOCAL_TEST_AUTH_ENABLED = 'true';
    try {
      // Confirm Fairway Pines owner initially has active access
      const req = new Request('http://127.0.0.1/api/bridge/merchant/dashboard', {
        headers: { 'x-bridge-local-staff-actor': 'owner_fairway' },
      });
      const sessBefore = await resolveServerBridgeStaffSession(adapter, req);
      assert.ok(sessBefore);
      assert.equal(
        authorizeBridgeOperation({
          principal: sessBefore.principal,
          permission: 'report:view_financials',
          targetMerchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
        }).allowed,
        true
      );

      // Offboard/archive Fairway Pines -> existing staff session MUST immediately be denied!
      await updateMerchantRecord(adapter, LOCAL_SYNTHETIC_IDS.users.baratrustAdmin, {
        merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
        status: 'archived',
      });
      const sessAfterOffboard = await resolveServerBridgeStaffSession(adapter, req);
      assert.ok(sessAfterOffboard);
      assert.equal(sessAfterOffboard.activeMerchantId, null);
      assert.equal(
        authorizeBridgeOperation({
          principal: sessAfterOffboard.principal,
          permission: 'report:view_financials',
          targetMerchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
        }).allowed,
        false
      );

      // Also verify individual staff suspension revokes access immediately while merchant stays active
      const freshM = await createMerchantWithLocation(adapter, LOCAL_SYNTHETIC_IDS.users.baratrustAdmin, {
        slug: 'offboard-test-venue',
        businessName: 'Offboard Test Venue',
        industryLabel: 'Entertainment',
        tagline: 'Test',
        primaryColor: '#143B2E',
        accentColor: '#C59A2B',
        surfaceColor: '#F5F2EB',
        internalNotes: '',
        initialLocation: {
          name: 'Main',
          addressLine: '1 Main',
          city: 'New Albany',
          state: 'IN',
          postalCode: '47150',
          businessTimezone: 'America/Kentucky/Louisville',
        },
      });
      const granted = await manageMerchantStaffAccess(adapter, LOCAL_SYNTHETIC_IDS.users.baratrustAdmin, {
        merchantId: freshM.merchantId,
        action: 'upsert_member',
        email: 'cashier@offboard.example',
        displayName: 'Test Cashier',
        role: 'merchant_employee',
        locationId: freshM.locationId,
      });
      await manageMerchantStaffAccess(adapter, LOCAL_SYNTHETIC_IDS.users.baratrustAdmin, {
        merchantId: freshM.merchantId,
        action: 'revoke_member',
        membershipId: granted.membershipId,
      });
      const checkRevoked = await db.query<{ is_active: boolean; revoked_at: string | null }>(
        `SELECT is_active, revoked_at FROM bridge_staff_memberships WHERE id = $1`,
        [granted.membershipId]
      );
      assert.equal(checkRevoked.rows[0].is_active, false);
      assert.ok(checkRevoked.rows[0].revoked_at !== null);
    } finally {
      if (prevAuthFlag === undefined) delete process.env.BRIDGE_LOCAL_TEST_AUTH_ENABLED;
      else process.env.BRIDGE_LOCAL_TEST_AUTH_ENABLED = prevAuthFlag;
    }
  } finally {
    await db.close();
  }
});
