import {
  withBridgeTransaction,
  type BridgeSqlRunner,
  type BridgeTransactionAdapter,
} from '@/db/bridge-pool';
import {
  calculateOperatorCampaignEconomics,
  computeCampaignFinancialSummary,
  computeSameBrowserRepeatRedemptions,
  SAME_BROWSER_REPEAT_CAVEAT_NOTE,
  type FinancialLedgerReversalInput,
  type FinancialLedgerTransactionInput,
  type FinancialModelingAssumptions,
  type FullCampaignFinancialSummary,
  type OperatorInternalEconomicsSummary,
} from '@/lib/bridge/financials';
import {
  aggregateDailyToWeeklyPerformance,
  BRIDGE_WEEK_START_CONVENTION,
  getMerchantLocalCalendarParts,
  resolveLocalDateBoundaryToUtcIso,
  type WeeklyLedgerBucket,
} from '@/lib/bridge/calendar';
import {
  generateDeterministicCampaignAssessment,
  type BiCampaignAssessment,
} from '@/lib/bridge/intelligence';
import {
  resolveCustomerFacingReviewerName,
  type BridgeReportApprovalKind,
} from '@/lib/bridge/report-pdf';

/**
 * BaraTrust Bridge — Real PostgreSQL Ledger Analytics & Operational Aggregator (Phase 3D)
 *
 * Every single metric is computed directly from live PostgreSQL rows (`bridge_*` tables).
 * ZERO hardcoded dashboard totals.
 *
 * Strict Security & Tenant Isolation:
 * - `loadMerchantDashboardAnalytics` ALWAYS scopes every SQL query by `merchant_id = $1`.
 * - NEVER includes BaraTrust internal profitability (`bridge_operator_economics` or
 *   `bridge_operator_delivery_logs`) in merchant-facing payloads!
 */

export interface RewardInventoryExposureRow {
  rewardDefinitionId: string;
  campaignId: string;
  campaignName: string;
  codePrefix: string;
  title: string;
  isPriceDiscount: boolean;
  retailValueCents: number;
  discountCents: number;
  physicalCogsCents: number;
  minSpendCents: number;
  distributionWeight: number;
  maxInventory: number;
  issuedCount: number;
  redeemedCount: number;
  reversedCount: number;
  expiredCount: number;
  cancelledCount: number;
  outstandingEligibleCount: number;
  remainingIssuanceCapacity: number;
  actualPhysicalFulfillmentCostCents: number;
  actualCustomerDiscountCents: number;
  associatedNetPaidRevenueCents: number;
  outstandingPotentialLiabilityCents: number;
  maxRemainingCampaignExposureCents: number;
}

export interface DailyPerformancePoint {
  dateIso: string; // YYYY-MM-DD in merchant local timezone
  weekLabel: string; // ISO-8601 YYYY-Www (Monday-start)
  weekStartIso: string; // YYYY-MM-DD Monday
  weekEndIso: string; // YYYY-MM-DD Sunday
  issuedCount: number;
  redemptionCount: number;
  preDiscountSubtotalCents: number;
  discountCents: number;
  netPaidCents: number;
  physicalCostCents: number;
}

export type WeeklyPerformancePoint = WeeklyLedgerBucket;

export interface TimingBucketSummary {
  label: string;
  weekdayIndex: number;
  hourStart: number;
  redemptionCount: number;
  netPaidCents: number;
}

export interface LoyaltyDashboardSummary {
  loyaltyMode: 'existing_program' | 'baratrust_assisted' | 'none';
  invitations: number;
  accepted: number;
  declined: number;
  existingMembers: number;
  /** Invited guests who were NOT already existing loyalty members (`invitations - existingMembers`). */
  eligibleNonMembers: number;
  /** Accepted / eligibleNonMembers * 100 (`null` when eligibleNonMembers === 0). */
  eligibleEnrollmentRatePercent: number | null;
  /** Accepted / invitations * 100 (`null` when invitations === 0). */
  overallInvitationConversionPercent: number | null;
  /** Backwards-compatible alias for `eligibleEnrollmentRatePercent`. */
  conversionRatePercent: number | null;
  firstTimeVisitorsEnrolled: number;
  returningVisitorsCount: number;
  confirmedSubsequentVisitsCount: number;
  confirmedSubsequentVisitsRevenueCents: number;
  /** False when the campaign runs anonymously without verified identity linkage (distinguishes unavailable tracking from a measured zero). */
  verifiedLinkedRepeatTrackingAvailable?: boolean;
  /** 2nd+ completed redemptions sharing an anonymous browser session within the authorized scope. */
  sameBrowserRepeatRedemptionsCount?: number;
  /** Associated net-paid revenue (cents) for Same-Browser Repeat Redemptions. */
  sameBrowserRepeatRevenueCents?: number;
  /** Count of distinct anonymous browser sessions with >= 1 repeat redemption in scope. */
  sameBrowserRepeatSessionsCount?: number;
  /** Plain-language caveat explaining shared-device, storage, identity, and incrementality limits. */
  sameBrowserRepeatCaveatNote?: string;
  identityLimitationNote: string;
}

/**
 * Pure shared loyalty denominator calculator used across dashboard, BI, PDF reports,
 * and Business Pulse exports.
 */
export function computeLoyaltyConversionMetrics(input: {
  invitations: number;
  accepted: number;
  declined: number;
  existingMembers: number;
}): {
  invitations: number;
  eligibleNonMembers: number;
  eligibleEnrollmentRatePercent: number | null;
  overallInvitationConversionPercent: number | null;
} {
  const accepted = Math.max(0, Math.round(input.accepted));
  const declined = Math.max(0, Math.round(input.declined));
  const existingMembers = Math.max(0, Math.round(input.existingMembers));
  const invitations = Math.max(
    Math.max(0, Math.round(input.invitations)),
    accepted + declined + existingMembers
  );
  const eligibleNonMembers = Math.max(0, invitations - existingMembers);
  const eligibleEnrollmentRatePercent =
    eligibleNonMembers > 0 ? round1((accepted / eligibleNonMembers) * 100) : null;
  const overallInvitationConversionPercent =
    invitations > 0 ? round1((accepted / invitations) * 100) : null;

  return {
    invitations,
    eligibleNonMembers,
    eligibleEnrollmentRatePercent,
    overallInvitationConversionPercent,
  };
}

export interface BusinessPulseHandoffExport {
  schemaVersion: 'baratrust_pulse_handoff_v1';
  exportedAtIso: string;
  readOnlyExportNotice: string;
  merchant: {
    merchantId: string;
    slug: string;
    businessName: string;
    industryLabel: string;
  };
  campaign: {
    campaignId: string;
    slug: string;
    name: string;
    status: string;
    businessObjective: string;
    startsAtIso: string;
    endsAtIso: string;
  };
  pulseContext: {
    originalProblem: string;
    campaignHypothesis: string;
    merchantBaseline: string;
    expectedOutcomes: string;
    verifiedResultsSummary: string;
    lessonsLearned: string;
    recommendedFollowUp: string;
    futureMonitoringOpportunities: string;
  };
  verifiedMetrics: {
    views: number;
    uniqueSessions: number;
    rewardsIssued: number;
    verifiedRedemptions: number;
    redemptionRatePercent: number | null;
    associatedNetPaidRevenueCents: number;
    customerBillDiscountsCents: number;
    recordedPhysicalFulfillmentCostCents: number;
    confirmedSubsequentVisits: number;
    verifiedLinkedRepeatTrackingAvailable?: boolean;
    sameBrowserRepeatRedemptionsCount?: number;
    sameBrowserRepeatRevenueCents?: number;
    loyaltyInvitations: number;
    loyaltyEligibleNonMembers: number;
    loyaltyAccepted: number;
    loyaltyEligibleEnrollmentRatePercent: number | null;
    loyaltyOverallInvitationConversionPercent: number | null;
  };
  modeledBaselineScenarioB: {
    incrementalityPercent: number;
    contributionMarginPercent: number;
    estimatedIncrementalRevenueCents: number;
    estimatedCampaignProfitCents: number;
    estimatedRoiPercent: number | null;
    breakEvenIncrementalityPercent: number | null;
    volumeDependentRequiredVisitsAt60Pct: number | null;
    volumeDependentRequiredVisitsAt100Pct: number | null;
    volumeDependentRequiredVisitsAt30Pct: number | null;
  };
  biVerdict: {
    verdict: string;
    verdictLabel: string;
    recommendedNextActions: string[];
  };
}

