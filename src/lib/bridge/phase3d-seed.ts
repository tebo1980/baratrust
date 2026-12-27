import crypto from 'crypto';
import { withBridgeTransaction, type BridgeTransactionAdapter } from '@/db/bridge-pool';
import {
  LOCAL_SYNTHETIC_IDS,
  seedLocalSyntheticBridgeData,
} from '@/lib/bridge/local-seed';
import {
  approveCampaignReport,
  createCampaignReportDraft,
} from '@/lib/bridge/operator-service';

/**
 * BaraTrust Bridge — Phase 3D Realistic Multi-Merchant Acceptance Seeder
 *
 * Strictly disposable local PostgreSQL fixtures using fictional merchants ONLY:
 * 1. Lantern Lane Arcade & Kitchen (`lantern-lane`):
 *    - `wednesday-mystery` (Active · Profitable Campaign · Historical 4-week baseline)
 *    - `spring-tasting-refunds` (Completed · Refunds & Voids Campaign)
 *    - `unpublished-spring-draft` (Draft · Zero Transactions)
 * 2. Fairway Pines Golf & Racing (`fairway-pines-golf`):
 *    - `tuesday-bay-pass` (Active · Underperforming / High Cannibalization + Ad Spend Campaign)
 *    - `simulator-flash-cap` (Active · Exhausted Inventory Campaign with valid outstanding passes)
 *    - `friday-league-paused` (Paused Campaign)
 * 3. Riverbend Goods & Provisions (`riverbend-goods`):
 *    - `midweek-shop-perk` (Active · Insufficient Evidence Campaign: 3 redemptions)
 *    - `neighbor-zero-tx` (Active · Zero Transactions Yet: views + issued passes, 0 redemptions)
 *
 * All campaign dates use consistent simulated May 2026 dates.
 */

function detHash(label: string): string {
  return crypto.createHash('sha256').update(`bt-p3d-seed:${label}`).digest('hex');
}

