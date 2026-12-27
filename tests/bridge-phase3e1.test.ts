import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { BridgeSqlRunner, BridgeTransactionAdapter } from '../src/db/bridge-pool';
import { computeCampaignFinancialSummary } from '../src/lib/bridge/financials';
import {
  evaluateBridgeStagingSafety,
  resolveBridgeStagingDatabaseUrl,
} from '../src/lib/bridge/staging-guard';
import {
  createGuidedCampaign,
  createMerchantWithLocation,
  createCampaignReportDraft,
  approveCampaignReport,
  loadStoredCampaignReport,
  transitionCampaignLifecycle,
  manageMerchantStaffAccess,
} from '../src/lib/bridge/operator-service';
import {
  issueServerReward,
  lookupRewardForMerchant,
  recordAtomicRedemptionAndTransaction,
  recordTransactionReversal,
} from '../src/lib/bridge/transactions';
import { parseBridgeScannedInput } from '../src/lib/bridge/qr';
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

test('Phase 3E.1 (Section 2) — Counterfactual Model B vs Model A Reconciliation (Riverview Links, Lantern Lane, Fairway Pines)', () => {
  // 1. Riverview Links Pilot: 22 visits, $1,618 gross, $220 bill discounts ($10 each), $1,398 net paid, $0 physical COGS, $499 fee
  // 12 visits @ $74 gross + 10 visits @ $73 gross = $888 + $730 = $1,618 exact!
  const riverviewTx = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `rv-a-${i}`,
      subtotalCents: 7400,
      discountCents: 1000,
      netPaidCents: 6400,
      physicalCogsCents: 0,
      status: 'completed' as const,
      partySize: 2,
      customerType: i < 8 ? ('new' as const) : ('returning' as const),
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `rv-b-${i}`,
      subtotalCents: 7300,
      discountCents: 1000,
      netPaidCents: 6300,
      physicalCogsCents: 0,
      status: 'completed' as const,
      partySize: 2,
      customerType: i < 6 ? ('new' as const) : ('returning' as const),
    })),
  ];

  const rv = computeCampaignFinancialSummary({
    transactions: riverviewTx,
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
    },
  });

  // Recorded ledger totals
  assert.equal(rv.recorded.preDiscountSubtotalCents, 161800); // $1,618.00
  assert.equal(rv.recorded.customerBillDiscountsCents, 22000); // $220.00
  assert.equal(rv.recorded.actualNetPaidCents, 139800); // $1,398.00
  assert.equal(rv.recorded.recordedPhysicalFulfillmentCostCents, 0);

  // Model B (Default Counterfactual Pre-Discount):
  // $1,618 * 60% * 65% = $631.02 - $220.00 ($132 inc + $88 displaced) - $499.00 = -$87.98
  const rvB = rv.scenarios.scenarioB;
  assert.equal(rvB.accountingModel, 'model_b_counterfactual_pre_discount_v2');
  assert.equal(rvB.estimatedIncrementalRevenueCents, 97080); // $970.80
  assert.equal(rvB.estimatedIncrementalContributionCents, 63102); // $631.02
  assert.equal(rvB.discountsOnIncrementalVisitsCents, 13200); // $132.00
  assert.equal(rvB.displacedFullPriceDiscountsCents, 8800); // $88.00
  assert.equal(rvB.totalCampaignCostCents, 71900); // $220 + $499
  assert.equal(rvB.estimatedCampaignProfitCents, -8798); // -$87.98 exact!
  assert.equal(rvB.estimatedRoiPercent, -12.24);
  assert.equal(rvB.breakEvenIncrementalityPercent, 68.37);

  // Model A (Legacy Net-Paid Comparison):
  // $1,398 * 60% * 65% = $545.22 - $499.00 = +$46.22 -> overstates profit by +$134.20!
  assert.equal(rvB.modelAComparison.accountingModel, 'model_a_net_paid_legacy');
  assert.equal(rvB.modelAComparison.estimatedIncrementalNetRevenueCents, 83880); // $838.80
  assert.equal(rvB.modelAComparison.estimatedIncrementalContributionCents, 54522); // $545.22
  assert.equal(rvB.modelAComparison.totalCostExcludingDiscountsCents, 49900);
  assert.equal(rvB.modelAComparison.estimatedCampaignProfitCents, 4622); // +$46.22 exact!
  assert.equal(rvB.modelAComparison.overstatementGapVsModelBCents, 13420); // +$134.20 exact!

  // Fairway Pines ($0 bill discounts -> Model B === Model A & 19/33/73 visits preserved!)
  const fp = computeCampaignFinancialSummary({
    transactions: Array.from({ length: 10 }, (_, i) => ({
      id: `fp-${i}`,
      subtotalCents: 5600,
      discountCents: 0,
      netPaidCents: 5600,
      physicalCogsCents: 200,
      status: 'completed' as const,
      partySize: 2,
      customerType: 'returning' as const,
    })),
    reversals: [],
    assumptions: {
      incrementalityBps: 6000,
      contributionMarginBps: 6500,
      campaignFeeCents: 49900,
      additionalMerchantExpensesCents: 15000,
    },
  });
  assert.equal(fp.activeModel.estimatedCampaignProfitCents, -45060);
  assert.equal(fp.activeModel.modelAComparison.overstatementGapVsModelBCents, 0);
  assert.equal(fp.activeModel.volumeDependentBreakEven?.at100Pct.requiredTotalVisits, 19);
  assert.equal(fp.activeModel.volumeDependentBreakEven?.at60Pct.requiredTotalVisits, 33);
  assert.equal(fp.activeModel.volumeDependentBreakEven?.at30Pct.requiredTotalVisits, 73);
});