export interface MerchantDashboardAnalyticsPayload {
  generatedAtIso: string;
  merchant: {
    id: string;
    slug: string;
    businessName: string;
    industryLabel: string;
    tagline: string;
    primaryColor: string;
    accentColor: string;
    status: string;
  };
  scope: {
    mode: 'single_campaign' | 'merchant_wide';
    campaignId: string | null;
    campaignName: string;
    campaignStatus: string;
    businessObjective: string;
    businessTimezone: string;
    dateFromIso: string | null;
    dateToIso: string | null;
    datasetScope: 'all' | 'historical_baseline_only';
    existingRewardPolicyOnStop: string;
  };
  availableCampaigns: Array<{
    id: string;
    slug: string;
    name: string;
    status: string;
    experienceTemplate: string;
    businessObjective: string;
    startsAtIso: string;
    endsAtIso: string;
  }>;
  funnel: {
    campaignViews: number;
    /** False when view tracking recorded 0 views while sessions/claims exist (display "Unavailable", never an unsupported 0). */
    campaignViewsAvailable: boolean;
    uniqueParticipants: number;
    uniqueParticipantsLimitationNote: string;
    rewardsIssued: number;
    rewardsRedeemed: number;
    rewardsReversed: number;
    rewardsExpired: number;
    rewardsCancelled: number;
    outstandingEligibleRewards: number;
    redemptionRatePercent: number | null;
    completedVisitRatePercent: number | null;
  };
  financials: FullCampaignFinancialSummary;
  inventory: {
    configuredTotalCap: number;
    campaignIssuanceCap: number | null;
    totalIssued: number;
    totalRedeemed: number;
    totalExpired: number;
    totalCancelled: number;
    totalOutstandingEligible: number;
    remainingIssuanceCapacity: number;
    maxPromotionalExposureCents: number;
    committedExposureCents: number;
    outstandingPotentialLiabilityCents: number;
    maxRemainingExposureCents: number;
    budgetWarningThresholdBps: number;
    budgetUtilizationPercent: number | null;
    budgetWarningReached: boolean;
    inventoryExhausted: boolean;
    existingRewardPolicyOnStop: string;
    rewards: RewardInventoryExposureRow[];
  };
  loyalty: LoyaltyDashboardSummary;
  weekStartConvention: string;
  dailyPerformance: DailyPerformancePoint[];
  weeklyPerformance: WeeklyPerformancePoint[];
  timingBuckets: TimingBucketSummary[];
  recentTransactions: Array<{
    id: string;
    campaignName: string;
    manualCode: string;
    rewardTitle: string;
    subtotalCents: number;
    discountCents: number;
    netPaidCents: number;
    physicalCogsCents: number;
    partySize: number;
    customerType: string;
    linkedPriorVisitTxId: string | null;
    status: string;
    needsReview: boolean;
    reviewNote: string | null;
    transactionAtIso: string;
  }>;
  intelligence: BiCampaignAssessment;
  pulseContext: Record<string, string>;
}

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return new Date(val).toISOString();
  return new Date().toISOString();
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function formatLocalDateParts(date: Date, timezone: string) {
  return getMerchantLocalCalendarParts(date, timezone);
}

function formatHourSlot(hour: number): string {
  const bucketStart = Math.floor(hour / 2) * 2;
  const bucketEnd = bucketStart + 2;
  const fmt = (h: number) => {
    const normalized = h % 24;
    const ampm = normalized >= 12 ? 'PM' : 'AM';
    const h12 = normalized % 12 === 0 ? 12 : normalized % 12;
    return `${h12}:00 ${ampm}`;
  };
  return `${fmt(bucketStart)} – ${fmt(bucketEnd)}`;
}

export interface LoadMerchantDashboardOptions {
  merchantId: string;
  locationId?: string | null;
  campaignId?: string | null;
  dateFromIso?: string | null;
  dateToIso?: string | null;
  datasetScope?: 'all' | 'historical_baseline_only';
  assumptionsOverride?: Partial<FinancialModelingAssumptions>;
  now?: Date;
}

/**
 * Checks whether a specific `campaignId` belonging to `merchantId` is accessible under
 * `scopedLocationId`. Returns `'forbidden_location'` if the campaign belongs to another
 * location of the same merchant, `'not_found'` if not found for this merchant, or `'allowed'`.
 */
export async function checkCampaignLocationScope(
  adapter: BridgeTransactionAdapter,
  params: {
    merchantId: string;
    campaignId: string;
    scopedLocationId: string | null;
  }
): Promise<'allowed' | 'forbidden_location' | 'not_found'> {
  return withBridgeTransaction(adapter, async (tx) => {
    const res = await tx.query<{ location_id: string }>(
      `SELECT location_id
         FROM bridge_campaigns
        WHERE id = $1 AND merchant_id = $2
        LIMIT 1`,
      [params.campaignId, params.merchantId]
    );
    const row = res.rows[0];
    if (!row) return 'not_found';
    if (params.scopedLocationId && row.location_id !== params.scopedLocationId) {
      return 'forbidden_location';
    }
    return 'allowed';
  });
}

/**
 * Queries real PostgreSQL tables to compute complete merchant dashboard analytics,
 * inventory/exposure, loyalty metrics, financial scenarios, and deterministic BI.
 *
 * Strictly scoped to `merchantId` — NEVER touches other merchants or operator internal tables.
 */
export async function loadMerchantDashboardAnalytics(
  adapter: BridgeTransactionAdapter,
  options: LoadMerchantDashboardOptions
): Promise<MerchantDashboardAnalyticsPayload | null> {
  const now = options.now ?? new Date();
  const datasetScope = options.datasetScope ?? 'all';

  return withBridgeTransaction(adapter, async (tx) => {
    return loadMerchantDashboardAnalyticsTx(tx, { ...options, now, datasetScope });
  });
}