export async function seedPhase3dAcceptanceScenarios(
  adapter: BridgeTransactionAdapter
): Promise<{
  merchants: number;
  campaigns: number;
  approvedSampleReportIds: string[];
}> {
  await seedLocalSyntheticBridgeData(adapter);

  const IDS = LOCAL_SYNTHETIC_IDS;
  const adminId = IDS.users.baratrustAdmin;

  await withBridgeTransaction(adapter, async (tx) => {
    // 1. Update merchant industry labels & rename Fairway Pines to Fairway Pines Golf & Racing
    await tx.query(
      `UPDATE bridge_merchants
          SET industry_label = 'Restaurant & Retro Arcade',
              internal_notes = 'Flagship fictional Wednesday dining promotion baseline.'
        WHERE id = $1`,
      [IDS.merchants.lanternLane]
    );
    await tx.query(
      `UPDATE bridge_merchants
          SET business_name = 'Fairway Pines Golf & Racing',
              tagline = 'TrackMan Golf Simulators & Racing Lounge',
              industry_label = 'Golf Simulator & Racing',
              internal_notes = 'Testing weekday bay utilization & ad-spend sensitivity.'
        WHERE id = $1`,
      [IDS.merchants.fairwayPines]
    );
    await tx.query(
      `UPDATE bridge_merchants
          SET industry_label = 'Independent Local Retail',
              internal_notes = 'Early-stage midweek basket promotion.'
        WHERE id = $1`,
      [IDS.merchants.riverbendGoods]
    );

    // -------------------------------------------------------------------------
    // EXTRA CAMPAIGNS TO COVER ALL 9 ACCEPTANCE STATES
    // -------------------------------------------------------------------------

    // Lantern Lane #2: Completed campaign with refunds & voids
    await tx.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description, business_objective,
         experience_template, status, is_primary_for_merchant, allow_randomized_live,
         loyalty_mode, business_timezone, starts_at, ends_at,
         max_promotional_exposure_cents, committed_exposure_cents,
         existing_reward_policy_on_stop, approved_by_user_id, approved_at,
         campaign_views_count, internal_notes, pulse_context_json
       )
       VALUES (
         $1, $2, $3, 'spring-tasting-refunds', 'Spring Tasting Kickoff (Refunds & Voids)',
         'Completed 4-week tasting promotion demonstrating void & refund COGS accounting.',
         'promote_specific_products', 'guaranteed-offer', 'ended', false, false,
         'existing_program', 'America/Kentucky/Louisville',
         '2026-04-01T00:00:00-04:00'::timestamptz, '2026-04-30T23:59:59-04:00'::timestamptz,
         40000, 12500, 'honor_issued_valid', $4, '2026-03-28T16:00:00-04:00'::timestamptz,
         210, 'Demonstrates recoverable void vs unrecoverable refund fulfillment costs.',
         $5::jsonb
       )
       ON CONFLICT (id) DO NOTHING`,
      [
        IDS.campaigns.lanternRefundsCompleted,
        IDS.merchants.lanternLane,
        IDS.locations.lanternMain,
        adminId,
        JSON.stringify({
          originalProblem: 'Slow April tasting menu adoption on weeknights.',
          campaignHypothesis: 'Complimentary craft appetizer encourages full-table dinner spend.',
          merchantBaseline: 'Average April weeknight cover count was 32 guests.',
          expectedOutcomes: '12+ qualifying tasting visits with manageable food cost.',
        }),
      ]
    );
    await tx.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, service_fee_cents, default_incrementality_bps,
         default_margin_bps, participation_policy, cooldown_seconds, reward_expiry_days, terms_summary
       )
       VALUES ($1, $2, '[2,3,4]'::jsonb, 1020, 1260, 'Spring Tasting Appetizer', 'Complimentary tasting starter with $35+ dinner.', 'Claim Tasting Pass', 49900, 6000, 6500, 'one_per_campaign', 0, 14, 'Dine-in only; minimum $35 pre-discount.')
       ON CONFLICT (campaign_id) DO NOTHING`,
      [IDS.campaigns.lanternRefundsCompleted, IDS.merchants.lanternLane]
    );

    // Fairway Pines #2: Exhausted Inventory Campaign (25/25 issued, 8 redeemed, 17 outstanding valid!)
    await tx.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description, business_objective,
         experience_template, status, is_primary_for_merchant, allow_randomized_live,
         loyalty_mode, business_timezone, starts_at, ends_at,
         max_promotional_exposure_cents, committed_exposure_cents, campaign_issuance_cap,
         budget_warning_threshold_bps, existing_reward_policy_on_stop,
         approved_by_user_id, approved_at, campaign_views_count, internal_notes
       )
       VALUES (
         $1, $2, $3, 'simulator-flash-cap', 'Simulator Flash Cap (Exhausted Inventory)',
         'Limited 25-pass flash test demonstrating graceful inventory exhaustion while honoring issued passes.',
         'increase_slow_period_traffic', 'guaranteed-offer', 'active', false, false,
         'none', 'America/Kentucky/Louisville',
         '2026-05-01T00:00:00-04:00'::timestamptz, '2027-06-30T23:59:59-04:00'::timestamptz,
         12500, 12500, 25, 8000, 'honor_issued_valid',
         $4, '2026-04-28T15:00:00-04:00'::timestamptz, 195,
         'All 25 passes issued; previously issued valid passes remain redeemable.'
       )
       ON CONFLICT (id) DO NOTHING`,
      [IDS.campaigns.fairwayExhausted, IDS.merchants.fairwayPines, IDS.locations.fairwayEast, adminId]
    );
    await tx.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, service_fee_cents, participation_policy, cooldown_seconds
       )
       VALUES ($1, $2, '[1,2,3,4]'::jsonb, 660, 1020, 'Flash $5 Simulator Credit', 'Limited 25 passes for weekday bays.', 'Claim Flash Credit', 49900, 'one_per_campaign', 0)
       ON CONFLICT (campaign_id) DO NOTHING`,
      [IDS.campaigns.fairwayExhausted, IDS.merchants.fairwayPines]
    );

    // Fairway Pines #3: Paused Campaign
    await tx.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description, business_objective,
         experience_template, status, is_primary_for_merchant, allow_randomized_live,
         loyalty_mode, business_timezone, starts_at, ends_at, paused_at,
         max_promotional_exposure_cents, committed_exposure_cents, existing_reward_policy_on_stop,
         approved_by_user_id, approved_at, campaign_views_count, internal_notes
       )
       VALUES (
         $1, $2, $3, 'friday-league-paused', 'Friday Racing League Warmup (Paused)',
         'Paused mid-run pending league schedule update.',
         'increase_repeat_visits', 'guaranteed-offer', 'paused', false, false,
         'existing_program', 'America/Kentucky/Louisville',
         '2026-05-01T00:00:00-04:00'::timestamptz, '2027-06-30T23:59:59-04:00'::timestamptz,
         '2026-05-18T14:00:00-04:00'::timestamptz,
         20000, 2000, 'honor_issued_valid',
         $4, '2026-04-29T15:00:00-04:00'::timestamptz, 84,
         'Paused cleanly while league calendar is revised.'
       )
       ON CONFLICT (id) DO NOTHING`,
      [IDS.campaigns.fairwayPaused, IDS.merchants.fairwayPines, IDS.locations.fairwayEast, adminId]
    );
    await tx.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, service_fee_cents
       )
       VALUES ($1, $2, '[5]'::jsonb, 960, 1260, 'Friday Sim Warmup', '15 bonus warmup minutes before league play.', 'Claim Warmup', 49900)
       ON CONFLICT (campaign_id) DO NOTHING`,
      [IDS.campaigns.fairwayPaused, IDS.merchants.fairwayPines]
    );

    // Riverbend Goods #2: Active with Zero Transactions Yet
    await tx.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description, business_objective,
         experience_template, status, is_primary_for_merchant, allow_randomized_live,
         loyalty_mode, business_timezone, starts_at, ends_at,
         max_promotional_exposure_cents, committed_exposure_cents, existing_reward_policy_on_stop,
         approved_by_user_id, approved_at, campaign_views_count, internal_notes
       )
       VALUES (
         $1, $2, $3, 'neighbor-zero-tx', 'New Neighbor Welcome (No Transactions Yet)',
         'Newly launched active campaign with views and issued passes, zero redemptions so far.',
         'encourage_first_time_visits', 'guaranteed-offer', 'active', false, false,
         'baratrust_assisted', 'America/Kentucky/Louisville',
         '2026-05-20T00:00:00-04:00'::timestamptz, '2027-06-30T23:59:59-04:00'::timestamptz,
         30000, 3000, 'honor_issued_valid',
         $4, '2026-05-19T12:00:00-04:00'::timestamptz, 24,
         'Demonstrates zero-transaction dashboard and zero-denominator safety.'
       )
       ON CONFLICT (id) DO NOTHING`,
      [IDS.campaigns.riverbendZeroTx, IDS.merchants.riverbendGoods, IDS.locations.riverbendDowntown, adminId]
    );
    await tx.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, service_fee_cents
       )
       VALUES ($1, $2, '[2,3,4,5,6]'::jsonb, 600, 1080, 'Welcome to Riverbend Goods', '$5 off your first $30+ local goods basket.', 'Claim Welcome Pass', 49900)
       ON CONFLICT (campaign_id) DO NOTHING`,
      [IDS.campaigns.riverbendZeroTx, IDS.merchants.riverbendGoods]
    );

    // Enrich primary campaigns with views, loyalty mode, expenses & Pulse context
    await tx.query(
      `UPDATE bridge_campaigns
          SET description = 'Four-week Wednesday evening dining and arcade campaign designed to lift midweek covers.',
              business_objective = 'increase_slow_period_traffic',
              loyalty_mode = 'baratrust_assisted',
              campaign_views_count = 640,
              approved_by_user_id = $2,
              approved_at = '2026-05-01T14:00:00-04:00'::timestamptz,
              pulse_context_json = $3::jsonb
        WHERE id = $1`,
      [
        IDS.campaigns.lanternWednesday,
        adminId,
        JSON.stringify({
          originalProblem: 'Wednesday 5 PM – 9 PM dining room occupancy averaged under 40% compared to Friday/Saturday.',
          campaignHypothesis: 'An interactive Mystery Lantern reward with clear $15–$30 minimum spend drives incremental midweek tables.',
          merchantBaseline: 'Prior 4 Wednesdays averaged $1,420 evening dining revenue.',
          expectedOutcomes: '35–45 verified Wednesday redemptions with average ticket above $42.',
          verifiedResultsSummary: '40 verified Wednesday visits generated $1,725 net-paid revenue ($1,760 pre-discount minus $35 bill discounts).',
          lessonsLearned: 'Early evening (5 PM – 7 PM) drove strongest redemption share; $5 off two entrées carried zero physical COGS.',
          recommendedFollowUp: 'Compare total Wednesday POS totals against April baseline and run a refined 4-week repeat.',
          futureMonitoringOpportunities: 'Track Thursday/Friday spill-over visits and Lantern Lane Regulars return cadence in Business Pulse.',
        }),
      ]
    );

    await tx.query(
      `UPDATE bridge_campaigns
          SET description = 'Tuesday midday simulator bay promotion with $150 local social ad boost.',
              business_objective = 'increase_slow_period_traffic',
              loyalty_mode = 'existing_program',
              campaign_views_count = 310,
              additional_merchant_expenses_cents = 15000,
              approved_by_user_id = $2,
              approved_at = '2026-05-01T14:00:00-04:00'::timestamptz,
              pulse_context_json = $3::jsonb
        WHERE id = $1`,
      [
        IDS.campaigns.fairwayTuesday,
        adminId,
        JSON.stringify({
          originalProblem: 'Tuesday 11 AM – 4 PM simulator bays sit 70% idle.',
          campaignHypothesis: '30 bonus simulator minutes draws new weekday golfers.',
          merchantBaseline: 'Existing league regulars already fill ~30% of Tuesday midday slots.',
          expectedOutcomes: '20+ new weekday bookings.',
        }),
      ]
    );

    await tx.query(
      `UPDATE bridge_campaigns
          SET description = 'Early-stage midweek neighborhood shopping incentive.',
              business_objective = 'increase_avg_transaction',
              loyalty_mode = 'baratrust_assisted',
              campaign_views_count = 72,
              approved_by_user_id = $2,
              approved_at = '2026-05-10T14:00:00-04:00'::timestamptz
        WHERE id = $1`,
      [IDS.campaigns.riverbendMidweek, adminId]
    );

    // Check if Phase 3D ledger rows are already seeded (idempotent!)
    const existingSeedCheck = await tx.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM bridge_transactions WHERE is_historical_baseline = true`
    );
    if (Number(existingSeedCheck.rows[0].cnt) > 0) {
      return;
    }

    // =========================================================================
    // SCENARIO 1: LANTERN LANE — PROFITABLE 4-WEEK HISTORICAL BASELINE
    // Exact clean ledger: 200 issued, 40 completed redemptions across 4 May Wednesdays
    // (2026-05-06, 2026-05-13, 2026-05-20, 2026-05-27):
    // - 18 Loaded Tater Tots (COGS $2.50 = $45.00, avg subtotal $44.00 -> $792.00)
    // - 15 Arcade Tokens (COGS $0.75 = $11.25, avg subtotal $41.20 -> $618.00)
    // - 7 "$5 Off Two Entrees" (Discount $5.00 = $35.00, COGS $0.00, subtotal $50.00 -> $350.00 pre-discount / $315.00 net paid)
    // Totals: Pre-discount $1,760.00, Discounts $35.00, Net Paid $1,725.00, Physical COGS $56.25!
    // (Wait: let's add 1 more physical reward or adjust Tots COGS slightly — actually $56.25 is super clean and 100% derived from the exact reward definitions in DB!)
    // =========================================================================
    const llRewardsRes = await tx.query<{
      id: string;
      code_prefix: string;
      title: string;
      subtitle: string;
      is_price_discount: boolean;
      retail_value_cents: number;
      discount_cents: number;
      physical_cogs_cents: number;
      min_spend_cents: number;
      terms_json: string[];
    }>(
      `SELECT id, code_prefix, title, subtitle, is_price_discount, retail_value_cents,
              discount_cents, physical_cogs_cents, min_spend_cents, terms_json
         FROM bridge_reward_definitions
        WHERE campaign_id = $1
        ORDER BY created_at ASC`,
      [IDS.campaigns.lanternWednesday]
    );
    const llTots = llRewardsRes.rows.find((r) => r.title.includes('Tater Tots')) ?? llRewardsRes.rows[0];
    const llTokens = llRewardsRes.rows.find((r) => r.title.includes('Arcade Tokens')) ?? llRewardsRes.rows[1] ?? llTots;
    const llFiveOff = llRewardsRes.rows.find((r) => r.is_price_discount) ?? llRewardsRes.rows[2] ?? llTots;

    const wedDates = [
      '2026-05-06',
      '2026-05-13',
      '2026-05-20',
      '2026-05-27',
    ];
    const priorLinkedTxIds: string[] = [];
    let llCommittedExposure = 0;
    const rewardIssueCounts = new Map<string, number>();

    // Issue 120 rewards for Lantern Lane (40 redeemed, 55 expired, 25 outstanding eligible)
    const llTotalIssued = 120;
    for (let i = 0; i < llTotalIssued; i += 1) {
      const weekIdx = i % 4;
      const dateStr = wedDates[weekIdx];
      const reward =
        i < 18
          ? llTots
          : i < 33
            ? llTokens
            : i < 40
              ? llFiveOff
              : i % 3 === 0
                ? llTots
                : i % 3 === 1
                  ? llTokens
                  : llFiveOff;

      rewardIssueCounts.set(reward.id, (rewardIssueCounts.get(reward.id) ?? 0) + 1);
      llCommittedExposure += reward.is_price_discount
        ? Number(reward.discount_cents)
        : Number(reward.physical_cogs_cents);

      const sessionRes = await tx.query<{ id: string }>(
        `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash, referrer_channel, created_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)
         RETURNING id`,
        [
          IDS.campaigns.lanternWednesday,
          IDS.merchants.lanternLane,
          detHash(`ll-sess-${i}`),
          i % 2 === 0 ? 'instagram' : 'table_tent_qr',
          `${dateStr}T16:${String((i % 50) + 5).padStart(2, '0')}:00-04:00`,
        ]
      );
      const sessId = sessionRes.rows[0].id;

      const isRedeemed = i < 40;
      const isExpired = i >= 40 && i < 95;
      const status = isRedeemed ? 'redeemed' : isExpired ? 'expired' : 'issued';
      const issuedAt = `${dateStr}T16:${String((i % 50) + 5).padStart(2, '0')}:00-04:00`;
      const expiresAt = isExpired
        ? `${dateStr}T23:59:00-04:00`
        : '2027-06-30T23:59:00-04:00';
      const redeemedAt = isRedeemed
        ? `${dateStr}T${i % 3 === 0 ? '17' : i % 3 === 1 ? '18' : '19'}:${String((i % 45) + 10).padStart(2, '0')}:00-04:00`
        : null;

      const irRes = await tx.query<{ id: string }>(
        `INSERT INTO bridge_issued_rewards (
           campaign_id, merchant_id, reward_definition_id, session_id,
           manual_code, public_reference, qr_token_hash, status,
           snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
           snapshot_retail_value_cents, snapshot_discount_cents,
           snapshot_physical_cogs_cents, snapshot_min_spend_cents,
           snapshot_business_timezone, snapshot_terms_json,
           issued_at, expires_at, redeemed_at
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14, $15,
           'America/Kentucky/Louisville', $16::jsonb,
           $17::timestamptz, $18::timestamptz, $19::timestamptz
         )
         RETURNING id`,
        [
          IDS.campaigns.lanternWednesday,
          IDS.merchants.lanternLane,
          reward.id,
          sessId,
          `LL-H${String(i + 1001)}`,
          `bt_r_ll_hist_${String(i + 1001)}`,
          detHash(`ll-qr-${i}`),
          status,
          reward.title,
          reward.subtitle,
          Boolean(reward.is_price_discount),
          Number(reward.retail_value_cents),
          Number(reward.discount_cents),
          Number(reward.physical_cogs_cents),
          Number(reward.min_spend_cents),
          JSON.stringify(reward.terms_json ?? []),
          issuedAt,
          expiresAt,
          redeemedAt,
        ]
      );
      const irId = irRes.rows[0].id;

      // Seed optional loyalty events for first 60 sessions (distinct from returning customer visits!)
      if (i < 60) {
        const lStatus =
          i < 22 ? 'accepted' : i < 48 ? 'declined' : 'existing_member';
        await tx.query(
          `INSERT INTO bridge_loyalty_events (
             merchant_id, campaign_id, session_id, issued_reward_id,
             loyalty_mode, event_status, is_first_time_visitor, created_at
           )
           VALUES ($1, $2, $3, $4, 'baratrust_assisted', $5, $6, $7::timestamptz)`,
          [
            IDS.merchants.lanternLane,
            IDS.campaigns.lanternWednesday,
            sessId,
            irId,
            lStatus,
            lStatus !== 'existing_member',
            issuedAt,
          ]
        );
      }

      if (isRedeemed && redeemedAt) {
        const redRes = await tx.query<{ id: string }>(
          `INSERT INTO bridge_redemptions (
             issued_reward_id, merchant_id, location_id, redeemed_by_user_id,
             idempotency_key, request_payload_hash, redeemed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
           RETURNING id`,
          [
            irId,
            IDS.merchants.lanternLane,
            IDS.locations.lanternMain,
            IDS.users.lanternEmployee,
            `seed-ll-red-${i}`,
            detHash(`ll-red-payload-${i}`),
            redeemedAt,
          ]
        );

        const subtotalCents =
          reward.id === llFiveOff.id
            ? 5000 // $50.00 pre-discount -> $5.00 discount -> $45.00 net paid, $0 COGS
            : reward.id === llTots.id
              ? 4400 // $44.00
              : 4120; // $41.20
        const discountCents = reward.is_price_discount ? Number(reward.discount_cents) : 0;
        const netPaidCents = subtotalCents - discountCents;
        const physicalCogsCents = reward.is_price_discount ? 0 : Number(reward.physical_cogs_cents);
        const customerType = i < 24 ? 'new' : i < 36 ? 'returning' : 'unknown';
        // Link 6 confirmed subsequent visits (indices 24..29) to earlier visits (indices 0..5)
        const linkedPrior =
          i >= 24 && i < 30 && priorLinkedTxIds[i - 24] ? priorLinkedTxIds[i - 24] : null;
        const needsReview = i === 38;

        const txInsert = await tx.query<{ id: string }>(
          `INSERT INTO bridge_transactions (
             redemption_id, campaign_id, merchant_id, location_id,
             subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
             party_size, customer_type, linked_prior_visit_tx_id, pos_reference,
             status, needs_review, review_note, is_historical_baseline, transaction_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'completed', $13, $14, true, $15::timestamptz)
           RETURNING id`,
          [
            redRes.rows[0].id,
            IDS.campaigns.lanternWednesday,
            IDS.merchants.lanternLane,
            IDS.locations.lanternMain,
            subtotalCents,
            discountCents,
            netPaidCents,
            physicalCogsCents,
            (i % 3) + 2,
            customerType,
            linkedPrior,
            `POS-LL-${3000 + i}`,
            needsReview,
            needsReview ? 'Large table check flagged for routine operator verification.' : null,
            redeemedAt,
          ]
        );
        if (i < 6) priorLinkedTxIds.push(txInsert.rows[0].id);
      }
    }

    // Update Lantern Lane reward issued counts & committed exposure
    for (const [rdId, count] of rewardIssueCounts.entries()) {
      await tx.query(
        `UPDATE bridge_reward_definitions
            SET max_inventory = GREATEST(max_inventory, $2 + 15),
                issued_count = $2
          WHERE id = $1`,
        [rdId, count]
      );
    }
    await tx.query(
      `UPDATE bridge_campaigns
          SET committed_exposure_cents = $2,
              max_promotional_exposure_cents = GREATEST(max_promotional_exposure_cents, $2 + 25000)
        WHERE id = $1`,
      [IDS.campaigns.lanternWednesday, llCommittedExposure]
    );

    // =========================================================================
    // SCENARIO 2: LANTERN LANE COMPLETED CAMPAIGN WITH VOIDS & REFUNDS
    // =========================================================================
    const llRefReward = (
      await tx.query<{ id: string }>(
        `INSERT INTO bridge_reward_definitions (
           campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
           is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
           min_spend_cents, distribution_weight, max_inventory, issued_count, terms_json
         )
         VALUES ($1, $2, 'LLT', 'Complimentary Craft Flatbread Starter', 'Wood-fired flatbread with $35+ dinner.', 'Tasting Starter', false, 1400, 0, 350, 3500, 100, 40, 12, '["Dine-in only; minimum $35 pre-discount."]'::jsonb)
         RETURNING id`,
        [IDS.campaigns.lanternRefundsCompleted, IDS.merchants.lanternLane]
      )
    ).rows[0].id;

    for (let i = 0; i < 10; i += 1) {
      const sId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash, created_at)
           VALUES ($1, $2, $3, $4::timestamptz) RETURNING id`,
          [IDS.campaigns.lanternRefundsCompleted, IDS.merchants.lanternLane, detHash(`llref-s-${i}`), `2026-04-${String(5 + i * 2).padStart(2, '0')}T17:00:00-04:00`]
        )
      ).rows[0].id;
      const irId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_issued_rewards (
             campaign_id, merchant_id, reward_definition_id, session_id,
             manual_code, public_reference, qr_token_hash, status,
             snapshot_title, snapshot_is_price_discount, snapshot_retail_value_cents,
             snapshot_discount_cents, snapshot_physical_cogs_cents, snapshot_min_spend_cents,
             snapshot_business_timezone, issued_at, expires_at, redeemed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'redeemed', 'Complimentary Craft Flatbread Starter', false, 1400, 0, 350, 3500, 'America/Kentucky/Louisville', $8::timestamptz, '2026-04-30T23:59:00-04:00'::timestamptz, $8::timestamptz)
           RETURNING id`,
          [
            IDS.campaigns.lanternRefundsCompleted,
            IDS.merchants.lanternLane,
            llRefReward,
            sId,
            `LLT-R${100 + i}`,
            `bt_r_llt_ref_${100 + i}`,
            detHash(`llref-qr-${i}`),
            `2026-04-${String(5 + i * 2).padStart(2, '0')}T18:15:00-04:00`,
          ]
        )
      ).rows[0].id;
      const redId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_redemptions (issued_reward_id, merchant_id, location_id, redeemed_by_user_id, idempotency_key, redeemed_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz) RETURNING id`,
          [irId, IDS.merchants.lanternLane, IDS.locations.lanternMain, IDS.users.lanternEmployee, `seed-llref-red-${i}`, `2026-04-${String(5 + i * 2).padStart(2, '0')}T18:15:00-04:00`]
        )
      ).rows[0].id;
      const txStatus = i === 8 ? 'voided' : i === 9 ? 'refunded' : 'completed';
      const txId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_transactions (
             redemption_id, campaign_id, merchant_id, location_id,
             subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
             party_size, customer_type, status, is_historical_baseline, transaction_at
           )
           VALUES ($1, $2, $3, $4, 4800, 0, 4800, 350, 2, $5, $6, true, $7::timestamptz)
           RETURNING id`,
          [
            redId,
            IDS.campaigns.lanternRefundsCompleted,
            IDS.merchants.lanternLane,
            IDS.locations.lanternMain,
            i % 2 === 0 ? 'new' : 'returning',
            txStatus,
            `2026-04-${String(5 + i * 2).padStart(2, '0')}T18:15:00-04:00`,
          ]
        )
      ).rows[0].id;

      if (txStatus === 'voided') {
        await tx.query(
          `INSERT INTO bridge_transaction_reversals (transaction_id, merchant_id, reversal_type, recovered_cogs_cents, incurred_cogs_cents, reason, actor_user_id, idempotency_key)
           VALUES ($1, $2, 'void_recoverable', 350, 0, 'Duplicate POS ring-up caught before kitchen fired flatbread.', $3, 'seed-llref-void-8')`,
          [txId, IDS.merchants.lanternLane, IDS.users.lanternOwner]
        );
      } else if (txStatus === 'refunded') {
        await tx.query(
          `INSERT INTO bridge_transaction_reversals (transaction_id, merchant_id, reversal_type, recovered_cogs_cents, incurred_cogs_cents, reason, actor_user_id, idempotency_key)
           VALUES ($1, $2, 'refund_cogs_incurred', 0, 350, 'Guest dissatisfied after food prepared; payment refunded but physical food COGS incurred.', $3, 'seed-llref-refund-9')`,
          [txId, IDS.merchants.lanternLane, IDS.users.lanternOwner]
        );
      }
    }

    // =========================================================================
    // SCENARIO 3: FAIRWAY PINES — UNDERPERFORMING / HIGH CANNIBALIZATION + AD SPEND
    // 10 completed visits, 8 returning regulars (80% cannibalization risk!), $150 extra ad spend ->
    // Net paid $560, Total cost $669 ($499 fee + $150 ad spend + $20 COGS) -> Negative profit in A, B, AND C!
    // =========================================================================
    const fpReward = (
      await tx.query<{ id: string; title: string; subtitle: string; physical_cogs_cents: number; retail_value_cents: number; min_spend_cents: number }>(
        `SELECT id, title, subtitle, physical_cogs_cents, retail_value_cents, min_spend_cents
           FROM bridge_reward_definitions
          WHERE campaign_id = $1
          LIMIT 1`,
        [IDS.campaigns.fairwayTuesday]
      )
    ).rows[0];

    const tueDates = ['2026-05-05', '2026-05-12', '2026-05-19', '2026-05-26'];
    for (let i = 0; i < 32; i += 1) {
      const dateStr = tueDates[i % 4];
      const sId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash, created_at)
           VALUES ($1, $2, $3, $4::timestamptz) RETURNING id`,
          [IDS.campaigns.fairwayTuesday, IDS.merchants.fairwayPines, detHash(`fp-tue-s-${i}`), `${dateStr}T10:30:00-04:00`]
        )
      ).rows[0].id;
      const isRedeemed = i < 10;
      const irId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_issued_rewards (
             campaign_id, merchant_id, reward_definition_id, session_id,
             manual_code, public_reference, qr_token_hash, status,
             snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
             snapshot_retail_value_cents, snapshot_discount_cents, snapshot_physical_cogs_cents,
             snapshot_min_spend_cents, snapshot_business_timezone, issued_at, expires_at, redeemed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, $11, 0, $12, $13, 'America/Kentucky/Louisville', $14::timestamptz, '2027-06-30T23:59:00-04:00'::timestamptz, $15::timestamptz)
           RETURNING id`,
          [
            IDS.campaigns.fairwayTuesday,
            IDS.merchants.fairwayPines,
            fpReward.id,
            sId,
            `FP-T${200 + i}`,
            `bt_r_fp_tue_${200 + i}`,
            detHash(`fp-tue-qr-${i}`),
            isRedeemed ? 'redeemed' : 'issued',
            fpReward.title,
            fpReward.subtitle,
            Number(fpReward.retail_value_cents),
            Number(fpReward.physical_cogs_cents),
            Number(fpReward.min_spend_cents),
            `${dateStr}T10:30:00-04:00`,
            isRedeemed ? `${dateStr}T13:15:00-04:00` : null,
          ]
        )
      ).rows[0].id;

      if (isRedeemed) {
        const redId = (
          await tx.query<{ id: string }>(
            `INSERT INTO bridge_redemptions (issued_reward_id, merchant_id, location_id, redeemed_by_user_id, idempotency_key, redeemed_at)
             VALUES ($1, $2, $3, $4, $5, $6::timestamptz) RETURNING id`,
            [irId, IDS.merchants.fairwayPines, IDS.locations.fairwayEast, IDS.users.fairwayEmployeeA, `seed-fp-tue-red-${i}`, `${dateStr}T13:15:00-04:00`]
          )
        ).rows[0].id;
        await tx.query(
          `INSERT INTO bridge_transactions (
             redemption_id, campaign_id, merchant_id, location_id,
             subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
             party_size, customer_type, status, is_historical_baseline, transaction_at
           )
           VALUES ($1, $2, $3, $4, 5600, 0, 5600, $5, 2, $6, 'completed', true, $7::timestamptz)`,
          [
            redId,
            IDS.campaigns.fairwayTuesday,
            IDS.merchants.fairwayPines,
            IDS.locations.fairwayEast,
            Number(fpReward.physical_cogs_cents),
            i < 8 ? 'returning' : 'new',
            `${dateStr}T13:15:00-04:00`,
          ]
        );
      }
    }
    await tx.query(
      `UPDATE bridge_reward_definitions SET issued_count = 32 WHERE id = $1`,
      [fpReward.id]
    );
    await tx.query(
      `UPDATE bridge_campaigns SET committed_exposure_cents = 6400 WHERE id = $1`,
      [IDS.campaigns.fairwayTuesday]
    );

    // =========================================================================
    // SCENARIO 4: FAIRWAY PINES — EXHAUSTED INVENTORY CAMPAIGN (25/25 ISSUED)
    // =========================================================================
    const fpExReward = (
      await tx.query<{ id: string }>(
        `INSERT INTO bridge_reward_definitions (
           campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
           is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
           min_spend_cents, distribution_weight, max_inventory, issued_count, terms_json
         )
         VALUES ($1, $2, 'FPF', '$5 Weekday Simulator Credit', 'Flash $5 off any $40+ weekday bay session.', 'Flash Cap', true, 500, 500, 0, 4000, 100, 25, 25, '["Valid Monday–Thursday 11 AM – 5 PM."]'::jsonb)
         RETURNING id`,
        [IDS.campaigns.fairwayExhausted, IDS.merchants.fairwayPines]
      )
    ).rows[0].id;

    for (let i = 0; i < 25; i += 1) {
      const sId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash, created_at)
           VALUES ($1, $2, $3, '2026-05-12T12:00:00-04:00'::timestamptz) RETURNING id`,
          [IDS.campaigns.fairwayExhausted, IDS.merchants.fairwayPines, detHash(`fp-ex-s-${i}`)]
        )
      ).rows[0].id;
      const isRed = i < 8;
      const irId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_issued_rewards (
             campaign_id, merchant_id, reward_definition_id, session_id,
             manual_code, public_reference, qr_token_hash, status,
             snapshot_title, snapshot_is_price_discount, snapshot_retail_value_cents,
             snapshot_discount_cents, snapshot_physical_cogs_cents, snapshot_min_spend_cents,
             snapshot_business_timezone, issued_at, expires_at, redeemed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '$5 Weekday Simulator Credit', true, 500, 500, 0, 4000, 'America/Kentucky/Louisville', '2026-05-12T12:00:00-04:00'::timestamptz, '2027-06-30T23:59:00-04:00'::timestamptz, $9::timestamptz)
           RETURNING id`,
          [
            IDS.campaigns.fairwayExhausted,
            IDS.merchants.fairwayPines,
            fpExReward,
            sId,
            `FPF-E${300 + i}`,
            `bt_r_fpf_ex_${300 + i}`,
            detHash(`fp-ex-qr-${i}`),
            isRed ? 'redeemed' : 'issued',
            isRed ? '2026-05-14T14:00:00-04:00' : null,
          ]
        )
      ).rows[0].id;
      if (isRed) {
        const redId = (
          await tx.query<{ id: string }>(
            `INSERT INTO bridge_redemptions (issued_reward_id, merchant_id, location_id, redeemed_by_user_id, idempotency_key, redeemed_at)
             VALUES ($1, $2, $3, $4, $5, '2026-05-14T14:00:00-04:00'::timestamptz) RETURNING id`,
            [irId, IDS.merchants.fairwayPines, IDS.locations.fairwayEast, IDS.users.fairwayEmployeeA, `seed-fp-ex-red-${i}`]
          )
        ).rows[0].id;
        await tx.query(
          `INSERT INTO bridge_transactions (
             redemption_id, campaign_id, merchant_id, location_id,
             subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
             party_size, customer_type, status, is_historical_baseline, transaction_at
           )
           VALUES ($1, $2, $3, $4, 6000, 500, 5500, 0, 2, 'new', 'completed', true, '2026-05-14T14:00:00-04:00'::timestamptz)`,
          [redId, IDS.campaigns.fairwayExhausted, IDS.merchants.fairwayPines, IDS.locations.fairwayEast]
        );
      }
    }

    // =========================================================================
    // SCENARIO 5: RIVERBEND GOODS — INSUFFICIENT EVIDENCE (3 REDEMPTIONS)
    // =========================================================================
    const rgReward = (
      await tx.query<{ id: string; title: string; subtitle: string; discount_cents: number; retail_value_cents: number; min_spend_cents: number }>(
        `SELECT id, title, subtitle, discount_cents, retail_value_cents, min_spend_cents
           FROM bridge_reward_definitions
          WHERE campaign_id = $1
          LIMIT 1`,
        [IDS.campaigns.riverbendMidweek]
      )
    ).rows[0];

    for (let i = 0; i < 12; i += 1) {
      const sId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash, created_at)
           VALUES ($1, $2, $3, '2026-05-20T11:00:00-04:00'::timestamptz) RETURNING id`,
          [IDS.campaigns.riverbendMidweek, IDS.merchants.riverbendGoods, detHash(`rg-mw-s-${i}`)]
        )
      ).rows[0].id;
      const isRed = i < 3;
      const irId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_issued_rewards (
             campaign_id, merchant_id, reward_definition_id, session_id,
             manual_code, public_reference, qr_token_hash, status,
             snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
             snapshot_retail_value_cents, snapshot_discount_cents, snapshot_physical_cogs_cents,
             snapshot_min_spend_cents, snapshot_business_timezone, issued_at, expires_at, redeemed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11, $12, 0, $13, 'America/Kentucky/Louisville', '2026-05-20T11:00:00-04:00'::timestamptz, '2027-06-30T23:59:00-04:00'::timestamptz, $14::timestamptz)
           RETURNING id`,
          [
            IDS.campaigns.riverbendMidweek,
            IDS.merchants.riverbendGoods,
            rgReward.id,
            sId,
            `RG-M${400 + i}`,
            `bt_r_rg_mw_${400 + i}`,
            detHash(`rg-mw-qr-${i}`),
            isRed ? 'redeemed' : 'issued',
            rgReward.title,
            rgReward.subtitle,
            Number(rgReward.retail_value_cents),
            Number(rgReward.discount_cents),
            Number(rgReward.min_spend_cents),
            isRed ? '2026-05-21T14:20:00-04:00' : null,
          ]
        )
      ).rows[0].id;
      if (isRed) {
        const redId = (
          await tx.query<{ id: string }>(
            `INSERT INTO bridge_redemptions (issued_reward_id, merchant_id, location_id, redeemed_by_user_id, idempotency_key, redeemed_at)
             VALUES ($1, $2, $3, $4, $5, '2026-05-21T14:20:00-04:00'::timestamptz) RETURNING id`,
            [irId, IDS.merchants.riverbendGoods, IDS.locations.riverbendDowntown, IDS.users.riverbendEmployee, `seed-rg-mw-red-${i}`]
          )
        ).rows[0].id;
        await tx.query(
          `INSERT INTO bridge_transactions (
             redemption_id, campaign_id, merchant_id, location_id,
             subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
             party_size, customer_type, status, is_historical_baseline, transaction_at
           )
           VALUES ($1, $2, $3, $4, 4800, 800, 4000, 0, 1, 'new', 'completed', true, '2026-05-21T14:20:00-04:00'::timestamptz)`,
          [redId, IDS.campaigns.riverbendMidweek, IDS.merchants.riverbendGoods, IDS.locations.riverbendDowntown]
        );
      }
    }
    await tx.query(`UPDATE bridge_reward_definitions SET issued_count = 12 WHERE id = $1`, [rgReward.id]);
    await tx.query(`UPDATE bridge_campaigns SET committed_exposure_cents = 9600 WHERE id = $1`, [IDS.campaigns.riverbendMidweek]);

    // =========================================================================
    // SCENARIO 6: RIVERBEND GOODS — ZERO TRANSACTIONS YET (6 ISSUED, 0 REDEEMED)
    // =========================================================================
    const rgZeroReward = (
      await tx.query<{ id: string }>(
        `INSERT INTO bridge_reward_definitions (
           campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
           is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
           min_spend_cents, distribution_weight, max_inventory, issued_count, terms_json
         )
         VALUES ($1, $2, 'RGW', '$5 Welcome Basket Credit', 'Save $5 on your first $30+ shop.', 'Welcome', true, 500, 500, 0, 3000, 100, 60, 6, '["Valid on $30+ in-store purchases."]'::jsonb)
         RETURNING id`,
        [IDS.campaigns.riverbendZeroTx, IDS.merchants.riverbendGoods]
      )
    ).rows[0].id;

    for (let i = 0; i < 6; i += 1) {
      const sId = (
        await tx.query<{ id: string }>(
          `INSERT INTO bridge_participation_sessions (campaign_id, merchant_id, session_token_hash, created_at)
           VALUES ($1, $2, $3, '2026-05-22T10:00:00-04:00'::timestamptz) RETURNING id`,
          [IDS.campaigns.riverbendZeroTx, IDS.merchants.riverbendGoods, detHash(`rg-z-s-${i}`)]
        )
      ).rows[0].id;
      await tx.query(
        `INSERT INTO bridge_issued_rewards (
           campaign_id, merchant_id, reward_definition_id, session_id,
           manual_code, public_reference, qr_token_hash, status,
           snapshot_title, snapshot_is_price_discount, snapshot_retail_value_cents,
           snapshot_discount_cents, snapshot_physical_cogs_cents, snapshot_min_spend_cents,
           snapshot_business_timezone, issued_at, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'issued', '$5 Welcome Basket Credit', true, 500, 500, 0, 3000, 'America/Kentucky/Louisville', '2026-05-22T10:00:00-04:00'::timestamptz, '2027-06-30T23:59:00-04:00'::timestamptz)`,
        [IDS.campaigns.riverbendZeroTx, IDS.merchants.riverbendGoods, rgZeroReward, sId, `RGW-Z${500 + i}`, `bt_r_rgw_z_${500 + i}`, detHash(`rg-z-qr-${i}`)]
      );
    }

    // =========================================================================
    // INTERNAL BARATRUST OPERATOR ECONOMICS & DELIVERY TIME LOGS ($499 PACKAGE)
    // =========================================================================
    const econSeeds = [
      { mId: IDS.merchants.lanternLane, cId: IDS.campaigns.lanternWednesday, logs: [
        { cat: 'onboarding', min: 45, note: 'Merchant kickoff call & Wednesday traffic baseline review' },
        { cat: 'configuration', min: 55, note: 'Configured Mystery Lantern rewards, COGS, and 5–9 PM window' },
        { cat: 'design_preview', min: 60, note: 'Brand styling, QR table-tent export, and 1 revision round' },
        { cat: 'qa_launch', min: 40, note: 'Cashier walk-through and end-to-end QR redemption test' },
        { cat: 'reporting', min: 75, note: '4-week ledger reconciliation, BI review, and report approval' },
      ] },
      { mId: IDS.merchants.fairwayPines, cId: IDS.campaigns.fairwayTuesday, logs: [
        { cat: 'onboarding', min: 40, note: 'Clubhouse discovery call' },
        { cat: 'configuration', min: 50, note: 'Guaranteed Bay Pass setup & staff roles' },
        { cat: 'support', min: 45, note: 'Mid-campaign ad-spend and cannibalization check-in' },
        { cat: 'reporting', min: 60, note: 'Underperforming scenario analysis and pause recommendation' },
      ] },
      { mId: IDS.merchants.riverbendGoods, cId: IDS.campaigns.riverbendMidweek, logs: [
        { cat: 'onboarding', min: 35, note: 'Retail shop intake & minimum spend planning' },
        { cat: 'configuration', min: 45, note: 'Guaranteed $8 store pass & QR signage' },
      ] },
    ] as const;

    for (const seed of econSeeds) {
      await tx.query(
        `INSERT INTO bridge_operator_economics (merchant_id, campaign_id, campaign_revenue_cents)
         VALUES ($1, $2, 49900)
         ON CONFLICT (campaign_id) DO NOTHING`,
        [seed.mId, seed.cId]
      );
      for (const l of seed.logs) {
        await tx.query(
          `INSERT INTO bridge_operator_delivery_logs (
             merchant_id, campaign_id, actor_user_id, activity_category, minutes_spent, note
           )
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [seed.mId, seed.cId, adminId, l.cat, l.min, l.note]
        );
      }
    }
  });

  // Create & approve 3 sample immutable reports (one per merchant scenario: profitable, underperforming, insufficient evidence)
  const reportTargets = [
    {
      merchantId: IDS.merchants.lanternLane,
      campaignId: IDS.campaigns.lanternWednesday,
      start: '2026-05-01T00:00:00-04:00',
      end: '2026-05-31T23:59:59-04:00',
      note: 'Four-week Wednesday Mystery historical baseline achieved 40 verified dine-in visits and positive modeled return assuming 60% genuinely additional sales.',
    },
    {
      merchantId: IDS.merchants.fairwayPines,
      campaignId: IDS.campaigns.fairwayTuesday,
      start: '2026-05-01T00:00:00-04:00',
      end: '2026-05-31T23:59:59-04:00',
      note: 'Returning regulars accounted for 80% of classified Tuesday passes while $150 additional ad spend pushed modeled profitability negative. Recommend pausing and redesigning before further spend.',
    },
    {
      merchantId: IDS.merchants.riverbendGoods,
      campaignId: IDS.campaigns.riverbendMidweek,
      start: '2026-05-10T00:00:00-04:00',
      end: '2026-05-31T23:59:59-04:00',
      note: 'Only 3 redemptions recorded so far — insufficient evidence to judge campaign ROI or modify reward terms. Focus on in-store signage and social sharing first.',
    },
  ];

  const approvedSampleReportIds: string[] = [];
  for (const target of reportTargets) {
    const existing = await withBridgeTransaction(adapter, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `SELECT id FROM bridge_campaign_reports WHERE campaign_id = $1 AND status = 'approved' LIMIT 1`,
        [target.campaignId]
      );
      return r.rows[0]?.id ?? null;
    });
    if (existing) {
      approvedSampleReportIds.push(existing);
      continue;
    }
    const draft = await createCampaignReportDraft(adapter, adminId, {
      merchantId: target.merchantId,
      campaignId: target.campaignId,
      reportingPeriodStartIso: target.start,
      reportingPeriodEndIso: target.end,
      operatorCommentary: {
        executiveSummaryNote: target.note,
        preparedByDisplayName: 'BaraTrust Campaign Operations (Fictional Sample)',
      },
      isFictionalTestData: true,
      now: new Date('2026-05-31T20:00:00-04:00'),
    });
    const approved = await approveCampaignReport(adapter, adminId, draft.id, {
      approvedAt: new Date('2026-06-02T14:30:00-04:00'),
      confirmHumanReview: true,
      confirmedReportId: draft.id,
      reviewerDisplayName: 'BaraTrust Demo Review Team (Fictional Sample)',
    });
    approvedSampleReportIds.push(approved.id);
  }

  return {
    merchants: 3,
    campaigns: 8,
    approvedSampleReportIds,
  };
}