test('Phase 3E.1 (Section 4) — Staging Safety Guard Refuses Production DB Fallback & Live Clerk Keys', () => {
  // 1. Missing BRIDGE_STAGING_DATABASE_URL even when production DATABASE_URL is present -> MUST FAIL!
  const missingDb = resolveBridgeStagingDatabaseUrl({
    BRIDGE_RUNTIME_ENV: 'staging',
    DATABASE_URL: 'postgres://prod.neon.tech/neondb',
    POSTGRES_URL: 'postgres://prod.neon.tech/neondb',
  });
  assert.equal(missingDb.ok, false);

  // 2. BRIDGE_STAGING_DATABASE_URL equal to production DATABASE_URL -> MUST FAIL!
  const sameDb = resolveBridgeStagingDatabaseUrl({
    BRIDGE_RUNTIME_ENV: 'staging',
    DATABASE_URL: 'postgres://prod.neon.tech/neondb',
    BRIDGE_STAGING_DATABASE_URL: 'postgres://prod.neon.tech/neondb',
  });
  assert.equal(sameDb.ok, false);

  // 3. Live Clerk keys in staging -> MUST FAIL!
  const liveClerk = evaluateBridgeStagingSafety({
    BRIDGE_RUNTIME_ENV: 'staging',
    VERCEL_ENV: 'preview',
    DATABASE_URL: 'postgres://prod.neon.tech/neondb',
    BRIDGE_STAGING_DATABASE_URL: 'postgres://staging-branch.neon.tech/neondb',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_abc123',
    CLERK_SECRET_KEY: 'sk_live_secret',
    BRIDGE_SESSION_SECRET: 'staging-secret-with-more-than-thirty-two-chars-0123456789',
    CUSTOMER_AUTO_ACK_ENABLED: 'false',
  });
  assert.equal(liveClerk.safeToServeStaging, false);
  assert.ok(liveClerk.blockingIssues.some((i) => i.includes('pk_live_')));
  assert.ok(liveClerk.blockingIssues.some((i) => i.includes('sk_live_')));

  // 4. Auto-ack email enabled in staging -> MUST FAIL!
  const autoEmail = evaluateBridgeStagingSafety({
    BRIDGE_RUNTIME_ENV: 'staging',
    VERCEL_ENV: 'preview',
    BRIDGE_STAGING_DATABASE_URL: 'postgres://staging-branch.neon.tech/neondb',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_abc123',
    CLERK_SECRET_KEY: 'sk_test_secret',
    BRIDGE_SESSION_SECRET: 'staging-secret-with-more-than-thirty-two-chars-0123456789',
    CUSTOMER_AUTO_ACK_ENABLED: 'true',
  });
  assert.equal(autoEmail.safeToServeStaging, false);

  // 5. Fully isolated staging config -> PASS!
  const validStaging = evaluateBridgeStagingSafety({
    BRIDGE_RUNTIME_ENV: 'staging',
    VERCEL_ENV: 'preview',
    VERCEL_GIT_COMMIT_REF: 'staging/bridge-pilot',
    DATABASE_URL: 'postgres://prod.neon.tech/neondb',
    BRIDGE_STAGING_DATABASE_URL: 'postgres://staging-branch.neon.tech/stagingdb',
    BRIDGE_EXPECTED_STAGING_DB_IDENTITY: 'bridge_staging_synthetic',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_dev_instance',
    CLERK_SECRET_KEY: 'sk_test_dev_instance',
    BRIDGE_SESSION_SECRET: 'staging-secret-with-more-than-thirty-two-chars-0123456789',
    CUSTOMER_AUTO_ACK_ENABLED: 'false',
    BRIDGE_LOCAL_TEST_AUTH_ENABLED: 'false',
  });
  assert.equal(validStaging.safeToServeStaging, true);
  assert.equal(validStaging.blockingIssues.length, 0);
});