export async function loadMerchantDashboardAnalyticsTx(
  tx: BridgeSqlRunner,
  options: LoadMerchantDashboardOptions & { now: Date; datasetScope: 'all' | 'historical_baseline_only' }
): Promise<MerchantDashboardAnalyticsPayload | null> {
  const { merchantId, locationId, campaignId, dateFromIso, dateToIso, datasetScope, now } = options;

  const merchantRes = await tx.query<{
    id: string;
    slug: string;
    business_name: string;
    industry_label: string;
    tagline: string;
    primary_color: string;
    accent_color: string;
    status: string;
  }>(
    `SELECT id, slug, business_name, industry_label, tagline, primary_color, accent_color, status
       FROM bridge_merchants
      WHERE id = $1`,
    [merchantId]
  );
  const merchant = merchantRes.rows[0];
  if (!merchant) return null;

  const campaignsRes = await tx.query<{
    id: string;
    slug: string;
    name: string;
    status: string;
    experience_template: string;
    business_objective: string;
    business_timezone: string;
    loyalty_mode: string;
    starts_at: Date | string;
    ends_at: Date | string;
    max_promotional_exposure_cents: number;
    committed_exposure_cents: number;
    campaign_issuance_cap: number | null;
    budget_warning_threshold_bps: number;
    existing_reward_policy_on_stop: string;
    additional_merchant_expenses_cents: number;
    campaign_views_count: number;
    pulse_context_json: Record<string, string> | null;
    service_fee_cents: number | null;
    default_incrementality_bps: number | null;
    default_margin_bps: number | null;
  }>(
    `SELECT c.id, c.slug, c.name, c.status, c.experience_template, c.business_objective,
            c.business_timezone, c.loyalty_mode, c.starts_at, c.ends_at,
            c.max_promotional_exposure_cents, c.committed_exposure_cents,
            c.campaign_issuance_cap, c.budget_warning_threshold_bps,
            c.existing_reward_policy_on_stop, c.additional_merchant_expenses_cents,
            c.campaign_views_count, c.pulse_context_json,
            cfg.service_fee_cents, cfg.default_incrementality_bps, cfg.default_margin_bps
       FROM bridge_campaigns c
       LEFT JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
      WHERE c.merchant_id = $1
        AND ($2::uuid IS NULL OR c.location_id = $2::uuid)
      ORDER BY c.created_at ASC`,
    [merchantId, locationId ?? null]
  );

  const allCampaigns = campaignsRes.rows;
  const scopedCampaigns = campaignId
    ? allCampaigns.filter((c) => c.id === campaignId)
    : allCampaigns;

  if (campaignId && scopedCampaigns.length === 0) {
    return null; // Reject cross-merchant or unknown campaignId cleanly
  }

  const scopedIds = scopedCampaigns.map((c) => c.id);
  const primaryCamp = scopedCampaigns[0] ?? allCampaigns[0] ?? null;
  const businessTimezone = primaryCamp?.business_timezone || 'America/Kentucky/Louisville';

  // Resolve bare YYYY-MM-DD calendar filters in the merchant's IANA business timezone
  // (so evening local transactions align identically with Daily Campaign Performance).
  // Full ISO timestamps (containing 'T') pass through verbatim for exact-instant callers.
  const YMD_ONLY = /^\d{4}-\d{2}-\d{2}$/;
  const resolvedDateFromIso =
    dateFromIso && YMD_ONLY.test(dateFromIso.trim())
      ? resolveLocalDateBoundaryToUtcIso(dateFromIso.trim(), 'start_of_day', businessTimezone)
      : (dateFromIso ?? null);
  const resolvedDateToIso =
    dateToIso && YMD_ONLY.test(dateToIso.trim())
      ? new Date(
          Date.parse(
            resolveLocalDateBoundaryToUtcIso(dateToIso.trim(), 'end_of_day', businessTimezone)
          ) + 999
        ).toISOString()
      : (dateToIso ?? null);

  // Fetch reward definitions
  const rewardDefsRes =
    scopedIds.length > 0
      ? await tx.query<{
          id: string;
          campaign_id: string;
          campaign_name: string;
          code_prefix: string;
          title: string;
          is_price_discount: boolean;
          retail_value_cents: number;
          discount_cents: number;
          physical_cogs_cents: number;
          min_spend_cents: number;
          distribution_weight: number;
          max_inventory: number;
          issued_count: number;
        }>(
          `SELECT rd.id, rd.campaign_id, c.name AS campaign_name, rd.code_prefix, rd.title,
                  rd.is_price_discount, rd.retail_value_cents, rd.discount_cents,
                  rd.physical_cogs_cents, rd.min_spend_cents, rd.distribution_weight,
                  rd.max_inventory, rd.issued_count
             FROM bridge_reward_definitions rd
             JOIN bridge_campaigns c ON c.id = rd.campaign_id AND c.merchant_id = rd.merchant_id
            WHERE rd.merchant_id = $1 AND rd.campaign_id = ANY($2::uuid[])
            ORDER BY rd.created_at ASC`,
          [merchantId, scopedIds]
        )
      : { rows: [] };

  // Fetch participation sessions (filtered by date range when provided)
  const sessionsRes =
    scopedIds.length > 0
      ? await tx.query<{ id: string; campaign_id: string; created_at: Date | string }>(
          `SELECT id, campaign_id, created_at
             FROM bridge_participation_sessions
            WHERE merchant_id = $1
              AND campaign_id = ANY($2::uuid[])
              AND ($3::timestamptz IS NULL OR created_at >= $3::timestamptz)
              AND ($4::timestamptz IS NULL OR created_at <= $4::timestamptz)`,
          [merchantId, scopedIds, resolvedDateFromIso, resolvedDateToIso]
        )
      : { rows: [] };

  // Fetch issued rewards (with linked transaction status so date-filtered views never count
  // later-voided/refunded passes as active redemptions, and session_id for returning-session accuracy)
  const issuedRes =
    scopedIds.length > 0
      ? await tx.query<{
          id: string;
          campaign_id: string;
          session_id: string | null;
          reward_definition_id: string;
          status: 'issued' | 'redeemed' | 'expired' | 'cancelled';
          linked_tx_status: 'completed' | 'voided' | 'refunded' | null;
          snapshot_is_price_discount: boolean;
          snapshot_discount_cents: number;
          snapshot_physical_cogs_cents: number;
          issued_at: Date | string;
          expires_at: Date | string;
        }>(
          `SELECT ir.id, ir.campaign_id, ir.session_id, ir.reward_definition_id, ir.status,
                  t.status AS linked_tx_status,
                  ir.snapshot_is_price_discount, ir.snapshot_discount_cents,
                  ir.snapshot_physical_cogs_cents, ir.issued_at, ir.expires_at
             FROM bridge_issued_rewards ir
             LEFT JOIN bridge_redemptions r ON r.issued_reward_id = ir.id AND r.merchant_id = ir.merchant_id
             LEFT JOIN bridge_transactions t ON t.redemption_id = r.id AND t.merchant_id = ir.merchant_id
            WHERE ir.merchant_id = $1
              AND ir.campaign_id = ANY($2::uuid[])
              AND ($3::timestamptz IS NULL OR ir.issued_at >= $3::timestamptz)
              AND ($4::timestamptz IS NULL OR ir.issued_at <= $4::timestamptz)`,
          [merchantId, scopedIds, resolvedDateFromIso, resolvedDateToIso]
        )
      : { rows: [] };

  // Fetch transactions
  const txRes =
    scopedIds.length > 0
      ? await tx.query<{
          id: string;
          campaign_id: string;
          campaign_name: string;
          issued_reward_id: string;
          session_id: string | null;
          reward_definition_id: string;
          manual_code: string;
          reward_title: string;
          subtotal_cents: number;
          discount_cents: number;
          net_paid_cents: number;
          physical_cogs_cents: number;
          party_size: number;
          customer_type: 'new' | 'returning' | 'unknown';
          linked_prior_visit_tx_id: string | null;
          status: 'completed' | 'voided' | 'refunded';
          needs_review: boolean;
          review_note: string | null;
          is_historical_baseline: boolean;
          transaction_at: Date | string;
        }>(
          `SELECT t.id, t.campaign_id, c.name AS campaign_name,
                  r.issued_reward_id, ir.session_id, ir.reward_definition_id, ir.manual_code,
                  COALESCE(rd.title, ir.snapshot_title) AS reward_title,
                  t.subtotal_cents, t.discount_cents, t.net_paid_cents, t.physical_cogs_cents,
                  t.party_size, t.customer_type, t.linked_prior_visit_tx_id,
                  t.status, t.needs_review, t.review_note, t.is_historical_baseline,
                  t.transaction_at
             FROM bridge_transactions t
             JOIN bridge_campaigns c ON c.id = t.campaign_id AND c.merchant_id = t.merchant_id
             JOIN bridge_redemptions r ON r.id = t.redemption_id AND r.merchant_id = t.merchant_id
             JOIN bridge_issued_rewards ir ON ir.id = r.issued_reward_id AND ir.merchant_id = t.merchant_id
             LEFT JOIN bridge_reward_definitions rd ON rd.id = ir.reward_definition_id AND rd.merchant_id = ir.merchant_id
            WHERE t.merchant_id = $1
              AND t.campaign_id = ANY($2::uuid[])
              AND ($3::timestamptz IS NULL OR t.transaction_at >= $3::timestamptz)
              AND ($4::timestamptz IS NULL OR t.transaction_at <= $4::timestamptz)
              AND ($5::boolean = false OR t.is_historical_baseline = true)
            ORDER BY t.transaction_at DESC`,
          [
            merchantId,
            scopedIds,
            resolvedDateFromIso,
            resolvedDateToIso,
            datasetScope === 'historical_baseline_only',
          ]
        )
      : { rows: [] };

  // For date-filtered reporting, identify sessions with a qualifying completed redemption
  // strictly BEFORE `resolvedDateFromIso` within the exact same authorized merchant/location/campaign/dataset scope.
  const priorCompletedSessionsRes =
    scopedIds.length > 0 && resolvedDateFromIso
      ? await tx.query<{ session_id: string }>(
          `SELECT DISTINCT ir.session_id
             FROM bridge_transactions t
             JOIN bridge_redemptions r ON r.id = t.redemption_id AND r.merchant_id = t.merchant_id
             JOIN bridge_issued_rewards ir ON ir.id = r.issued_reward_id AND ir.merchant_id = t.merchant_id
            WHERE t.merchant_id = $1
              AND t.campaign_id = ANY($2::uuid[])
              AND t.status = 'completed'
              AND t.transaction_at < $3::timestamptz
              AND ($4::boolean = false OR t.is_historical_baseline = true)`,
          [merchantId, scopedIds, resolvedDateFromIso, datasetScope === 'historical_baseline_only']
        )
      : { rows: [] };

  const sameBrowserRepeats = computeSameBrowserRepeatRedemptions({
    transactions: txRes.rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      status: r.status,
      subtotalCents: Number(r.subtotal_cents),
      discountCents: Number(r.discount_cents),
      netPaidCents: Number(r.net_paid_cents),
      transactionAtIso: toIso(r.transaction_at),
    })),
    priorCompletedSessionIds: priorCompletedSessionsRes.rows.map((r) => r.session_id),
  });

  // Fetch reversals for those transactions
  const txIds = txRes.rows.map((r) => r.id);
  const revRes =
    txIds.length > 0
      ? await tx.query<{
          transaction_id: string;
          reversal_type: 'void_recoverable' | 'refund_cogs_incurred';
          recovered_cogs_cents: number;
          incurred_cogs_cents: number;
        }>(
          `SELECT transaction_id, reversal_type, recovered_cogs_cents, incurred_cogs_cents
             FROM bridge_transaction_reversals
            WHERE merchant_id = $1 AND transaction_id = ANY($2::uuid[])`,
          [merchantId, txIds]
        )
      : { rows: [] };

  // Fetch loyalty events
  const loyaltyRes =
    scopedIds.length > 0
      ? await tx.query<{
          event_status: 'invited' | 'accepted' | 'declined' | 'existing_member';
          is_first_time_visitor: boolean;
        }>(
          `SELECT event_status, is_first_time_visitor
             FROM bridge_loyalty_events
            WHERE merchant_id = $1
              AND campaign_id = ANY($2::uuid[])
              AND ($3::timestamptz IS NULL OR created_at >= $3::timestamptz)
              AND ($4::timestamptz IS NULL OR created_at <= $4::timestamptz)`,
          [merchantId, scopedIds, resolvedDateFromIso, resolvedDateToIso]
        )
      : { rows: [] };

  // Aggregate financial summary via shared engine
  const ledgerTxInputs: FinancialLedgerTransactionInput[] = txRes.rows.map((r) => ({
    id: r.id,
    subtotalCents: Number(r.subtotal_cents),
    discountCents: Number(r.discount_cents),
    netPaidCents: Number(r.net_paid_cents),
    physicalCogsCents: Number(r.physical_cogs_cents),
    status: r.status,
    partySize: Number(r.party_size),
    customerType: r.customer_type,
    linkedPriorVisitTxId: r.linked_prior_visit_tx_id,
  }));

  const ledgerRevInputs: FinancialLedgerReversalInput[] = revRes.rows.map((r) => ({
    transactionId: r.transaction_id,
    reversalType: r.reversal_type,
    recoveredCogsCents: Number(r.recovered_cogs_cents),
    incurredCogsCents: Number(r.incurred_cogs_cents),
  }));

  const defaultFeeCents = scopedCampaigns.reduce(
    (sum, c) => sum + Number(c.service_fee_cents ?? 49900),
    0
  );
  const defaultAdditionalExpensesCents = scopedCampaigns.reduce(
    (sum, c) => sum + Number(c.additional_merchant_expenses_cents ?? 0),
    0
  );
  const defaultIncBps = Number(primaryCamp?.default_incrementality_bps ?? 6000);
  const defaultMarginBps = Number(primaryCamp?.default_margin_bps ?? 6500);

  const assumptions: FinancialModelingAssumptions = {
    incrementalityBps: options.assumptionsOverride?.incrementalityBps ?? defaultIncBps,
    contributionMarginBps: options.assumptionsOverride?.contributionMarginBps ?? defaultMarginBps,
    campaignFeeCents: options.assumptionsOverride?.campaignFeeCents ?? defaultFeeCents,
    additionalMerchantExpensesCents:
      options.assumptionsOverride?.additionalMerchantExpensesCents ??
      defaultAdditionalExpensesCents,
    overridePhysicalFulfillmentCostCents:
      options.assumptionsOverride?.overridePhysicalFulfillmentCostCents ?? null,
  };

  const financials = computeCampaignFinancialSummary({
    transactions: ledgerTxInputs,
    reversals: ledgerRevInputs,
    assumptions,
  });

  // Inventory & Reward Breakdown
  const reversalByTxId = new Map(revRes.rows.map((r) => [r.transaction_id, r]));
  const txStatusByIssuedRewardId = new Map(txRes.rows.map((t) => [t.issued_reward_id, t.status]));
  const rewardStatsMap = new Map<
    string,
    {
      issued: number;
      redeemed: number;
      reversed: number;
      expired: number;
      cancelled: number;
      outstandingEligible: number;
      outstandingLiabilityCents: number;
      actualPhysicalCostCents: number;
      actualDiscountCents: number;
      associatedNetPaidCents: number;
    }
  >();

  for (const rd of rewardDefsRes.rows) {
    rewardStatsMap.set(rd.id, {
      issued: 0,
      redeemed: 0,
      reversed: 0,
      expired: 0,
      cancelled: 0,
      outstandingEligible: 0,
      outstandingLiabilityCents: 0,
      actualPhysicalCostCents: 0,
      actualDiscountCents: 0,
      associatedNetPaidCents: 0,
    });
  }

  let totalRedeemedRewards = 0;
  let totalReversedRewards = 0;
  let totalExpiredRewards = 0;
  let totalCancelledRewards = 0;
  let totalOutstandingEligible = 0;
  let totalOutstandingLiabilityCents = 0;

  // Daily & ISO-8601 weekly performance map (merchant local IANA timezone)
  const dailyMap = new Map<string, DailyPerformancePoint>();
  const ensureDay = (date: Date) => {
    const { dateIso, weekLabel, weekStartIso, weekEndIso } = formatLocalDateParts(
      date,
      businessTimezone
    );
    let entry = dailyMap.get(dateIso);
    if (!entry) {
      entry = {
        dateIso,
        weekLabel,
        weekStartIso,
        weekEndIso,
        issuedCount: 0,
        redemptionCount: 0,
        preDiscountSubtotalCents: 0,
        discountCents: 0,
        netPaidCents: 0,
        physicalCostCents: 0,
      };
      dailyMap.set(dateIso, entry);
    }
    return entry;
  };

  for (const ir of issuedRes.rows) {
    const stat = rewardStatsMap.get(ir.reward_definition_id);
    const issuedDate = new Date(toIso(ir.issued_at));
    ensureDay(issuedDate).issuedCount += 1;

    const isExpiredByClock = new Date(toIso(ir.expires_at)).getTime() <= now.getTime();
    const unitPromoCost = ir.snapshot_is_price_discount
      ? Number(ir.snapshot_discount_cents)
      : Number(ir.snapshot_physical_cogs_cents);

    if (stat) stat.issued += 1;

    if (ir.status === 'redeemed') {
      const linkedTxStatus = ir.linked_tx_status ?? txStatusByIssuedRewardId.get(ir.id);
      if (linkedTxStatus === 'voided' || linkedTxStatus === 'refunded') {
        // Voided/refunded redemptions remain audited in rewardsReversed, NOT active redeemed counts (DEF-003 / AUD-006)
        totalReversedRewards += 1;
        if (stat) stat.reversed += 1;
      } else {
        totalRedeemedRewards += 1;
        if (stat) stat.redeemed += 1;
      }
    } else if (ir.status === 'cancelled') {
      totalCancelledRewards += 1;
      if (stat) stat.cancelled += 1;
    } else if (ir.status === 'expired' || isExpiredByClock) {
      totalExpiredRewards += 1;
      if (stat) stat.expired += 1;
    } else {
      totalOutstandingEligible += 1;
      totalOutstandingLiabilityCents += unitPromoCost;
      if (stat) {
        stat.outstandingEligible += 1;
        stat.outstandingLiabilityCents += unitPromoCost;
      }
    }
  }

  const timingMap = new Map<string, TimingBucketSummary>();
  for (const t of txRes.rows) {
    const stat = rewardStatsMap.get(t.reward_definition_id);
    const txDate = new Date(toIso(t.transaction_at));

    if (t.status === 'completed') {
      const dayEntry = ensureDay(txDate);
      dayEntry.redemptionCount += 1;
      dayEntry.preDiscountSubtotalCents += Number(t.subtotal_cents);
      dayEntry.discountCents += Number(t.discount_cents);
      dayEntry.netPaidCents += Number(t.net_paid_cents);
      dayEntry.physicalCostCents += Number(t.physical_cogs_cents);

      if (stat) {
        stat.actualPhysicalCostCents += Number(t.physical_cogs_cents);
        stat.actualDiscountCents += Number(t.discount_cents);
        stat.associatedNetPaidCents += Number(t.net_paid_cents);
      }

      const { weekdayIndex, hour } = formatLocalDateParts(txDate, businessTimezone);
      const slot = formatHourSlot(hour);
      const bucketKey = `${weekdayIndex}-${Math.floor(hour / 2) * 2}`;
      const existing = timingMap.get(bucketKey);
      if (existing) {
        existing.redemptionCount += 1;
        existing.netPaidCents += Number(t.net_paid_cents);
      } else {
        timingMap.set(bucketKey, {
          label: `${WEEKDAY_SHORT[weekdayIndex]} ${slot}`,
          weekdayIndex,
          hourStart: Math.floor(hour / 2) * 2,
          redemptionCount: 1,
          netPaidCents: Number(t.net_paid_cents),
        });
      }
    } else if (t.status === 'refunded') {
      const rev = reversalByTxId.get(t.id);
      if (rev && rev.reversal_type === 'refund_cogs_incurred') {
        const incurred = Number(rev.incurred_cogs_cents);
        ensureDay(txDate).physicalCostCents += incurred;
        if (stat) stat.actualPhysicalCostCents += incurred;
      }
    }
  }

  let configuredTotalCap = 0;
  let totalRemainingIssuanceCapacity = 0;
  let maxRemainingExposureFromRewardsCents = 0;

  const rewardRows: RewardInventoryExposureRow[] = rewardDefsRes.rows.map((rd) => {
    const stat = rewardStatsMap.get(rd.id)!;
    const maxInv = Number(rd.max_inventory);
    const dbIssuedCount = Number(rd.issued_count);
    const remainingCap = Math.max(0, maxInv - dbIssuedCount);
    const unitPromoCost = rd.is_price_discount
      ? Number(rd.discount_cents)
      : Number(rd.physical_cogs_cents);
    const maxRemExposure = remainingCap * unitPromoCost + stat.outstandingLiabilityCents;

    configuredTotalCap += maxInv;
    totalRemainingIssuanceCapacity += remainingCap;
    maxRemainingExposureFromRewardsCents += maxRemExposure;

    return {
      rewardDefinitionId: rd.id,
      campaignId: rd.campaign_id,
      campaignName: rd.campaign_name,
      codePrefix: rd.code_prefix,
      title: rd.title,
      isPriceDiscount: Boolean(rd.is_price_discount),
      retailValueCents: Number(rd.retail_value_cents),
      discountCents: Number(rd.discount_cents),
      physicalCogsCents: Number(rd.physical_cogs_cents),
      minSpendCents: Number(rd.min_spend_cents),
      distributionWeight: Number(rd.distribution_weight),
      maxInventory: maxInv,
      issuedCount: stat.issued,
      redeemedCount: stat.redeemed,
      reversedCount: stat.reversed,
      expiredCount: stat.expired,
      cancelledCount: stat.cancelled,
      outstandingEligibleCount: stat.outstandingEligible,
      remainingIssuanceCapacity: remainingCap,
      actualPhysicalFulfillmentCostCents: stat.actualPhysicalCostCents,
      actualCustomerDiscountCents: stat.actualDiscountCents,
      associatedNetPaidRevenueCents: stat.associatedNetPaidCents,
      outstandingPotentialLiabilityCents: stat.outstandingLiabilityCents,
      maxRemainingCampaignExposureCents: maxRemExposure,
    };
  });

  // Campaign-level cap & budget exposure
  const maxPromotionalExposureCents = scopedCampaigns.reduce(
    (sum, c) => sum + Number(c.max_promotional_exposure_cents ?? 0),
    0
  );
  const committedExposureCents = scopedCampaigns.reduce(
    (sum, c) => sum + Number(c.committed_exposure_cents ?? 0),
    0
  );
  const budgetWarningThresholdBps = Number(primaryCamp?.budget_warning_threshold_bps ?? 8000);
  const budgetUtilizationPercent =
    maxPromotionalExposureCents > 0
      ? round1((committedExposureCents / maxPromotionalExposureCents) * 100)
      : null;
  const budgetWarningReached =
    maxPromotionalExposureCents > 0 &&
    committedExposureCents * 10000 >= maxPromotionalExposureCents * budgetWarningThresholdBps;

  const campaignIssuanceCap =
    scopedCampaigns.length === 1 ? primaryCamp?.campaign_issuance_cap ?? null : null;
  const lifetimeDbIssuedCount = Math.max(
    issuedRes.rows.length,
    rewardDefsRes.rows.reduce((sum, rd) => sum + Number(rd.issued_count), 0)
  );
  const effectiveRemainingCapacity =
    campaignIssuanceCap !== null
      ? Math.max(
          0,
          Math.min(totalRemainingIssuanceCapacity, campaignIssuanceCap - lifetimeDbIssuedCount)
        )
      : totalRemainingIssuanceCapacity;
  const inventoryExhausted =
    rewardDefsRes.rows.length > 0 &&
    (effectiveRemainingCapacity === 0 ||
      (maxPromotionalExposureCents > 0 && committedExposureCents >= maxPromotionalExposureCents));

  // Loyalty aggregation (NEVER counts first-time loyalty enrollees as returning visitors!)
  let loyaltyInvited = 0;
  let loyaltyAccepted = 0;
  let loyaltyDeclined = 0;
  let loyaltyExisting = 0;
  let firstTimeVisitorsEnrolled = 0;

  for (const le of loyaltyRes.rows) {
    if (le.event_status === 'invited') {
      loyaltyInvited += 1;
    } else if (le.event_status === 'accepted') {
      loyaltyAccepted += 1;
      if (le.is_first_time_visitor) firstTimeVisitorsEnrolled += 1;
    } else if (le.event_status === 'declined') {
      loyaltyDeclined += 1;
    } else if (le.event_status === 'existing_member') {
      loyaltyExisting += 1;
    }
  }
  const loyaltyCalc = computeLoyaltyConversionMetrics({
    invitations: loyaltyInvited,
    accepted: loyaltyAccepted,
    declined: loyaltyDeclined,
    existingMembers: loyaltyExisting,
  });

  const loyaltyMode = (primaryCamp?.loyalty_mode ?? 'none') as LoyaltyDashboardSummary['loyaltyMode'];
  const verifiedLinkedRepeatTrackingAvailable =
    loyaltyMode !== 'none' || financials.recorded.confirmedSubsequentVisitCount > 0;

  const loyaltySummary: LoyaltyDashboardSummary = {
    loyaltyMode,
    invitations: loyaltyCalc.invitations,
    accepted: loyaltyAccepted,
    declined: loyaltyDeclined,
    existingMembers: loyaltyExisting,
    eligibleNonMembers: loyaltyCalc.eligibleNonMembers,
    eligibleEnrollmentRatePercent: loyaltyCalc.eligibleEnrollmentRatePercent,
    overallInvitationConversionPercent: loyaltyCalc.overallInvitationConversionPercent,
    conversionRatePercent: loyaltyCalc.eligibleEnrollmentRatePercent,
    firstTimeVisitorsEnrolled,
    returningVisitorsCount: financials.recorded.returningCustomerCount,
    confirmedSubsequentVisitsCount: financials.recorded.confirmedSubsequentVisitCount,
    confirmedSubsequentVisitsRevenueCents: financials.recorded.confirmedSubsequentVisitRevenueCents,
    verifiedLinkedRepeatTrackingAvailable,
    sameBrowserRepeatRedemptionsCount: sameBrowserRepeats.sameBrowserRepeatRedemptionsCount,
    sameBrowserRepeatRevenueCents: sameBrowserRepeats.sameBrowserRepeatRevenueCents,
    sameBrowserRepeatSessionsCount: sameBrowserRepeats.sameBrowserRepeatSessionsCount,
    sameBrowserRepeatCaveatNote: SAME_BROWSER_REPEAT_CAVEAT_NOTE,
    identityLimitationNote:
      'Anonymous guest participation cannot guarantee cross-device identity continuity. First-time loyalty enrollments are never counted as returning visits; verified linked repeat visits require explicit prior-visit or identity linkage, while Same-Browser Repeat Redemptions measures anonymous repeat browser activity separately.',
  };

  const totalViews = scopedCampaigns.reduce(
    (sum, c) => sum + Number(c.campaign_views_count ?? 0),
    0
  );
  const totalIssuedCount = issuedRes.rows.length;
  const redemptionRatePercent =
    totalIssuedCount > 0 ? round1((totalRedeemedRewards / totalIssuedCount) * 100) : null;

  const dailyPerformance = Array.from(dailyMap.values()).sort((a, b) =>
    a.dateIso.localeCompare(b.dateIso)
  );
  const weeklyPerformance = aggregateDailyToWeeklyPerformance(dailyPerformance);
  const timingBuckets = Array.from(timingMap.values()).sort(
    (a, b) => a.weekdayIndex - b.weekdayIndex || a.hourStart - b.hourStart
  );

  // Unique active browser sessions in scope: union of sessions created in window plus
  // any returning sessions that issued or redeemed rewards inside the filtered window (AUD-006).
  const activeSessionIds = new Set<string>();
  for (const s of sessionsRes.rows) activeSessionIds.add(s.id);
  for (const ir of issuedRes.rows) {
    if (ir.session_id) activeSessionIds.add(ir.session_id);
  }
  for (const t of txRes.rows) {
    if (t.session_id) activeSessionIds.add(t.session_id);
  }
  const uniqueActiveParticipantsCount = activeSessionIds.size;

  const campaignViewsAvailable =
    totalViews > 0 || (uniqueActiveParticipantsCount === 0 && totalIssuedCount === 0);
  const completedVisitRatePercent =
    totalIssuedCount > 0
      ? Math.round((financials.recorded.completedTransactionCount / totalIssuedCount) * 1000) / 10
      : null;

  // Run Deterministic Business Intelligence Engine on verified ledger results
  const intelligence = generateDeterministicCampaignAssessment(
    {
      campaignName:
        scopedCampaigns.length === 1 && primaryCamp
          ? primaryCamp.name
          : `${merchant.business_name} (All Campaigns)`,
      merchantName: merchant.business_name,
      campaignStatus:
        scopedCampaigns.length === 1 && primaryCamp ? primaryCamp.status : 'multi_campaign',
      businessObjective: primaryCamp?.business_objective ?? 'increase_slow_period_traffic',
      viewsCount: campaignViewsAvailable ? totalViews : null,
      uniqueParticipants: uniqueActiveParticipantsCount,
      rewardsIssued: totalIssuedCount,
      rewardsRedeemed: totalRedeemedRewards,
      rewardsExpired: totalExpiredRewards,
      rewardsCancelled: totalCancelledRewards,
      outstandingEligibleRewards: totalOutstandingEligible,
      remainingIssuanceCapacity: effectiveRemainingCapacity,
      maxRemainingExposureCents: maxRemainingExposureFromRewardsCents,
      budgetWarningReached,
      financials,
      rewards: rewardRows.map((r) => ({
        rewardDefinitionId: r.rewardDefinitionId,
        title: r.title,
        isPriceDiscount: r.isPriceDiscount,
        maxInventory: r.maxInventory,
        issuedCount: r.issuedCount,
        redeemedCount: r.redeemedCount,
        remainingInventory: r.remainingIssuanceCapacity,
        actualPhysicalCostCents: r.actualPhysicalFulfillmentCostCents,
        actualDiscountCents: r.actualCustomerDiscountCents,
        associatedNetPaidCents: r.associatedNetPaidRevenueCents,
        minSpendCents: r.minSpendCents,
      })),
      timingBuckets: timingBuckets.map((b) => ({
        label: b.label,
        redemptionCount: b.redemptionCount,
        netPaidCents: b.netPaidCents,
      })),
      loyalty: {
        loyaltyMode: loyaltySummary.loyaltyMode,
        invitations: loyaltySummary.invitations,
        accepted: loyaltySummary.accepted,
        declined: loyaltySummary.declined,
        existingMembers: loyaltySummary.existingMembers,
        eligibleNonMembers: loyaltySummary.eligibleNonMembers,
        eligibleEnrollmentRatePercent: loyaltySummary.eligibleEnrollmentRatePercent,
        overallInvitationConversionPercent: loyaltySummary.overallInvitationConversionPercent,
        conversionRatePercent: loyaltySummary.eligibleEnrollmentRatePercent,
        verifiedLinkedRepeatTrackingAvailable: loyaltySummary.verifiedLinkedRepeatTrackingAvailable,
        sameBrowserRepeatRedemptionsCount: loyaltySummary.sameBrowserRepeatRedemptionsCount,
        sameBrowserRepeatRevenueCents: loyaltySummary.sameBrowserRepeatRevenueCents,
        sameBrowserRepeatSessionsCount: loyaltySummary.sameBrowserRepeatSessionsCount,
      },
    },
    now
  );

  return {
    generatedAtIso: now.toISOString(),
    merchant: {
      id: merchant.id,
      slug: merchant.slug,
      businessName: merchant.business_name,
      industryLabel: merchant.industry_label,
      tagline: merchant.tagline,
      primaryColor: merchant.primary_color,
      accentColor: merchant.accent_color,
      status: merchant.status,
    },
    scope: {
      mode: campaignId ? 'single_campaign' : 'merchant_wide',
      campaignId: campaignId ?? null,
      campaignName:
        campaignId && primaryCamp ? primaryCamp.name : `${merchant.business_name} — All Campaigns`,
      campaignStatus: campaignId && primaryCamp ? primaryCamp.status : 'merchant_summary',
      businessObjective: primaryCamp?.business_objective ?? 'increase_slow_period_traffic',
      businessTimezone,
      dateFromIso: dateFromIso ?? null,
      dateToIso: dateToIso ?? null,
      datasetScope,
      existingRewardPolicyOnStop:
        primaryCamp?.existing_reward_policy_on_stop ?? 'honor_issued_valid',
    },
    availableCampaigns: allCampaigns.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      status: c.status,
      experienceTemplate: c.experience_template,
      businessObjective: c.business_objective,
      startsAtIso: toIso(c.starts_at),
      endsAtIso: toIso(c.ends_at),
    })),
    funnel: {
      campaignViews: totalViews,
      campaignViewsAvailable,
      uniqueParticipants: uniqueActiveParticipantsCount,
      uniqueParticipantsLimitationNote:
        'Estimated from distinct anonymous browser sessions; clearing browser storage, private browsing, or switching devices may create additional sessions.',
      rewardsIssued: totalIssuedCount,
      rewardsRedeemed: totalRedeemedRewards,
      rewardsReversed: totalReversedRewards,
      rewardsExpired: totalExpiredRewards,
      rewardsCancelled: totalCancelledRewards,
      outstandingEligibleRewards: totalOutstandingEligible,
      redemptionRatePercent,
      completedVisitRatePercent,
    },
    financials,
    inventory: {
      configuredTotalCap,
      campaignIssuanceCap,
      totalIssued: totalIssuedCount,
      totalRedeemed: totalRedeemedRewards,
      totalExpired: totalExpiredRewards,
      totalCancelled: totalCancelledRewards,
      totalOutstandingEligible,
      remainingIssuanceCapacity: effectiveRemainingCapacity,
      maxPromotionalExposureCents,
      committedExposureCents,
      outstandingPotentialLiabilityCents: totalOutstandingLiabilityCents,
      maxRemainingExposureCents: maxRemainingExposureFromRewardsCents,
      budgetWarningThresholdBps,
      budgetUtilizationPercent,
      budgetWarningReached,
      inventoryExhausted,
      existingRewardPolicyOnStop:
        primaryCamp?.existing_reward_policy_on_stop ?? 'honor_issued_valid',
      rewards: rewardRows,
    },
    loyalty: loyaltySummary,
    weekStartConvention: BRIDGE_WEEK_START_CONVENTION,
    dailyPerformance,
    weeklyPerformance,
    timingBuckets,
    recentTransactions: txRes.rows.slice(0, 50).map((t) => ({
      id: t.id,
      campaignName: t.campaign_name,
      manualCode: t.manual_code,
      rewardTitle: t.reward_title,
      subtotalCents: Number(t.subtotal_cents),
      discountCents: Number(t.discount_cents),
      netPaidCents: Number(t.net_paid_cents),
      physicalCogsCents: Number(t.physical_cogs_cents),
      partySize: Number(t.party_size),
      customerType: t.customer_type,
      linkedPriorVisitTxId: t.linked_prior_visit_tx_id,
      status: t.status,
      needsReview: Boolean(t.needs_review),
      reviewNote: t.review_note,
      transactionAtIso: toIso(t.transaction_at),
    })),
    intelligence,
    pulseContext: (primaryCamp?.pulse_context_json as Record<string, string>) ?? {},
  };
}