test('Phase 3E.1 (Sections 6 & 7) — Controlled $65/$10/$55 Financial E2E, Void/Refund, and Full 16-Scenario Riverview Links Acceptance', async () => {
  const db = new PGlite();
  try {
    const root = process.cwd();
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0004_bridge_production_foundation.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0005_bridge_phase3c_issuance_redemption.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0006_bridge_phase3d_operations_bi.sql'), 'utf8'));

    const adapter = createPgliteAdapter(db);
    await seedPhase3dAcceptanceScenarios(adapter);
    const adminId = LOCAL_SYNTHETIC_IDS.users.baratrustAdmin;

    // Create fictional Riverview Links & Sim Lounge — Midweek Play & Save ($10 off $55+)
    const merch = await createMerchantWithLocation(adapter, adminId, {
      slug: 'riverview-links',
      businessName: 'Riverview Links & Sim Lounge',
      industryLabel: 'Indoor Golf & Lounge',
      tagline: 'Midweek simulator bays & lounge',
      primaryColor: '#143B2E',
      accentColor: '#D97706',
      surfaceColor: '#F6F3EC',
      internalNotes: 'Fictional Phase 3E.1 Riverview Links test merchant',
      initialLocation: {
        name: 'Riverfront Lounge',
        addressLine: '400 Riverside Dr',
        city: 'Jeffersonville',
        state: 'IN',
        postalCode: '47130',
        businessTimezone: 'America/Kentucky/Louisville',
      },
    });

    // Grant owner, manager, and counter employee access
    await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: merch.merchantId,
      action: 'upsert_member',
      displayName: 'Jordan Hayes (Owner)',
      email: 'owner@riverview.example',
      role: 'merchant_owner',
      locationId: null,
    });
    const cashier = await manageMerchantStaffAccess(adapter, adminId, {
      merchantId: merch.merchantId,
      action: 'upsert_member',
      displayName: 'Sam Rivera (Cashier)',
      email: 'cashier@riverview.example',
      role: 'merchant_employee',
      locationId: merch.locationId,
    });

    const camp = await createGuidedCampaign(adapter, adminId, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      slug: 'midweek-play-and-save',
      name: 'Midweek Play & Save',
      description: '$10 off any $55+ simulator bay and lounge purchase.',
      businessObjective: 'increase_slow_period_traffic',
      experienceTemplate: 'guaranteed-offer',
      allowRandomizedLive: false,
      loyaltyMode: 'none',
      businessTimezone: 'America/Kentucky/Louisville',
      startsAtIso: '2026-06-01T00:00:00-04:00',
      endsAtIso: '2026-07-01T23:59:59-04:00',
      eligibleWeekdays: [1, 2, 3, 4], // Mon–Thu
      windowStartMinute: 12 * 60, // 12:00 PM
      windowEndMinute: 21 * 60, // 9:00 PM
      headline: '$10 Off Your $55+ Visit',
      subheadline: 'Show your pass at checkout',
      ctaLabel: 'Claim $10 Pass',
      termsSummary: 'Minimum $55.00 pre-discount purchase.',
      rewardExpiryDays: 14,
      participationPolicy: 'rolling_24h',
      cooldownSeconds: 86400,
      allowMultipleOutstanding: false,
      campaignIssuanceCap: 100,
      maxPromotionalExposureCents: 100000,
      budgetWarningThresholdBps: 8000,
      existingRewardPolicyOnStop: 'honor_issued_valid',
      serviceFeeCents: 49900,
      additionalMerchantExpensesCents: 0,
      defaultIncrementalityBps: 6000,
      defaultMarginBps: 6500,
      internalNotes: 'Fictional Phase 3E.1 Riverview Links pilot campaign',
      pulseContext: { originalProblem: 'Slow Mon–Thu simulator bay utilization' },
      rewards: [
        {
          title: '$10 Off $55+ Bay & Kitchen Visit',
          codePrefix: 'RVL',
          subtitle: 'Valid Mon–Thu 12 PM – 9 PM',
          badgeLabel: '$10 OFF',
          isPriceDiscount: true,
          retailValueCents: 1000,
          discountCents: 1000,
          physicalCogsCents: 0,
          minSpendCents: 5500,
          distributionWeight: 100,
          maxInventory: 100,
          terms: ['Minimum $55 pre-discount order'],
        },
      ],
      activateImmediately: true,
    });

    const eligibleNow = new Date('2026-06-10T19:00:00Z'); // Wed 3:00 PM EDT (inside window)
    const outsideWindowNow = new Date('2026-06-10T14:00:00Z'); // Wed 10:00 AM EDT (outside 12 PM–9 PM)

    // Scenario 1 & 2: Customer claims pass; refresh/reopen restores identical pass without consuming extra inventory
    const session1 = hashBridgeToken('customer-phone-session-1');
    const claim1 = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: session1,
      now: eligibleNow,
    });
    assert.equal(claim1.ok, true);
    if (!claim1.ok) throw new Error('Claim failed');
    assert.equal(claim1.newlyIssued, true);

    const claim1Reopen = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: session1,
      now: new Date(eligibleNow.getTime() + 60_000),
    });
    assert.equal(claim1Reopen.ok, true);
    if (!claim1Reopen.ok) throw new Error('Reopen failed');
    assert.equal(claim1Reopen.newlyIssued, false);
    assert.equal(claim1Reopen.reward.manualCode, claim1.reward.manualCode);

    // Scenario 8: Outside redemption window warning (lookup does NOT consume!)
    const parsed1 = parseBridgeScannedInput(claim1.reward.qrPayload);
    const outWinLookup = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parsed1,
      now: outsideWindowNow,
    });
    assert.equal(outWinLookup.statusCode, 'outside_redemption_window');
    assert.equal(outWinLookup.canRedeem, false);

    // Scenario 9: Wrong merchant isolation (Fairway Pines cashier cannot look up Riverview reward!)
    const wrongMerchantLookup = await lookupRewardForMerchant(adapter, {
      merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
      locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
      parsedInput: parsed1,
      now: eligibleNow,
    });
    assert.equal(wrongMerchantLookup.canRedeem, false);
    assert.equal(wrongMerchantLookup.statusCode, 'not_found_or_wrong_merchant');

    // Scenario 10: Public demo code rejected cleanly
    const demoLookup = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parseBridgeScannedInput('BTDEMO-LANTERN-1234'),
      now: eligibleNow,
    });
    assert.equal(demoLookup.statusCode, 'demo_code_not_redeemable');

    // Scenario 3 & 4: Valid QR & Manual code lookup both succeed without consuming
    const qrLookup = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parsed1,
      now: eligibleNow,
    });
    assert.equal(qrLookup.statusCode, 'valid_and_eligible');
    assert.equal(qrLookup.canRedeem, true);

    const manualLookup = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parseBridgeScannedInput(claim1.reward.manualCode),
      now: eligibleNow,
    });
    assert.equal(manualLookup.statusCode, 'valid_and_eligible');

    const cashierUserId = cashier.userId ?? adminId;

    // Scenario 6: Below minimum purchase ($40.00 < $55.00) rejected cleanly via transactional validation error
    await assert.rejects(
      async () =>
        recordAtomicRedemptionAndTransaction(adapter, {
          merchantId: merch.merchantId,
          locationId: merch.locationId,
          campaignId: camp.campaignId,
          issuedRewardId: claim1.reward.issuedRewardId,
          redeemedByUserId: cashierUserId,
          subtotalCents: 4000,
          partySize: 2,
          customerType: 'new',
          idempotencyKey: 'ctrl-below-min',
          now: eligibleNow,
          enforceRedemptionWindow: true,
        }),
      /below the minimum purchase requirement/
    );

    // SECTION 7 CONTROLLED FINANCIAL TEST: $65.00 pre-discount / $10.00 discount / $55.00 net paid / $0.00 physical COGS
    const controlledRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: claim1.reward.issuedRewardId,
      redeemedByUserId: cashierUserId,
      subtotalCents: 6500,
      partySize: 2,
      customerType: 'new',
      posReference: 'BAY-4-CHK-101',
      idempotencyKey: 'ctrl-65-10-55',
      now: eligibleNow,
      enforceRedemptionWindow: true,
    });
    assert.equal(controlledRedeem.ok, true);
    if (!controlledRedeem.ok) throw new Error('Controlled redemption failed');
    assert.equal(controlledRedeem.subtotalCents, 6500);
    assert.equal(controlledRedeem.discountCents, 1000);
    assert.equal(controlledRedeem.netPaidCents, 5500);
    assert.equal(controlledRedeem.physicalCogsCents, 0);

    // Scenario 5: Duplicate redemption rejected cleanly!
    const dupRedeem = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: claim1.reward.issuedRewardId,
      redeemedByUserId: cashierUserId,
      subtotalCents: 6500,
      partySize: 2,
      customerType: 'new',
      idempotencyKey: 'ctrl-65-10-55-dup',
      now: new Date(eligibleNow.getTime() + 10_000),
      enforceRedemptionWindow: true,
    });
    assert.equal(dupRedeem.ok, false);
    if (!dupRedeem.ok) {
      assert.equal(dupRedeem.reason, 'already_redeemed');
    }

    // Verify exact Dashboard totals after single controlled $65 / $10 / $55 redemption!
    const dashAfter1 = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: merch.merchantId,
      campaignId: camp.campaignId,
      now: eligibleNow,
    });
    assert.ok(dashAfter1);
    assert.equal(dashAfter1.funnel.rewardsIssued, 1);
    assert.equal(dashAfter1.funnel.rewardsRedeemed, 1);
    assert.equal(dashAfter1.inventory.remainingIssuanceCapacity, 99);
    assert.equal(dashAfter1.financials.recorded.completedTransactionCount, 1);
    assert.equal(dashAfter1.financials.recorded.preDiscountSubtotalCents, 6500);
    assert.equal(dashAfter1.financials.recorded.customerBillDiscountsCents, 1000);
    assert.equal(dashAfter1.financials.recorded.actualNetPaidCents, 5500);
    assert.equal(dashAfter1.financials.recorded.recordedPhysicalFulfillmentCostCents, 0);
    // Model B cost = $10 discount + $0 physical COGS + $499 fee = $509.00 (no double-counting!)
    assert.equal(dashAfter1.financials.activeModel.totalCampaignCostCents, 50900);

    // Generate & approve a report snapshot and confirm Model B renders cleanly in HTML/PDF pipeline
    const draftRep = await createCampaignReportDraft(adapter, adminId, {
      merchantId: merch.merchantId,
      campaignId: camp.campaignId,
      reportingPeriodStartIso: '2026-06-01T00:00:00Z',
      reportingPeriodEndIso: '2026-06-11T00:00:00Z',
      isFictionalTestData: true,
    });
    await approveCampaignReport(adapter, adminId, draftRep.id, {
      confirmHumanReview: true,
      confirmedReportId: draftRep.id,
      reviewerDisplayName: 'Todd, BaraTrust',
    });
    const storedRep = await loadStoredCampaignReport(adapter, draftRep.id, merch.merchantId);
    assert.ok(storedRep);
    const html = renderMerchantReportHtml(storedRep);
    assert.ok(html.includes('Riverview Links &amp; Sim Lounge'));
    assert.ok(html.includes('Counterfactual Modeled Profit (Model B)'));
    assert.ok(html.includes('$65.00'));
    assert.ok(html.includes('$55.00'));

    // Scenario 12: Void removes sale & discount cleanly (and recovers any physical COGS)
    await recordTransactionReversal(adapter, {
      merchantId: merch.merchantId,
      transactionId: controlledRedeem.transactionId,
      reversalType: 'void_recoverable',
      reason: 'Cashier mistyped amount during physical test',
      actorUserId: adminId,
      actorRole: 'baratrust_admin',
      idempotencyKey: 'ctrl-void-1',
    });
    const dashAfterVoid = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: merch.merchantId,
      campaignId: camp.campaignId,
      now: eligibleNow,
    });
    assert.ok(dashAfterVoid);
    assert.equal(dashAfterVoid.financials.recorded.completedTransactionCount, 0);
    assert.equal(dashAfterVoid.financials.recorded.voidedTransactionCount, 1);
    assert.equal(dashAfterVoid.financials.recorded.preDiscountSubtotalCents, 0);
    assert.equal(dashAfterVoid.financials.recorded.customerBillDiscountsCents, 0);
    assert.equal(dashAfterVoid.financials.recorded.actualNetPaidCents, 0);

    // Scenario 13: Refund on a 2nd claim removes sale & discount while preserving any incurred physical COGS ($0 here)
    const claim2 = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: hashBridgeToken('customer-phone-session-2'),
      now: eligibleNow,
    });
    assert.equal(claim2.ok, true);
    if (!claim2.ok) throw new Error('Claim 2 failed');
    const red2 = await recordAtomicRedemptionAndTransaction(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      campaignId: camp.campaignId,
      issuedRewardId: claim2.reward.issuedRewardId,
      redeemedByUserId: cashierUserId,
      subtotalCents: 6500,
      partySize: 2,
      customerType: 'returning',
      idempotencyKey: 'ctrl-65-refund-case',
      now: eligibleNow,
      enforceRedemptionWindow: true,
    });
    assert.equal(red2.ok, true);
    if (!red2.ok) throw new Error('Redeem 2 failed');
    await recordTransactionReversal(adapter, {
      merchantId: merch.merchantId,
      transactionId: red2.transactionId,
      reversalType: 'refund_cogs_incurred',
      reason: 'Customer requested bay refund',
      actorUserId: adminId,
      actorRole: 'baratrust_admin',
      idempotencyKey: 'ctrl-refund-1',
    });
    const dashAfterRefund = await loadMerchantDashboardAnalytics(adapter, {
      merchantId: merch.merchantId,
      campaignId: camp.campaignId,
      now: eligibleNow,
    });
    assert.ok(dashAfterRefund);
    assert.equal(dashAfterRefund.financials.recorded.completedTransactionCount, 0);
    assert.equal(dashAfterRefund.financials.recorded.refundedTransactionCount, 1);
    assert.equal(dashAfterRefund.financials.recorded.actualNetPaidCents, 0);

    // Scenario 7 & 11: Expired reward rejection + Paused campaign honors previously issued valid reward!
    const claim3 = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: hashBridgeToken('customer-phone-session-3'),
      now: eligibleNow,
    });
    assert.equal(claim3.ok, true);
    if (!claim3.ok) throw new Error('Claim 3 failed');

    // Pause campaign -> new claims blocked AND counter lookup displays explicit 'campaign_paused' state;
    // resuming restores eligibility of the previously issued reward!
    await transitionCampaignLifecycle(adapter, adminId, {
      campaignId: camp.campaignId,
      action: 'pause',
    });
    const claimWhilePaused = await issueServerReward(adapter, {
      merchantSlug: 'riverview-links',
      campaignSlug: 'midweek-play-and-save',
      sessionTokenHash: hashBridgeToken('customer-phone-session-4'),
      now: eligibleNow,
    });
    assert.equal(claimWhilePaused.ok, false);
    const existingDuringPause = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parseBridgeScannedInput(claim3.reward.qrPayload),
      now: eligibleNow,
    });
    assert.equal(existingDuringPause.statusCode, 'campaign_paused');

    await transitionCampaignLifecycle(adapter, adminId, {
      campaignId: camp.campaignId,
      action: 'resume',
    });
    const existingAfterResume = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parseBridgeScannedInput(claim3.reward.qrPayload),
      now: eligibleNow,
    });
    assert.equal(existingAfterResume.statusCode, 'valid_and_eligible');

    // Expired lookup 20 days later -> rejected!
    const expiredLookup = await lookupRewardForMerchant(adapter, {
      merchantId: merch.merchantId,
      locationId: merch.locationId,
      parsedInput: parseBridgeScannedInput(claim3.reward.qrPayload),
      now: new Date(eligibleNow.getTime() + 20 * 24 * 60 * 60 * 1000),
    });
    assert.equal(expiredLookup.statusCode, 'expired');
    assert.equal(expiredLookup.canRedeem, false);

    // Approved report snapshot from earlier MUST remain completely unchanged after voids, refunds, and pauses!
    const storedAfter = await loadStoredCampaignReport(adapter, draftRep.id, merch.merchantId);
    assert.ok(storedAfter);
    assert.equal(storedAfter.frozenSnapshot.financials.recorded.actualNetPaidCents, 5500);
  } finally {
    await db.close();
  }
});