/**
 * Builds the read-only structured Business Pulse & Hunter handoff export JSON (Section 11).
 * NEVER writes to Business Pulse or Hunter.
 */
export function buildBusinessPulseHandoffExport(
  dashboard: MerchantDashboardAnalyticsPayload
): BusinessPulseHandoffExport {
  const camp = dashboard.availableCampaigns.find((c) => c.id === dashboard.scope.campaignId) ??
    dashboard.availableCampaigns[0] ?? {
      id: dashboard.scope.campaignId ?? 'merchant-wide',
      slug: 'summary',
      name: dashboard.scope.campaignName,
      status: dashboard.scope.campaignStatus,
      businessObjective: dashboard.scope.businessObjective,
      startsAtIso: dashboard.generatedAtIso,
      endsAtIso: dashboard.generatedAtIso,
    };

  const ctx = dashboard.pulseContext;
  const scenB = dashboard.financials.scenarios.scenarioB;

  return {
    schemaVersion: 'baratrust_pulse_handoff_v1',
    exportedAtIso: new Date().toISOString(),
    readOnlyExportNotice:
      'Read-only structured export prepared for future Business Pulse / Hunter review. No live cross-application write has occurred.',
    merchant: {
      merchantId: dashboard.merchant.id,
      slug: dashboard.merchant.slug,
      businessName: dashboard.merchant.businessName,
      industryLabel: dashboard.merchant.industryLabel,
    },
    campaign: {
      campaignId: camp.id,
      slug: camp.slug,
      name: camp.name,
      status: camp.status,
      businessObjective: camp.businessObjective,
      startsAtIso: camp.startsAtIso,
      endsAtIso: camp.endsAtIso,
    },
    pulseContext: {
      originalProblem: ctx.originalProblem || '',
      campaignHypothesis: ctx.campaignHypothesis || '',
      merchantBaseline: ctx.merchantBaseline || '',
      expectedOutcomes: ctx.expectedOutcomes || '',
      verifiedResultsSummary: ctx.verifiedResultsSummary || dashboard.intelligence.verdictSummary,
      lessonsLearned: ctx.lessonsLearned || '',
      recommendedFollowUp:
        ctx.recommendedFollowUp || dashboard.intelligence.recommendedNextActions.join(' '),
      futureMonitoringOpportunities: ctx.futureMonitoringOpportunities || '',
    },
    verifiedMetrics: {
      views: dashboard.funnel.campaignViews,
      uniqueSessions: dashboard.funnel.uniqueParticipants,
      rewardsIssued: dashboard.funnel.rewardsIssued,
      verifiedRedemptions: dashboard.funnel.rewardsRedeemed,
      redemptionRatePercent: dashboard.funnel.redemptionRatePercent,
      associatedNetPaidRevenueCents: dashboard.financials.recorded.associatedTransactionRevenueCents,
      customerBillDiscountsCents: dashboard.financials.recorded.customerBillDiscountsCents,
      recordedPhysicalFulfillmentCostCents:
        dashboard.financials.recorded.recordedPhysicalFulfillmentCostCents,
      confirmedSubsequentVisits: dashboard.loyalty.confirmedSubsequentVisitsCount,
      verifiedLinkedRepeatTrackingAvailable:
        dashboard.loyalty.verifiedLinkedRepeatTrackingAvailable ??
        (dashboard.loyalty.loyaltyMode !== 'none' ||
          dashboard.loyalty.confirmedSubsequentVisitsCount > 0),
      sameBrowserRepeatRedemptionsCount:
        dashboard.loyalty.sameBrowserRepeatRedemptionsCount ?? 0,
      sameBrowserRepeatRevenueCents:
        dashboard.loyalty.sameBrowserRepeatRevenueCents ?? 0,
      loyaltyInvitations: dashboard.loyalty.invitations,
      loyaltyEligibleNonMembers: dashboard.loyalty.eligibleNonMembers,
      loyaltyAccepted: dashboard.loyalty.accepted,
      loyaltyEligibleEnrollmentRatePercent: dashboard.loyalty.eligibleEnrollmentRatePercent,
      loyaltyOverallInvitationConversionPercent:
        dashboard.loyalty.overallInvitationConversionPercent,
    },
    modeledBaselineScenarioB: {
      incrementalityPercent: scenB.assumptions.incrementalityPercent,
      contributionMarginPercent: scenB.assumptions.contributionMarginPercent,
      estimatedIncrementalRevenueCents: scenB.estimatedIncrementalRevenueCents,
      estimatedCampaignProfitCents: scenB.estimatedCampaignProfitCents,
      estimatedRoiPercent: scenB.estimatedRoiPercent,
      breakEvenIncrementalityPercent: scenB.breakEvenIncrementalityPercent,
      volumeDependentRequiredVisitsAt60Pct:
        scenB.volumeDependentBreakEven?.at60Pct.requiredTotalVisits ?? null,
      volumeDependentRequiredVisitsAt100Pct:
        scenB.volumeDependentBreakEven?.at100Pct.requiredTotalVisits ?? null,
      volumeDependentRequiredVisitsAt30Pct:
        scenB.volumeDependentBreakEven?.at30Pct.requiredTotalVisits ?? null,
    },
    biVerdict: {
      verdict: dashboard.intelligence.verdict,
      verdictLabel: dashboard.intelligence.verdictLabel,
      recommendedNextActions: dashboard.intelligence.recommendedNextActions,
    },
  };
}

/**
 * Strictly internal BaraTrust Operator Overview loader (Section 2 & Section 12).
 * MUST ONLY be called after verifying `authorizeBridgeOperation({ permission: 'merchant:manage_all' })`.
 */
export async function loadOperatorConsoleOverview(
  adapter: BridgeTransactionAdapter,
  now: Date = new Date()
) {
  return withBridgeTransaction(adapter, async (tx) => {
    const merchantsRes = await tx.query<{
      id: string;
      slug: string;
      business_name: string;
      industry_label: string;
      tagline: string;
      primary_color: string;
      accent_color: string;
      surface_color: string;
      status: string;
      internal_notes: string;
      created_at: Date | string;
    }>(
      `SELECT id, slug, business_name, industry_label, tagline, primary_color, accent_color,
              surface_color, status, internal_notes, created_at
         FROM bridge_merchants
        ORDER BY created_at ASC`
    );

    const locationsRes = await tx.query<{
      id: string;
      merchant_id: string;
      name: string;
      address_line: string;
      city: string;
      state: string;
      postal_code: string;
      business_timezone: string;
      is_active: boolean;
    }>(
      `SELECT id, merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active
         FROM bridge_locations
        ORDER BY created_at ASC`
    );

    const campaignsRes = await tx.query<{
      id: string;
      merchant_id: string;
      merchant_name: string;
      location_id: string;
      location_name: string;
      slug: string;
      name: string;
      description: string;
      business_objective: string;
      experience_template: string;
      status: string;
      loyalty_mode: string;
      business_timezone: string;
      starts_at: Date | string;
      ends_at: Date | string;
      paused_at: Date | string | null;
      approved_at: Date | string | null;
      emergency_stopped_at: Date | string | null;
      emergency_stop_reason: string | null;
      max_promotional_exposure_cents: number;
      committed_exposure_cents: number;
      campaign_issuance_cap: number | null;
      budget_warning_threshold_bps: number;
      existing_reward_policy_on_stop: string;
      internal_notes: string;
      package_tier: string;
      planned_duration_days: number;
      revision_rounds_included: number;
      target_delivery_hours_tenths: number;
      additional_merchant_expenses_cents: number;
      campaign_views_count: number;
      pulse_context_json: Record<string, string> | null;
      service_fee_cents: number | null;
      issued_count: string;
      redeemed_count: string;
      reversed_count: string;
      net_paid_cents: string;
      review_count: string;
      total_minutes_logged: string;
      econ_revenue_cents: number | null;
      econ_proc_bps: number | null;
      econ_proc_fixed_cents: number | null;
      econ_infra_cents: number | null;
      econ_hourly_rate_cents: number | null;
    }>(
      `SELECT c.id, c.merchant_id, m.business_name AS merchant_name,
              c.location_id, l.name AS location_name,
              c.slug, c.name, c.description, c.business_objective, c.experience_template,
              c.status, c.loyalty_mode, c.business_timezone,
              c.starts_at, c.ends_at, c.paused_at, c.approved_at,
              c.emergency_stopped_at, c.emergency_stop_reason,
              c.max_promotional_exposure_cents, c.committed_exposure_cents,
              c.campaign_issuance_cap, c.budget_warning_threshold_bps,
              c.existing_reward_policy_on_stop, c.internal_notes,
              c.package_tier, c.planned_duration_days, c.revision_rounds_included,
              c.target_delivery_hours_tenths, c.additional_merchant_expenses_cents,
              c.campaign_views_count, c.pulse_context_json,
              cfg.service_fee_cents,
              COALESCE((SELECT COUNT(*) FROM bridge_issued_rewards ir WHERE ir.campaign_id = c.id), 0) AS issued_count,
              COALESCE((SELECT COUNT(*) FROM bridge_transactions t WHERE t.campaign_id = c.id AND t.status = 'completed'), 0) AS redeemed_count,
              COALESCE((SELECT COUNT(*) FROM bridge_transactions t WHERE t.campaign_id = c.id AND t.status IN ('voided', 'refunded')), 0) AS reversed_count,
              COALESCE((SELECT SUM(t.net_paid_cents) FROM bridge_transactions t WHERE t.campaign_id = c.id AND t.status = 'completed'), 0) AS net_paid_cents,
              COALESCE((SELECT COUNT(*) FROM bridge_transactions t WHERE t.campaign_id = c.id AND t.needs_review = true), 0) AS review_count,
              COALESCE((SELECT SUM(dl.minutes_spent) FROM bridge_operator_delivery_logs dl WHERE dl.campaign_id = c.id), 0) AS total_minutes_logged,
              oe.campaign_revenue_cents AS econ_revenue_cents,
              oe.payment_processing_bps AS econ_proc_bps,
              oe.payment_processing_fixed_cents AS econ_proc_fixed_cents,
              oe.allocated_infra_cents AS econ_infra_cents,
              oe.target_hourly_rate_cents AS econ_hourly_rate_cents
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
         LEFT JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
         LEFT JOIN bridge_operator_economics oe ON oe.campaign_id = c.id AND oe.merchant_id = c.merchant_id
        ORDER BY c.created_at DESC`
    );

    const redemptionsNeedingReviewRes = await tx.query<{
      id: string;
      merchant_id: string;
      merchant_name: string;
      campaign_id: string;
      campaign_name: string;
      manual_code: string;
      reward_title: string;
      subtotal_cents: number;
      discount_cents: number;
      net_paid_cents: number;
      status: string;
      review_note: string | null;
      transaction_at: Date | string;
    }>(
      `SELECT t.id, t.merchant_id, m.business_name AS merchant_name,
              t.campaign_id, c.name AS campaign_name,
              ir.manual_code, COALESCE(rd.title, ir.snapshot_title) AS reward_title,
              t.subtotal_cents, t.discount_cents, t.net_paid_cents,
              t.status, t.review_note, t.transaction_at
         FROM bridge_transactions t
         JOIN bridge_merchants m ON m.id = t.merchant_id
         JOIN bridge_campaigns c ON c.id = t.campaign_id AND c.merchant_id = t.merchant_id
         JOIN bridge_redemptions r ON r.id = t.redemption_id AND r.merchant_id = t.merchant_id
         JOIN bridge_issued_rewards ir ON ir.id = r.issued_reward_id AND ir.merchant_id = t.merchant_id
         LEFT JOIN bridge_reward_definitions rd ON rd.id = ir.reward_definition_id AND rd.merchant_id = ir.merchant_id
        WHERE t.needs_review = true
        ORDER BY t.transaction_at DESC
        LIMIT 30`
    );

    const staffRes = await tx.query<{
      id: string;
      merchant_id: string;
      merchant_name: string;
      location_id: string | null;
      location_name: string | null;
      user_id: string;
      display_name: string;
      email: string;
      role: string;
      is_active: boolean;
      revoked_at: Date | string | null;
    }>(
      `SELECT sm.id, sm.merchant_id, m.business_name AS merchant_name,
              sm.location_id, l.name AS location_name,
              sm.user_id, u.display_name, u.email, sm.role, sm.is_active, sm.revoked_at
         FROM bridge_staff_memberships sm
         JOIN bridge_merchants m ON m.id = sm.merchant_id
         JOIN bridge_users u ON u.id = sm.user_id
         LEFT JOIN bridge_locations l ON l.id = sm.location_id AND l.merchant_id = sm.merchant_id
        ORDER BY m.business_name ASC, sm.role ASC, u.display_name ASC`
    );

    const auditRes = await tx.query<{
      id: string;
      merchant_id: string | null;
      merchant_name: string | null;
      actor_name: string | null;
      event_type: string;
      entity_type: string;
      entity_id: string;
      metadata_json: Record<string, unknown>;
      created_at: Date | string;
    }>(
      `SELECT a.id, a.merchant_id, m.business_name AS merchant_name,
              u.display_name AS actor_name, a.event_type, a.entity_type, a.entity_id,
              a.metadata_json, a.created_at
         FROM bridge_audit_events a
         LEFT JOIN bridge_merchants m ON m.id = a.merchant_id
         LEFT JOIN bridge_users u ON u.id = a.actor_user_id
        ORDER BY a.created_at DESC
        LIMIT 50`
    );

    const reportsRes = await tx.query<{
      id: string;
      merchant_id: string;
      merchant_name: string;
      campaign_id: string;
      campaign_name: string;
      version_number: number;
      status: string;
      is_fictional_test_data: boolean;
      operator_commentary_json: {
        reviewerDisplayName?: string;
        approvalKind?: BridgeReportApprovalKind;
        humanReviewConfirmed?: boolean;
      } | null;
      approved_by_name: string | null;
      approved_at: Date | string | null;
      created_at: Date | string;
    }>(
      `SELECT rp.id, rp.merchant_id, m.business_name AS merchant_name,
              rp.campaign_id, c.name AS campaign_name,
              rp.version_number, rp.status, rp.is_fictional_test_data,
              rp.operator_commentary_json,
              u.display_name AS approved_by_name, rp.approved_at, rp.created_at
         FROM bridge_campaign_reports rp
         JOIN bridge_merchants m ON m.id = rp.merchant_id
         JOIN bridge_campaigns c ON c.id = rp.campaign_id AND c.merchant_id = rp.merchant_id
         LEFT JOIN bridge_users u ON u.id = rp.approved_by_user_id
        ORDER BY rp.created_at DESC
        LIMIT 50`
    );

    const deliveryLogsRes = await tx.query<{
      id: string;
      campaign_id: string;
      campaign_name: string;
      actor_name: string;
      activity_category: string;
      minutes_spent: number;
      note: string;
      logged_at: Date | string;
    }>(
      `SELECT dl.id, dl.campaign_id, c.name AS campaign_name,
              u.display_name AS actor_name, dl.activity_category,
              dl.minutes_spent, dl.note, dl.logged_at
         FROM bridge_operator_delivery_logs dl
         JOIN bridge_campaigns c ON c.id = dl.campaign_id AND c.merchant_id = dl.merchant_id
         JOIN bridge_users u ON u.id = dl.actor_user_id
        ORDER BY dl.logged_at DESC
        LIMIT 40`
    );

    let totalOutstandingExposureCents = 0;
    const campaigns = campaignsRes.rows.map((c) => {
      const committed = Number(c.committed_exposure_cents);
      totalOutstandingExposureCents += committed;
      const internalEconomics: OperatorInternalEconomicsSummary = calculateOperatorCampaignEconomics({
        campaignRevenueCents: Number(c.econ_revenue_cents ?? c.service_fee_cents ?? 49900),
        paymentProcessingBps: Number(c.econ_proc_bps ?? 290),
        paymentProcessingFixedCents: Number(c.econ_proc_fixed_cents ?? 30),
        allocatedInfraCents: Number(c.econ_infra_cents ?? 1500),
        targetHourlyRateCents: Number(c.econ_hourly_rate_cents ?? 7500),
        targetDeliveryHoursTenths: Number(c.target_delivery_hours_tenths ?? 60),
        totalMinutesLogged: Number(c.total_minutes_logged ?? 0),
      });
      return {
        id: c.id,
        merchantId: c.merchant_id,
        merchantName: c.merchant_name,
        locationId: c.location_id,
        locationName: c.location_name,
        slug: c.slug,
        name: c.name,
        description: c.description,
        businessObjective: c.business_objective,
        experienceTemplate: c.experience_template,
        status: c.status,
        loyaltyMode: c.loyalty_mode,
        businessTimezone: c.business_timezone,
        startsAtIso: toIso(c.starts_at),
        endsAtIso: toIso(c.ends_at),
        pausedAtIso: c.paused_at ? toIso(c.paused_at) : null,
        approvedAtIso: c.approved_at ? toIso(c.approved_at) : null,
        emergencyStoppedAtIso: c.emergency_stopped_at ? toIso(c.emergency_stopped_at) : null,
        emergencyStopReason: c.emergency_stop_reason,
        maxPromotionalExposureCents: Number(c.max_promotional_exposure_cents),
        committedExposureCents: committed,
        campaignIssuanceCap: c.campaign_issuance_cap,
        budgetWarningThresholdBps: Number(c.budget_warning_threshold_bps),
        existingRewardPolicyOnStop: c.existing_reward_policy_on_stop,
        internalNotes: c.internal_notes,
        packageTier: c.package_tier,
        plannedDurationDays: Number(c.planned_duration_days),
        revisionRoundsIncluded: Number(c.revision_rounds_included),
        targetDeliveryHoursTenths: Number(c.target_delivery_hours_tenths),
        additionalMerchantExpensesCents: Number(c.additional_merchant_expenses_cents),
        campaignViewsCount: Number(c.campaign_views_count),
        issuedCount: Number(c.issued_count),
        redeemedCount: Number(c.redeemed_count),
        reversedCount: Number(c.reversed_count),
        associatedNetPaidCents: Number(c.net_paid_cents),
        redemptionsNeedingReviewCount: Number(c.review_count),
        pulseContext: (c.pulse_context_json as Record<string, string>) ?? {},
        internalEconomics,
      };
    });

    return {
      generatedAtIso: now.toISOString(),
      summary: {
        totalMerchants: merchantsRes.rows.length,
        activeMerchants: merchantsRes.rows.filter((m) => m.status === 'active').length,
        totalCampaigns: campaigns.length,
        activeCampaigns: campaigns.filter((c) => c.status === 'active').length,
        pausedCampaigns: campaigns.filter((c) => c.status === 'paused').length,
        draftCampaigns: campaigns.filter((c) => c.status === 'draft').length,
        completedCampaigns: campaigns.filter((c) => c.status === 'ended').length,
        totalCommittedExposureCents: totalOutstandingExposureCents,
        redemptionsNeedingReview: redemptionsNeedingReviewRes.rows.length,
      },
      merchants: merchantsRes.rows.map((m) => ({
        id: m.id,
        slug: m.slug,
        businessName: m.business_name,
        industryLabel: m.industry_label,
        tagline: m.tagline,
        primaryColor: m.primary_color,
        accentColor: m.accent_color,
        surfaceColor: m.surface_color,
        status: m.status,
        internalNotes: m.internal_notes,
        createdAtIso: toIso(m.created_at),
        locations: locationsRes.rows
          .filter((l) => l.merchant_id === m.id)
          .map((l) => ({
            id: l.id,
            name: l.name,
            addressLine: l.address_line,
            city: l.city,
            state: l.state,
            postalCode: l.postal_code,
            businessTimezone: l.business_timezone,
            isActive: Boolean(l.is_active),
          })),
      })),
      campaigns,
      redemptionsNeedingReview: redemptionsNeedingReviewRes.rows.map((r) => ({
        id: r.id,
        merchantId: r.merchant_id,
        merchantName: r.merchant_name,
        campaignId: r.campaign_id,
        campaignName: r.campaign_name,
        manualCode: r.manual_code,
        rewardTitle: r.reward_title,
        subtotalCents: Number(r.subtotal_cents),
        discountCents: Number(r.discount_cents),
        netPaidCents: Number(r.net_paid_cents),
        status: r.status,
        reviewNote: r.review_note,
        transactionAtIso: toIso(r.transaction_at),
      })),
      staffMemberships: staffRes.rows.map((s) => ({
        id: s.id,
        merchantId: s.merchant_id,
        merchantName: s.merchant_name,
        locationId: s.location_id,
        locationName: s.location_name,
        userId: s.user_id,
        displayName: s.display_name,
        email: s.email,
        role: s.role,
        isActive: Boolean(s.is_active),
        revokedAtIso: s.revoked_at ? toIso(s.revoked_at) : null,
      })),
      reports: reportsRes.rows.map((rp) => {
        const isFictional = Boolean(rp.is_fictional_test_data);
        const approvalKind: BridgeReportApprovalKind | null =
          rp.status === 'draft'
            ? null
            : isFictional
              ? 'synthetic_test'
              : rp.operator_commentary_json?.approvalKind ?? 'human_verified';
        const cleanApprover = resolveCustomerFacingReviewerName(rp.approved_by_name, {
          isFictionalTestData: isFictional,
          configuredDisplayName: rp.operator_commentary_json?.reviewerDisplayName,
        });
        return {
          id: rp.id,
          merchantId: rp.merchant_id,
          merchantName: rp.merchant_name,
          campaignId: rp.campaign_id,
          campaignName: rp.campaign_name,
          versionNumber: Number(rp.version_number),
          status: rp.status,
          isFictionalTestData: isFictional,
          approvalKind,
          humanReviewConfirmed: Boolean(rp.operator_commentary_json?.humanReviewConfirmed),
          approvedByName: cleanApprover,
          approvedAtIso: rp.approved_at ? toIso(rp.approved_at) : null,
          createdAtIso: toIso(rp.created_at),
        };
      }),
      deliveryLogs: deliveryLogsRes.rows.map((dl) => ({
        id: dl.id,
        campaignId: dl.campaign_id,
        campaignName: dl.campaign_name,
        actorName: dl.actor_name,
        activityCategory: dl.activity_category,
        minutesSpent: Number(dl.minutes_spent),
        note: dl.note,
        loggedAtIso: toIso(dl.logged_at),
      })),
      auditHistory: auditRes.rows.map((a) => ({
        id: a.id,
        merchantId: a.merchant_id,
        merchantName: a.merchant_name,
        actorName: a.actor_name,
        eventType: a.event_type,
        entityType: a.entity_type,
        entityId: a.entity_id,
        metadata: a.metadata_json,
        createdAtIso: toIso(a.created_at),
      })),
    };
  });
}
