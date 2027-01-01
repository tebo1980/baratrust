import crypto from 'crypto';
import {
  withBridgeTransaction,
  type BridgeSqlRunner,
  type BridgeTransactionAdapter,
} from '@/db/bridge-pool';
import {
  isWithinLocalBusinessWindow,
} from '@/lib/bridge/campaign-config';
import {
  computeNextEligibleAt,
  evaluateCustomerClaimAvailability,
  evaluateParticipationEligibility,
  type BridgeParticipationPolicy,
  type CustomerClaimAvailability,
  type EligibilityDecision,
  type ExistingRewardSummary,
} from '@/lib/bridge/cooldown';
import {
  applyTemporaryStagingCooldownOverrideToPolicy,
  buildPublicStagingCooldownOverrideSummary,
  resolveTemporaryStagingCooldownOverride,
  STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE,
  type PublicStagingCooldownOverrideSummary,
} from '@/lib/bridge/staging-cooldown-override';
import { loadGlobalBridgeEmergencyStateTx } from '@/lib/bridge/emergency-shutdown';
import {
  computeRedemptionPayloadHash,
  generateManualRedemptionCode,
  generateOpaqueRewardReference,
  hashBridgeToken,
} from '@/lib/bridge/codes';
import {
  buildIndividualRewardQrPayload,
  type ParsedQrPayload,
} from '@/lib/bridge/qr';

export class BridgeIdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  readonly httpStatus = 409;
  constructor(message = 'Idempotency key was already used with different redemption details.') {
    super(message);
    this.name = 'BridgeIdempotencyConflictError';
  }
}

export class BridgeFinancialValidationError extends Error {
  readonly code = 'FINANCIAL_VALIDATION_ERROR';
  readonly httpStatus = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BridgeFinancialValidationError';
  }
}

export class BridgeAuthorizationError extends Error {
  readonly code = 'AUTHORIZATION_ERROR';
  readonly httpStatus = 403;
  constructor(message: string) {
    super(message);
    this.name = 'BridgeAuthorizationError';
  }
}

export interface ReserveAndIssueRewardInput {
  merchantId: string;
  campaignId: string;
  rewardDefinitionId: string;
  sessionId: string;
  manualCode: string;
  publicReference?: string;
  qrTokenHash: string;
  expiresAtIso: string;
  nextEligibleAtIso?: string | null;
  businessTimezone: string;
}

export interface ReservedIssuedRewardRow {
  issuedRewardId: string;
  manualCode: string;
  publicReference: string;
  issuedCountAfter: number;
  maxInventory: number;
  snapshotTitle: string;
  snapshotMinSpendCents: number;
}

export type EffectiveTicketStatus =
  | 'available'
  | 'redeemed'
  | 'expired'
  | 'cancelled'
  | 'temporarily_unavailable';

export interface CustomerIssuedRewardTicket {
  issuedRewardId: string;
  manualCode: string;
  publicReference: string;
  qrPayload: string;
  rawStatus: 'issued' | 'redeemed' | 'expired' | 'cancelled';
  effectiveStatus: EffectiveTicketStatus;
  title: string;
  subtitle: string;
  isPriceDiscount: boolean;
  retailValueCents: number;
  discountCents: number;
  physicalCogsCents: number;
  minSpendCents: number;
  businessTimezone: string;
  terms: string[];
  issuedAtIso: string;
  expiresAtIso: string;
  nextEligibleAtIso: string | null;
  redeemedAtIso: string | null;
  cancelledAtIso: string | null;
}

export interface ServerCampaignPublicSummary {
  merchantId: string;
  merchantSlug: string;
  businessName: string;
  tagline: string;
  logoUrl: string | null;
  primaryColor: string;
  accentColor: string;
  surfaceColor: string;
  locationId: string;
  locationName: string;
  cityState: string;
  businessTimezone: string;
  campaignId: string;
  campaignSlug: string;
  campaignName: string;
  experienceTemplate: 'guaranteed-offer' | 'mystery-lantern';
  status: string;
  startsAtIso: string;
  endsAtIso: string;
  eligibleWeekdays: number[];
  windowStartMinute: number;
  windowEndMinute: number;
  headline: string;
  subheadline: string;
  ctaLabel: string;
  participationPolicy: BridgeParticipationPolicy;
  cooldownSeconds: number;
  allowMultipleOutstanding: boolean;
  primaryRewardPreview: {
    title: string;
    /** Preserved immutable issued-pass wording when canonical reward definition was later renamed. */
    issuedSnapshotTitle?: string | null;
    subtitle: string;
    badgeLabel: string;
    minSpendCents: number;
    remainingInventory: number;
  } | null;
}

export interface IssueServerRewardInput {
  merchantSlug: string;
  campaignSlug: string;
  sessionTokenHash: string;
  usedAccessibleBypass?: boolean;
  referrerChannel?: string;
  now?: Date;
  /**
   * Randomized live promotional campaigns remain disabled by default.
   * Local synthetic non-production demos may pass `allowSyntheticPreview: true`.
   */
  allowSyntheticPreview?: boolean;
}

export type IssueServerRewardResult =
  | {
      ok: true;
      newlyIssued: boolean;
      restoredReason: EligibilityDecision['reason'] | null;
      reward: CustomerIssuedRewardTicket;
      existingRewards: CustomerIssuedRewardTicket[];
      cooldown: EligibilityDecision;
      claimAvailability: CustomerClaimAvailability;
      stagingCooldownOverride: PublicStagingCooldownOverrideSummary | null;
      campaign: ServerCampaignPublicSummary;
    }
  | {
      ok: false;
      reason:
        | 'campaign_not_found'
        | 'campaign_paused'
        | 'campaign_inactive'
        | 'campaign_not_in_date_range'
        | 'randomized_disabled'
        | 'inventory_exhausted'
        | 'exposure_limit_reached';
      message: string;
      existingRewards?: CustomerIssuedRewardTicket[];
    };

export interface AtomicRedemptionInput {
  merchantId: string;
  locationId: string;
  campaignId: string;
  issuedRewardId: string;
  redeemedByUserId: string;
  idempotencyKey: string;
  /**
   * ONLY monetary value supplied by the cashier: qualifying pre-discount subtotal in integer cents.
   * Promotional discount, physical fulfillment COGS, minimum spend, and net payment are derived
   * strictly server-side from the immutable `bridge_issued_rewards.snapshot_*` record.
   */
  subtotalCents: number;
  partySize?: number;
  customerType?: 'new' | 'returning' | 'unknown';
  posReference?: string | null;
  now?: Date;
  enforceRedemptionWindow?: boolean;
}

export type AtomicRedemptionFailureReason =
  | 'campaign_not_found'
  | 'campaign_paused'
  | 'campaign_inactive'
  | 'wrong_location'
  | 'outside_redemption_window'
  | 'already_redeemed'
  | 'expired'
  | 'cancelled'
  | 'already_redeemed_or_ineligible';

export type AtomicRedemptionResult =
  | {
      ok: true;
      idempotentReplay: boolean;
      redemptionId: string;
      transactionId: string;
      subtotalCents: number;
      discountCents: number;
      netPaidCents: number;
      physicalCogsCents: number;
      rewardTitle: string;
      /** Preserved immutable issued-pass wording when canonical reward definition was later renamed. */
      issuedSnapshotTitle?: string | null;
      manualCode: string;
      redeemedAtIso: string;
    }
  | {
      ok: false;
      reason: AtomicRedemptionFailureReason;
      message: string;
    };

export interface MerchantRewardLookupResult {
  tone: 'green' | 'amber' | 'red';
  statusCode:
    | 'valid_and_eligible'
    | 'outside_redemption_window'
    | 'campaign_paused'
    | 'campaign_entry_qr'
    | 'demo_code_not_redeemable'
    | 'already_redeemed'
    | 'expired'
    | 'cancelled'
    | 'campaign_inactive'
    | 'wrong_location'
    | 'not_found_or_wrong_merchant'
    | 'invalid_code';
  headline: string;
  detail: string;
  canRedeem: boolean;
  reward: {
    issuedRewardId: string;
    campaignId: string;
    locationId: string;
    merchantName: string;
    locationName: string;
    campaignName: string;
    manualCode: string;
    publicReference: string;
    title: string;
    /** Preserved immutable issued-pass wording when canonical reward definition was later renamed. */
    issuedSnapshotTitle?: string | null;
    subtitle: string;
    isPriceDiscount: boolean;
    retailValueCents: number;
    discountCents: number;
    physicalCogsCents: number;
    minSpendCents: number;
    businessTimezone: string;
    eligibleWeekdays: number[];
    windowStartMinute: number;
    windowEndMinute: number;
    terms: string[];
    status: string;
    issuedAtIso: string;
    expiresAtIso: string;
    redeemedAtIso: string | null;
    priorRedemptionSummary?: {
      subtotalCents: number;
      discountCents: number;
      netPaidCents: number;
      redeemedByName: string;
      redeemedAtIso: string;
    } | null;
  } | null;
}

export interface RecentMerchantRedemptionItem {
  redemptionId: string;
  transactionId: string;
  manualCode: string;
  rewardTitle: string;
  /** Preserved immutable issued-pass wording when canonical reward definition was later renamed. */
  issuedSnapshotTitle?: string | null;
  campaignName: string;
  subtotalCents: number;
  discountCents: number;
  netPaidCents: number;
  physicalCogsCents: number;
  partySize: number;
  customerType: string;
  posReference: string | null;
  transactionStatus: string;
  redeemedByName: string;
  redeemedAtIso: string;
}

export interface AtomicReversalInput {
  merchantId: string;
  scopedLocationId?: string | null;
  transactionId: string;
  reversalType: 'void_recoverable' | 'refund_cogs_incurred';
  reason: string;
  actorUserId: string;
  actorRole?: 'baratrust_admin' | 'merchant_owner' | 'merchant_manager' | 'merchant_employee';
  idempotencyKey: string;
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return new Date(val).toISOString();
  return new Date().toISOString();
}

function toNullableIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return toIso(val);
}

interface RawIssuedRewardRow extends Record<string, unknown> {
  id: string;
  manual_code: string;
  public_reference: string;
  status: 'issued' | 'redeemed' | 'expired' | 'cancelled';
  snapshot_title: string;
  snapshot_subtitle: string;
  snapshot_is_price_discount: boolean;
  snapshot_retail_value_cents: number;
  snapshot_discount_cents: number;
  snapshot_physical_cogs_cents: number;
  snapshot_min_spend_cents: number;
  snapshot_business_timezone: string;
  snapshot_terms_json: string[] | null;
  issued_at: Date | string;
  expires_at: Date | string;
  next_eligible_at: Date | string | null;
  redeemed_at: Date | string | null;
  cancelled_at: Date | string | null;
}

function mapIssuedRewardToTicket(
  row: RawIssuedRewardRow,
  campaignStatus: string,
  now: Date,
  existingRewardPolicyOnStop = 'honor_issued_valid',
  campaignEndsAt?: Date | string
): CustomerIssuedRewardTicket {
  const expiresAtIso = toIso(row.expires_at);
  const nowMs = now.getTime();
  const isExpiredByClock = new Date(expiresAtIso).getTime() <= nowMs;
  const pastCampaignEnd = campaignEndsAt ? new Date(campaignEndsAt).getTime() <= nowMs : false;
  let effectiveStatus: EffectiveTicketStatus;

  if (row.status === 'redeemed') {
    effectiveStatus = 'redeemed';
  } else if (row.status === 'cancelled') {
    effectiveStatus = 'cancelled';
  } else if (row.status === 'expired' || isExpiredByClock) {
    effectiveStatus = 'expired';
  } else if (campaignStatus === 'paused') {
    effectiveStatus = 'temporarily_unavailable';
  } else if (
    campaignStatus === 'ended' &&
    (existingRewardPolicyOnStop !== 'honor_issued_valid' || pastCampaignEnd)
  ) {
    effectiveStatus = 'expired';
  } else {
    effectiveStatus = 'available';
  }

  return {
    issuedRewardId: row.id,
    manualCode: row.manual_code,
    publicReference: row.public_reference,
    qrPayload: buildIndividualRewardQrPayload(row.public_reference),
    rawStatus: row.status,
    effectiveStatus,
    title: row.snapshot_title,
    subtitle: row.snapshot_subtitle,
    isPriceDiscount: Boolean(row.snapshot_is_price_discount),
    retailValueCents: Number(row.snapshot_retail_value_cents),
    discountCents: Number(row.snapshot_discount_cents),
    physicalCogsCents: Number(row.snapshot_physical_cogs_cents),
    minSpendCents: Number(row.snapshot_min_spend_cents),
    businessTimezone: row.snapshot_business_timezone,
    terms: Array.isArray(row.snapshot_terms_json) ? row.snapshot_terms_json : [],
    issuedAtIso: toIso(row.issued_at),
    expiresAtIso,
    nextEligibleAtIso: toNullableIso(row.next_eligible_at),
    redeemedAtIso: toNullableIso(row.redeemed_at),
    cancelledAtIso: toNullableIso(row.cancelled_at),
  };
}

function toCooldownSummaries(
  tickets: readonly CustomerIssuedRewardTicket[],
  options?: { ignoreNextEligibleAt?: boolean }
): ExistingRewardSummary[] {
  return tickets.map((t) => ({
    id: t.issuedRewardId,
    status: t.rawStatus,
    issuedAtIso: t.issuedAtIso,
    expiresAtIso: t.expiresAtIso,
    nextEligibleAtIso: options?.ignoreNextEligibleAt ? null : t.nextEligibleAtIso,
  }));
}

async function resolveCampaignStagingCooldownOverrideTx(
  tx: BridgeSqlRunner,
  params: {
    merchantId: string;
    campaignId: string;
    merchantSlug: string;
    campaignSlug: string;
    now: Date;
  }
) {
  const preCheck = resolveTemporaryStagingCooldownOverride({
    merchantSlug: params.merchantSlug,
    campaignSlug: params.campaignSlug,
    now: params.now,
  });
  if (!preCheck.active || !preCheck.activatedAtIso) {
    return preCheck;
  }
  const restoreRes = await tx.query<{ created_at: Date | string }>(
    `SELECT created_at
       FROM bridge_audit_events
      WHERE merchant_id = $1
        AND entity_type = 'bridge_campaigns'
        AND entity_id = $2
        AND event_type = $3
        AND created_at >= $4::timestamptz
      ORDER BY created_at DESC
      LIMIT 1`,
    [
      params.merchantId,
      params.campaignId,
      STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE,
      preCheck.activatedAtIso,
    ]
  );
  const manuallyRestoredAtIso = restoreRes.rows[0]?.created_at
    ? toIso(restoreRes.rows[0].created_at)
    : null;
  if (!manuallyRestoredAtIso) {
    return preCheck;
  }
  return resolveTemporaryStagingCooldownOverride({
    merchantSlug: params.merchantSlug,
    campaignSlug: params.campaignSlug,
    now: params.now,
    manuallyRestoredAtIso,
  });
}

/**
 * Appends an immutable security/operational audit record inside an active transaction.
 */
export async function appendBridgeAuditEventTx(
  tx: BridgeSqlRunner,
  event: {
    merchantId: string | null;
    actorUserId: string | null;
    eventType: string;
    entityType: string;
    entityId: string;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO bridge_audit_events (merchant_id, actor_user_id, event_type, entity_type, entity_id, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      event.merchantId,
      event.actorUserId,
      event.eventType,
      event.entityType,
      event.entityId,
      JSON.stringify(event.metadata ?? {}),
    ]
  );
}

/**
 * Low-level atomic inventory reservation + issuance helper (used by Phase 3B/3C tests
 * and higher-level issuance orchestration). Enforces campaign exposure cap as well as
 * per-reward inventory cap.
 */
export async function reserveInventoryAndIssueReward(
  adapter: BridgeTransactionAdapter,
  input: ReserveAndIssueRewardInput
): Promise<ReservedIssuedRewardRow | null> {
  const publicReference = input.publicReference ?? generateOpaqueRewardReference();

  return withBridgeTransaction(adapter, async (tx) => {
    // Lock campaign row first to prevent exposure & campaign-wide issuance cap races (DEF-004).
    // Uses to_jsonb(c)->>'campaign_issuance_cap' to remain compatible with pre-0006 schemas.
    const campRes = await tx.query<{
      id: string;
      status: string;
      max_promotional_exposure_cents: number;
      committed_exposure_cents: number;
      campaign_issuance_cap: string | null;
    }>(
      `SELECT c.id, c.status, c.max_promotional_exposure_cents, c.committed_exposure_cents,
              (to_jsonb(c)->>'campaign_issuance_cap') AS campaign_issuance_cap
         FROM bridge_campaigns c
        WHERE c.id = $1 AND c.merchant_id = $2
        FOR UPDATE`,
      [input.campaignId, input.merchantId]
    );
    const camp = campRes.rows[0];
    if (!camp || camp.status !== 'active') {
      return null;
    }

    if (camp.campaign_issuance_cap !== null && camp.campaign_issuance_cap !== undefined) {
      const capRes = await tx.query<{ total_issued: string }>(
        `SELECT COALESCE(SUM(issued_count), 0)::text AS total_issued
           FROM bridge_reward_definitions
          WHERE campaign_id = $1 AND merchant_id = $2`,
        [input.campaignId, input.merchantId]
      );
      if (Number(capRes.rows[0]?.total_issued ?? 0) >= Number(camp.campaign_issuance_cap)) {
        return null;
      }
    }

    const reserved = await tx.query<{
      id: string;
      title: string;
      subtitle: string;
      is_price_discount: boolean;
      retail_value_cents: number;
      discount_cents: number;
      physical_cogs_cents: number;
      min_spend_cents: number;
      terms_json: string[];
      issued_count: number;
      max_inventory: number;
    }>(
      `UPDATE bridge_reward_definitions
          SET issued_count = issued_count + 1,
              updated_at = NOW()
        WHERE id = $1
          AND campaign_id = $2
          AND merchant_id = $3
          AND is_active = true
          AND issued_count < max_inventory
      RETURNING id, title, subtitle, is_price_discount, retail_value_cents,
                discount_cents, physical_cogs_cents, min_spend_cents,
                terms_json, issued_count, max_inventory`,
      [input.rewardDefinitionId, input.campaignId, input.merchantId]
    );

    const def = reserved.rows[0];
    if (!def) {
      return null;
    }

    const unitPromoExposureCents = def.is_price_discount
      ? Number(def.discount_cents)
      : Number(def.physical_cogs_cents);

    if (
      Number(camp.committed_exposure_cents) + unitPromoExposureCents >
      Number(camp.max_promotional_exposure_cents)
    ) {
      // Undo inventory increment by rolling back via return-after-revert
      await tx.query(
        `UPDATE bridge_reward_definitions
            SET issued_count = issued_count - 1,
                updated_at = NOW()
          WHERE id = $1`,
        [def.id]
      );
      return null;
    }

    await tx.query(
      `UPDATE bridge_campaigns
          SET committed_exposure_cents = committed_exposure_cents + $1,
              updated_at = NOW()
        WHERE id = $2`,
      [unitPromoExposureCents, input.campaignId]
    );

    const issued = await tx.query<{ id: string }>(
      `INSERT INTO bridge_issued_rewards (
         campaign_id, merchant_id, reward_definition_id, session_id,
         manual_code, public_reference, qr_token_hash, status,
         snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
         snapshot_retail_value_cents, snapshot_discount_cents,
         snapshot_physical_cogs_cents, snapshot_min_spend_cents,
         snapshot_business_timezone, snapshot_terms_json,
         expires_at, next_eligible_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'issued',
               $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::timestamptz, $18::timestamptz)
       RETURNING id`,
      [
        input.campaignId,
        input.merchantId,
        input.rewardDefinitionId,
        input.sessionId,
        input.manualCode,
        publicReference,
        input.qrTokenHash,
        def.title,
        def.subtitle,
        def.is_price_discount,
        def.retail_value_cents,
        def.discount_cents,
        def.physical_cogs_cents,
        def.min_spend_cents,
        input.businessTimezone,
        JSON.stringify(def.terms_json ?? []),
        input.expiresAtIso,
        input.nextEligibleAtIso ?? null,
      ]
    );

    const issuedRewardId = issued.rows[0].id;
    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId: null,
      eventType: 'reward.issued',
      entityType: 'bridge_issued_rewards',
      entityId: issuedRewardId,
      metadata: {
        campaignId: input.campaignId,
        rewardDefinitionId: input.rewardDefinitionId,
        issuedCountAfter: def.issued_count,
        unitPromoExposureCents,
      },
    });

    return {
      issuedRewardId,
      manualCode: input.manualCode,
      publicReference,
      issuedCountAfter: Number(def.issued_count),
      maxInventory: Number(def.max_inventory),
      snapshotTitle: def.title,
      snapshotMinSpendCents: Number(def.min_spend_cents),
    };
  });
}

async function loadCampaignRowBySlugsTx(
  tx: BridgeSqlRunner,
  merchantSlug: string,
  campaignSlug: string,
  lockForUpdate: boolean
) {
  const lockClause = lockForUpdate ? 'FOR UPDATE OF c' : '';
  const res = await tx.query<{
    merchant_id: string;
    merchant_slug: string;
    business_name: string;
    tagline: string;
    logo_url: string | null;
    primary_color: string;
    accent_color: string;
    surface_color: string;
    merchant_status: string;
    location_id: string;
    location_name: string;
    city: string;
    state: string;
    location_active: boolean;
    campaign_id: string;
    campaign_slug: string;
    campaign_name: string;
    experience_template: 'guaranteed-offer' | 'mystery-lantern';
    campaign_status: string;
    allow_randomized_live: boolean;
    business_timezone: string;
    starts_at: Date | string;
    ends_at: Date | string;
    max_promotional_exposure_cents: number;
    committed_exposure_cents: number;
    campaign_issuance_cap: number | null;
    existing_reward_policy_on_stop: string;
    eligible_weekdays: number[];
    window_start_minute: number;
    window_end_minute: number;
    headline: string;
    subheadline: string;
    cta_label: string;
    participation_policy: BridgeParticipationPolicy;
    cooldown_seconds: number;
    allow_multiple_outstanding: boolean;
    reward_expiry_days: number;
  }>(
    `SELECT m.id AS merchant_id, m.slug AS merchant_slug, m.business_name, m.tagline,
            m.logo_url, m.primary_color, m.accent_color, m.surface_color, m.status AS merchant_status,
            l.id AS location_id, l.name AS location_name, l.city, l.state, l.is_active AS location_active,
            c.id AS campaign_id, c.slug AS campaign_slug, c.name AS campaign_name,
            c.experience_template, c.status AS campaign_status, c.allow_randomized_live,
            c.business_timezone, c.starts_at, c.ends_at,
            c.max_promotional_exposure_cents, c.committed_exposure_cents,
            (to_jsonb(c)->>'campaign_issuance_cap')::int AS campaign_issuance_cap,
            COALESCE(to_jsonb(c)->>'existing_reward_policy_on_stop', 'honor_issued_valid') AS existing_reward_policy_on_stop,
            cfg.eligible_weekdays, cfg.window_start_minute, cfg.window_end_minute,
            cfg.headline, cfg.subheadline, cfg.cta_label,
            cfg.participation_policy, cfg.cooldown_seconds, cfg.allow_multiple_outstanding,
            COALESCE((to_jsonb(cfg)->>'reward_expiry_days')::int, 14) AS reward_expiry_days
       FROM bridge_campaigns c
       JOIN bridge_merchants m ON m.id = c.merchant_id
       JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
       JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
      WHERE m.slug = $1 AND c.slug = $2
      ${lockClause}`,
    [merchantSlug, campaignSlug]
  );
  return res.rows[0] ?? null;
}

function buildPublicSummary(
  row: NonNullable<Awaited<ReturnType<typeof loadCampaignRowBySlugsTx>>>,
  primaryReward: {
    title: string;
    /** Preserved immutable issued-pass wording when canonical reward definition was later renamed. */
    issuedSnapshotTitle?: string | null;
    subtitle: string;
    badge_label: string;
    min_spend_cents: number;
    max_inventory: number;
    issued_count: number;
  } | null
): ServerCampaignPublicSummary {
  return {
    merchantId: row.merchant_id,
    merchantSlug: row.merchant_slug,
    businessName: row.business_name,
    tagline: row.tagline,
    logoUrl: row.logo_url,
    primaryColor: row.primary_color,
    accentColor: row.accent_color,
    surfaceColor: row.surface_color,
    locationId: row.location_id,
    locationName: row.location_name,
    cityState: [row.city, row.state].filter(Boolean).join(', '),
    businessTimezone: row.business_timezone,
    campaignId: row.campaign_id,
    campaignSlug: row.campaign_slug,
    campaignName: row.campaign_name,
    experienceTemplate: row.experience_template,
    status: row.campaign_status,
    startsAtIso: toIso(row.starts_at),
    endsAtIso: toIso(row.ends_at),
    eligibleWeekdays: Array.isArray(row.eligible_weekdays) ? row.eligible_weekdays : [],
    windowStartMinute: Number(row.window_start_minute),
    windowEndMinute: Number(row.window_end_minute),
    headline: row.headline,
    subheadline: row.subheadline,
    ctaLabel: row.cta_label,
    participationPolicy: row.participation_policy,
    cooldownSeconds: Number(row.cooldown_seconds),
    allowMultipleOutstanding: Boolean(row.allow_multiple_outstanding),
    primaryRewardPreview: primaryReward
      ? {
          title: primaryReward.title,
          subtitle: primaryReward.subtitle,
          badgeLabel: primaryReward.badge_label,
          minSpendCents: Number(primaryReward.min_spend_cents),
          remainingInventory: Math.max(
            0,
            Number(primaryReward.max_inventory) - Number(primaryReward.issued_count)
          ),
        }
      : null,
  };
}

/**
 * Read-only customer session state fetch (GET `/api/bridge/play/[merchant]/[campaign]/session`).
 * Restores previously issued reward(s), authoritative live status, QR payload, and cooldown
 * WITHOUT creating sessions or consuming inventory.
 */
export async function getCustomerCampaignSessionState(
  adapter: BridgeTransactionAdapter,
  params: {
    merchantSlug: string;
    campaignSlug: string;
    sessionTokenHash: string | null;
    now?: Date;
    allowSyntheticPreview?: boolean;
  }
): Promise<
  | {
      found: true;
      campaign: ServerCampaignPublicSummary;
      inventoryExhausted: boolean;
      existingRewards: CustomerIssuedRewardTicket[];
      activeReward: CustomerIssuedRewardTicket | null;
      cooldown: EligibilityDecision;
      claimAvailability: CustomerClaimAvailability;
      stagingCooldownOverride: PublicStagingCooldownOverrideSummary | null;
    }
  | { found: false }
> {
  const now = params.now ?? new Date();

  return withBridgeTransaction(adapter, async (tx) => {
    const camp = await loadCampaignRowBySlugsTx(tx, params.merchantSlug, params.campaignSlug, false);
    if (!camp || camp.merchant_status !== 'active' || !camp.location_active) {
      return { found: false };
    }
    // Fail-closed for unpublished states
    if (
      camp.campaign_status === 'draft' ||
      camp.campaign_status === 'scheduled' ||
      camp.campaign_status === 'archived'
    ) {
      return { found: false };
    }

    const rewardDefs = await tx.query<{
      title: string;
      subtitle: string;
      badge_label: string;
      min_spend_cents: number;
      max_inventory: number;
      issued_count: number;
      is_price_discount: boolean;
      discount_cents: number;
      physical_cogs_cents: number;
    }>(
      `SELECT title, subtitle, badge_label, min_spend_cents, max_inventory, issued_count,
              is_price_discount, discount_cents, physical_cogs_cents
         FROM bridge_reward_definitions
        WHERE campaign_id = $1 AND merchant_id = $2 AND is_active = true
        ORDER BY distribution_weight DESC, created_at ASC`,
      [camp.campaign_id, camp.merchant_id]
    );

    const totalCampaignIssued = rewardDefs.rows.reduce(
      (sum, r) => sum + Number(r.issued_count),
      0
    );
    const campaignCapReached =
      camp.campaign_issuance_cap !== null &&
      camp.campaign_issuance_cap !== undefined &&
      totalCampaignIssued >= Number(camp.campaign_issuance_cap);

    const anyAvailable =
      !campaignCapReached &&
      rewardDefs.rows.some((r) => {
        const unitExposure = r.is_price_discount
          ? Number(r.discount_cents)
          : Number(r.physical_cogs_cents);
        return (
          Number(r.issued_count) < Number(r.max_inventory) &&
          Number(camp.committed_exposure_cents) + unitExposure <=
            Number(camp.max_promotional_exposure_cents)
        );
      });

    const summary = buildPublicSummary(camp, rewardDefs.rows[0] ?? null);
    const emergencyState = await loadGlobalBridgeEmergencyStateTx(tx);
    const effectiveCampaignStatusForTickets =
      emergencyState.suspended && emergencyState.existingRewardPolicy === 'suspend_all_redemptions'
        ? 'paused'
        : camp.campaign_status;
    let tickets: CustomerIssuedRewardTicket[] = [];

    if (params.sessionTokenHash) {
      const sessRes = await tx.query<{ id: string }>(
        `SELECT id
           FROM bridge_participation_sessions
          WHERE campaign_id = $1 AND merchant_id = $2 AND session_token_hash = $3`,
        [camp.campaign_id, camp.merchant_id, params.sessionTokenHash]
      );
      if (sessRes.rows[0]) {
        const issuedRows = await tx.query<RawIssuedRewardRow>(
          `SELECT id, manual_code, public_reference, status,
                  snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
                  snapshot_retail_value_cents, snapshot_discount_cents,
                  snapshot_physical_cogs_cents, snapshot_min_spend_cents,
                  snapshot_business_timezone, snapshot_terms_json,
                  issued_at, expires_at, next_eligible_at, redeemed_at, cancelled_at
             FROM bridge_issued_rewards
            WHERE session_id = $1 AND campaign_id = $2 AND merchant_id = $3
            ORDER BY issued_at DESC`,
          [sessRes.rows[0].id, camp.campaign_id, camp.merchant_id]
        );
        tickets = issuedRows.rows.map((r) =>
          mapIssuedRewardToTicket(
            r,
            effectiveCampaignStatusForTickets,
            now,
            emergencyState.suspended && emergencyState.existingRewardPolicy === 'suspend_all_redemptions'
              ? 'suspend_all_redemptions'
              : camp.existing_reward_policy_on_stop,
            camp.ends_at
          )
        );
      }
    }

    const originalPolicyConfig = {
      policy: camp.participation_policy,
      cooldownSeconds: Number(camp.cooldown_seconds),
      businessTimezone: camp.business_timezone,
      allowMultipleOutstanding: Boolean(camp.allow_multiple_outstanding),
    };
    const stagingOverride = await resolveCampaignStagingCooldownOverrideTx(tx, {
      merchantId: camp.merchant_id,
      campaignId: camp.campaign_id,
      merchantSlug: camp.merchant_slug,
      campaignSlug: camp.campaign_slug,
      now,
    });
    const { effectivePolicyConfig, ignoreStoredNextEligibleAt } =
      applyTemporaryStagingCooldownOverrideToPolicy(originalPolicyConfig, stagingOverride);
    const stagingCooldownOverrideSummary = buildPublicStagingCooldownOverrideSummary(
      stagingOverride,
      originalPolicyConfig
    );

    const cooldown = evaluateParticipationEligibility({
      now,
      config: effectivePolicyConfig,
      existingRewards: toCooldownSummaries(tickets, {
        ignoreNextEligibleAt: ignoreStoredNextEligibleAt,
      }),
    });

    const isRandomizedCampaign =
      camp.experience_template === 'mystery-lantern' || rewardDefs.rows.length > 1;
    const randomizedBlocked =
      isRandomizedCampaign && !camp.allow_randomized_live && !params.allowSyntheticPreview;

    const claimAvailability = evaluateCustomerClaimAvailability({
      campaignStatus: emergencyState.suspended ? 'paused' : camp.campaign_status,
      startsAtIso: summary.startsAtIso,
      endsAtIso: summary.endsAtIso,
      now,
      inventoryExhausted: !anyAvailable,
      randomizedBlocked,
      cooldown,
    });

    // Prefer the most recent available/unexpired reward if present, otherwise most recent reward
    const activeReward =
      tickets.find((t) => t.effectiveStatus === 'available') ?? tickets[0] ?? null;

    return {
      found: true,
      campaign: emergencyState.suspended ? { ...summary, status: 'paused' } : summary,
      inventoryExhausted: !anyAvailable,
      existingRewards: tickets,
      activeReward,
      cooldown,
      claimAvailability,
      stagingCooldownOverride: stagingCooldownOverrideSummary,
    };
  });
}

/**
 * Full server-authoritative reward issuance (`POST /api/bridge/play/[merchant]/[campaign]/claim`).
 *
 * Concurrency & integrity guarantees:
 * - Acquires `FOR UPDATE` on `bridge_campaigns` + `bridge_participation_sessions`
 * - Enforces merchant status, campaign active state, start/end dates, randomized-live block,
 *   customer cooldown/outstanding-reward policy, reward inventory cap, AND promotional exposure cap
 * - Concurrent duplicate taps from the same guest session return the original reward without
 *   issuing a second reward or consuming additional inventory
 */
export async function issueServerReward(
  adapter: BridgeTransactionAdapter,
  input: IssueServerRewardInput
): Promise<IssueServerRewardResult> {
  const now = input.now ?? new Date();

  return withBridgeTransaction(adapter, async (tx) => {
    const camp = await loadCampaignRowBySlugsTx(tx, input.merchantSlug, input.campaignSlug, true);
    if (!camp || camp.merchant_status !== 'active' || !camp.location_active) {
      return {
        ok: false,
        reason: 'campaign_not_found',
        message: 'This promotional campaign is not currently available.',
      };
    }

    const emergencyState = await loadGlobalBridgeEmergencyStateTx(tx);
    if (emergencyState.suspended) {
      return {
        ok: false,
        reason: 'campaign_paused',
        message: 'Promotional reward issuance is temporarily suspended by BaraTrust operations.',
      };
    }

    if (camp.campaign_status === 'paused') {
      return {
        ok: false,
        reason: 'campaign_paused',
        message: 'This campaign is temporarily paused by the business.',
      };
    }

    if (camp.campaign_status !== 'active') {
      return {
        ok: false,
        reason: 'campaign_inactive',
        message: 'This promotional campaign is not currently active.',
      };
    }

    const nowMs = now.getTime();
    if (nowMs < new Date(camp.starts_at).getTime() || nowMs >= new Date(camp.ends_at).getTime()) {
      return {
        ok: false,
        reason: 'campaign_not_in_date_range',
        message: 'This campaign is outside its scheduled promotional dates.',
      };
    }

    // Load active reward definitions for campaign
    const allRewardsRes = await tx.query<{
      id: string;
      code_prefix: string;
      title: string;
      subtitle: string;
      badge_label: string;
      is_price_discount: boolean;
      retail_value_cents: number;
      discount_cents: number;
      physical_cogs_cents: number;
      min_spend_cents: number;
      distribution_weight: number;
      max_inventory: number;
      issued_count: number;
      terms_json: string[];
    }>(
      `SELECT id, code_prefix, title, subtitle, badge_label, is_price_discount,
              retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents,
              distribution_weight, max_inventory, issued_count, terms_json
         FROM bridge_reward_definitions
        WHERE campaign_id = $1 AND merchant_id = $2 AND is_active = true
        ORDER BY distribution_weight DESC, created_at ASC`,
      [camp.campaign_id, camp.merchant_id]
    );

    const isRandomizedCampaign =
      camp.experience_template === 'mystery-lantern' || allRewardsRes.rows.length > 1;
    if (isRandomizedCampaign && !camp.allow_randomized_live && !input.allowSyntheticPreview) {
      return {
        ok: false,
        reason: 'randomized_disabled',
        message:
          'Randomized live promotional campaigns are disabled pending separate review. Guaranteed Offer is the active pilot format.',
      };
    }

    // Upsert & lock participation session row so rapid double-taps serialize cleanly
    await tx.query(
      `INSERT INTO bridge_participation_sessions (
         campaign_id, merchant_id, session_token_hash, used_accessible_bypass, referrer_channel, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
       ON CONFLICT (campaign_id, session_token_hash) DO NOTHING`,
      [
        camp.campaign_id,
        camp.merchant_id,
        input.sessionTokenHash,
        Boolean(input.usedAccessibleBypass),
        (input.referrerChannel ?? 'direct').slice(0, 64),
        now.toISOString(),
      ]
    );

    const sessRes = await tx.query<{ id: string }>(
      `SELECT id
         FROM bridge_participation_sessions
        WHERE campaign_id = $1 AND merchant_id = $2 AND session_token_hash = $3
        FOR UPDATE`,
      [camp.campaign_id, camp.merchant_id, input.sessionTokenHash]
    );
    const sessionId = sessRes.rows[0].id;

    // Fetch existing rewards for this session
    const existingRows = await tx.query<RawIssuedRewardRow>(
      `SELECT id, manual_code, public_reference, status,
              snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
              snapshot_retail_value_cents, snapshot_discount_cents,
              snapshot_physical_cogs_cents, snapshot_min_spend_cents,
              snapshot_business_timezone, snapshot_terms_json,
              issued_at, expires_at, next_eligible_at, redeemed_at, cancelled_at
         FROM bridge_issued_rewards
        WHERE session_id = $1 AND campaign_id = $2 AND merchant_id = $3
        ORDER BY issued_at DESC`,
      [sessionId, camp.campaign_id, camp.merchant_id]
    );

    const existingTickets = existingRows.rows.map((r) =>
      mapIssuedRewardToTicket(
        r,
        camp.campaign_status,
        now,
        camp.existing_reward_policy_on_stop,
        camp.ends_at
      )
    );

    const policyConfig = {
      policy: camp.participation_policy,
      cooldownSeconds: Number(camp.cooldown_seconds),
      businessTimezone: camp.business_timezone,
      allowMultipleOutstanding: Boolean(camp.allow_multiple_outstanding),
    };
    const stagingOverride = await resolveCampaignStagingCooldownOverrideTx(tx, {
      merchantId: camp.merchant_id,
      campaignId: camp.campaign_id,
      merchantSlug: camp.merchant_slug,
      campaignSlug: camp.campaign_slug,
      now,
    });
    const { effectivePolicyConfig, ignoreStoredNextEligibleAt } =
      applyTemporaryStagingCooldownOverrideToPolicy(policyConfig, stagingOverride);
    const stagingCooldownOverrideSummary = buildPublicStagingCooldownOverrideSummary(
      stagingOverride,
      policyConfig
    );

    const eligibility = evaluateParticipationEligibility({
      now,
      config: effectivePolicyConfig,
      existingRewards: toCooldownSummaries(existingTickets, {
        ignoreNextEligibleAt: ignoreStoredNextEligibleAt,
      }),
    });

    const summary = buildPublicSummary(camp, allRewardsRes.rows[0] ?? null);

    // If customer already claimed and cooldown/outstanding policy blocks a new claim,
    // restore their existing reward WITHOUT consuming any inventory!
    if (!eligibility.canClaimNew && existingTickets.length > 0) {
      const restored =
        existingTickets.find((t) => t.effectiveStatus === 'available') ?? existingTickets[0];
      const totalIssuedNow = allRewardsRes.rows.reduce((s, r) => s + Number(r.issued_count), 0);
      const capHitNow =
        camp.campaign_issuance_cap !== null &&
        camp.campaign_issuance_cap !== undefined &&
        totalIssuedNow >= Number(camp.campaign_issuance_cap);
      const anyLeftNow =
        !capHitNow &&
        allRewardsRes.rows.some((r) => {
          const unitExp = r.is_price_discount
            ? Number(r.discount_cents)
            : Number(r.physical_cogs_cents);
          return (
            Number(r.issued_count) < Number(r.max_inventory) &&
            Number(camp.committed_exposure_cents) + unitExp <=
              Number(camp.max_promotional_exposure_cents)
          );
        });
      const claimAvailability = evaluateCustomerClaimAvailability({
        campaignStatus: camp.campaign_status,
        startsAtIso: summary.startsAtIso,
        endsAtIso: summary.endsAtIso,
        now,
        inventoryExhausted: !anyLeftNow,
        randomizedBlocked: false,
        cooldown: eligibility,
      });
      return {
        ok: true,
        newlyIssued: false,
        restoredReason: eligibility.reason,
        reward: restored,
        existingRewards: existingTickets,
        cooldown: eligibility,
        claimAvailability,
        stagingCooldownOverride: stagingCooldownOverrideSummary,
        campaign: summary,
      };
    }

    // Atomically enforce campaign-wide issuance cap while holding FOR UPDATE on bridge_campaigns (DEF-004)
    if (camp.campaign_issuance_cap !== null && camp.campaign_issuance_cap !== undefined) {
      const totalCampaignIssuedRes = await tx.query<{ total_issued: string }>(
        `SELECT COALESCE(SUM(issued_count), 0)::text AS total_issued
           FROM bridge_reward_definitions
          WHERE campaign_id = $1 AND merchant_id = $2`,
        [camp.campaign_id, camp.merchant_id]
      );
      if (
        Number(totalCampaignIssuedRes.rows[0]?.total_issued ?? 0) >=
        Number(camp.campaign_issuance_cap)
      ) {
        return {
          ok: false,
          reason: 'inventory_exhausted',
          message: 'All promotional passes for this campaign have been claimed.',
          existingRewards: existingTickets,
        };
      }
    }

    // Filter rewards that still have remaining inventory
    const inStockRewards = allRewardsRes.rows.filter(
      (r) => Number(r.issued_count) < Number(r.max_inventory)
    );
    if (inStockRewards.length === 0) {
      return {
        ok: false,
        reason: 'inventory_exhausted',
        message: 'All promotional passes for this campaign have been claimed.',
        existingRewards: existingTickets,
      };
    }

    // Filter rewards that fit within the remaining promotional exposure cap
    const committedExposure = Number(camp.committed_exposure_cents);
    const maxExposure = Number(camp.max_promotional_exposure_cents);
    const withinExposureRewards = inStockRewards.filter((r) => {
      const unitExposure = r.is_price_discount
        ? Number(r.discount_cents)
        : Number(r.physical_cogs_cents);
      return committedExposure + unitExposure <= maxExposure;
    });

    if (withinExposureRewards.length === 0) {
      return {
        ok: false,
        reason: 'exposure_limit_reached',
        message: 'This campaign has reached its promotional budget limit.',
        existingRewards: existingTickets,
      };
    }

    // Select reward: deterministic first option for Guaranteed Offer; CSPRNG weighted for synthetic Mystery Lantern
    let chosen = withinExposureRewards[0];
    if (camp.experience_template === 'mystery-lantern' && withinExposureRewards.length > 1) {
      const totalWeight = withinExposureRewards.reduce(
        (acc, r) => acc + Math.max(1, Number(r.distribution_weight)),
        0
      );
      let roll = crypto.randomInt(0, totalWeight);
      for (const candidate of withinExposureRewards) {
        roll -= Math.max(1, Number(candidate.distribution_weight));
        if (roll < 0) {
          chosen = candidate;
          break;
        }
      }
    }

    const unitPromoExposureCents = chosen.is_price_discount
      ? Number(chosen.discount_cents)
      : Number(chosen.physical_cogs_cents);

    // Atomically increment campaign exposure (DB CHECK enforces committed <= max)
    const expUpdate = await tx.query<{ committed_exposure_cents: number }>(
      `UPDATE bridge_campaigns
          SET committed_exposure_cents = committed_exposure_cents + $1,
              updated_at = NOW()
        WHERE id = $2
          AND status = 'active'
          AND committed_exposure_cents + $1 <= max_promotional_exposure_cents
      RETURNING committed_exposure_cents`,
      [unitPromoExposureCents, camp.campaign_id]
    );
    if (!expUpdate.rows[0]) {
      return {
        ok: false,
        reason: 'exposure_limit_reached',
        message: 'This campaign has reached its promotional budget limit.',
        existingRewards: existingTickets,
      };
    }

    // Atomically increment reward inventory (DB CHECK enforces issued_count <= max_inventory)
    const invUpdate = await tx.query<{ issued_count: number; max_inventory: number }>(
      `UPDATE bridge_reward_definitions
          SET issued_count = issued_count + 1,
              updated_at = NOW()
        WHERE id = $1
          AND campaign_id = $2
          AND merchant_id = $3
          AND is_active = true
          AND issued_count < max_inventory
      RETURNING issued_count, max_inventory`,
      [chosen.id, camp.campaign_id, camp.merchant_id]
    );
    if (!invUpdate.rows[0]) {
      throw new Error('Concurrent inventory depletion detected; rolling back transaction.');
    }

    // Compute authoritative expiration (min of campaign ends_at and now + configured reward_expiry_days)
    const expiryDays = Math.max(1, Math.min(365, Number(camp.reward_expiry_days) || 14));
    const expiryDurationMs = expiryDays * 24 * 60 * 60 * 1000;
    const campaignEndMs = new Date(camp.ends_at).getTime();
    const expiresAt = new Date(Math.min(campaignEndMs, nowMs + expiryDurationMs));

    const nextEligibleAt = computeNextEligibleAt(now, policyConfig);

    const manualCode = generateManualRedemptionCode(chosen.code_prefix);
    const publicReference = generateOpaqueRewardReference();
    const qrTokenHash = hashBridgeToken(publicReference);

    const inserted = await tx.query<RawIssuedRewardRow>(
      `INSERT INTO bridge_issued_rewards (
         campaign_id, merchant_id, reward_definition_id, session_id,
         manual_code, public_reference, qr_token_hash, status,
         snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
         snapshot_retail_value_cents, snapshot_discount_cents,
         snapshot_physical_cogs_cents, snapshot_min_spend_cents,
         snapshot_business_timezone, snapshot_terms_json,
         issued_at, expires_at, next_eligible_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'issued',
               $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb,
               $17::timestamptz, $18::timestamptz, $19::timestamptz)
       RETURNING id, manual_code, public_reference, status,
                 snapshot_title, snapshot_subtitle, snapshot_is_price_discount,
                 snapshot_retail_value_cents, snapshot_discount_cents,
                 snapshot_physical_cogs_cents, snapshot_min_spend_cents,
                 snapshot_business_timezone, snapshot_terms_json,
                 issued_at, expires_at, next_eligible_at, redeemed_at, cancelled_at`,
      [
        camp.campaign_id,
        camp.merchant_id,
        chosen.id,
        sessionId,
        manualCode,
        publicReference,
        qrTokenHash,
        chosen.title,
        chosen.subtitle,
        chosen.is_price_discount,
        chosen.retail_value_cents,
        chosen.discount_cents,
        chosen.physical_cogs_cents,
        chosen.min_spend_cents,
        camp.business_timezone,
        JSON.stringify(chosen.terms_json ?? []),
        now.toISOString(),
        expiresAt.toISOString(),
        nextEligibleAt ? nextEligibleAt.toISOString() : null,
      ]
    );

    const newTicket = mapIssuedRewardToTicket(inserted.rows[0], camp.campaign_status, now);

    await appendBridgeAuditEventTx(tx, {
      merchantId: camp.merchant_id,
      actorUserId: null,
      eventType: 'reward.issued',
      entityType: 'bridge_issued_rewards',
      entityId: newTicket.issuedRewardId,
      metadata: {
        campaignId: camp.campaign_id,
        rewardDefinitionId: chosen.id,
        issuedCountAfter: Number(invUpdate.rows[0].issued_count),
        committedExposureAfter: Number(expUpdate.rows[0].committed_exposure_cents),
        ...(stagingOverride.active
          ? {
              stagingCooldownOverrideActive: true,
              stagingCooldownOverrideExpiresAt: stagingOverride.expiresAtIso,
            }
          : {}),
      },
    });

    const updatedTickets = [newTicket, ...existingTickets];
    const updatedCooldown = evaluateParticipationEligibility({
      now,
      config: effectivePolicyConfig,
      existingRewards: toCooldownSummaries(updatedTickets, {
        ignoreNextEligibleAt: ignoreStoredNextEligibleAt,
      }),
    });

    const newCommittedExposure = Number(expUpdate.rows[0].committed_exposure_cents);
    const totalIssuedAfter = allRewardsRes.rows.reduce(
      (s, r) => s + (r.id === chosen.id ? Number(invUpdate.rows[0].issued_count) : Number(r.issued_count)),
      0
    );
    const capHitAfter =
      camp.campaign_issuance_cap !== null &&
      camp.campaign_issuance_cap !== undefined &&
      totalIssuedAfter >= Number(camp.campaign_issuance_cap);
    const anyLeftAfter =
      !capHitAfter &&
      allRewardsRes.rows.some((r) => {
        const countAfter = r.id === chosen.id ? Number(invUpdate.rows[0].issued_count) : Number(r.issued_count);
        const unitExp = r.is_price_discount
          ? Number(r.discount_cents)
          : Number(r.physical_cogs_cents);
        return (
          countAfter < Number(r.max_inventory) &&
          newCommittedExposure + unitExp <= Number(camp.max_promotional_exposure_cents)
        );
      });
    const claimAvailability = evaluateCustomerClaimAvailability({
      campaignStatus: camp.campaign_status,
      startsAtIso: summary.startsAtIso,
      endsAtIso: summary.endsAtIso,
      now,
      inventoryExhausted: !anyLeftAfter,
      randomizedBlocked: false,
      cooldown: updatedCooldown,
    });

    return {
      ok: true,
      newlyIssued: true,
      restoredReason: null,
      reward: newTicket,
      existingRewards: updatedTickets,
      cooldown: updatedCooldown,
      claimAvailability,
      stagingCooldownOverride: stagingCooldownOverrideSummary,
      campaign: summary,
    };
  });
}

/**
 * Read-only merchant verification lookup (`POST /api/bridge/merchant/lookup`).
 *
 * CRITICAL GUARANTEE: Looking up or scanning a reward NEVER consumes it and NEVER
 * mutates database state. Strictly enforces merchant and location isolation.
 */
export async function lookupRewardForMerchant(
  adapter: BridgeTransactionAdapter,
  params: {
    merchantId: string;
    locationId: string | null;
    parsedInput: ParsedQrPayload;
    now?: Date;
  }
): Promise<MerchantRewardLookupResult> {
  const now = params.now ?? new Date();
  const { parsedInput } = params;

  if (parsedInput.kind === 'public_demo') {
    return {
      tone: 'red',
      statusCode: 'demo_code_not_redeemable',
      headline: 'Public Demonstration Code — Not Redeemable',
      detail:
        'This code belongs to the fictional BaraTrust public sales demonstration and cannot be redeemed at a merchant register.',
      canRedeem: false,
      reward: null,
    };
  }

  if (parsedInput.kind === 'campaign_entry') {
    return {
      tone: 'amber',
      statusCode: 'campaign_entry_qr',
      headline: 'Campaign Entry QR Scanned',
      detail:
        'This QR code is a customer campaign flyer/signage link (Type A), not an individual customer reward ticket (Type B). Ask the customer to show their reward ticket QR.',
      canRedeem: false,
      reward: null,
    };
  }

  if (parsedInput.kind === 'unknown') {
    return {
      tone: 'red',
      statusCode: 'invalid_code',
      headline: 'Unrecognized Reward Code',
      detail: 'That QR code or manual code format is not recognized as a valid Bridge reward ticket.',
      canRedeem: false,
      reward: null,
    };
  }

  return withBridgeTransaction(adapter, async (tx) => {
    const isQr = parsedInput.kind === 'merchant_reward';
    const lookupValue = isQr ? parsedInput.publicReference : parsedInput.manualCode;

    const whereClause = isQr
      ? 'ir.public_reference = $1'
      : 'UPPER(ir.manual_code) = UPPER($1)';

    const res = await tx.query<{
      issued_reward_id: string;
      campaign_id: string;
      merchant_id: string;
      location_id: string;
      merchant_name: string;
      merchant_status: string;
      location_name: string;
      location_active: boolean;
      campaign_name: string;
      campaign_status: string;
      existing_reward_policy_on_stop: string;
      campaign_starts_at: Date | string;
      campaign_ends_at: Date | string;
      eligible_weekdays: number[];
      window_start_minute: number;
      window_end_minute: number;
      manual_code: string;
      public_reference: string;
      status: string;
      canonical_title: string;
      snapshot_title: string;
      snapshot_subtitle: string;
      snapshot_is_price_discount: boolean;
      snapshot_retail_value_cents: number;
      snapshot_discount_cents: number;
      snapshot_physical_cogs_cents: number;
      snapshot_min_spend_cents: number;
      snapshot_business_timezone: string;
      snapshot_terms_json: string[] | null;
      issued_at: Date | string;
      expires_at: Date | string;
      redeemed_at: Date | string | null;
      tx_subtotal_cents: number | null;
      tx_discount_cents: number | null;
      tx_net_paid_cents: number | null;
      redeemed_by_name: string | null;
      redemption_recorded_at: Date | string | null;
    }>(
      `SELECT ir.id AS issued_reward_id, ir.campaign_id, ir.merchant_id,
              c.location_id, m.business_name AS merchant_name, m.status AS merchant_status,
              l.name AS location_name, l.is_active AS location_active,
              c.name AS campaign_name, c.status AS campaign_status,
              COALESCE(to_jsonb(c)->>'existing_reward_policy_on_stop', 'honor_issued_valid') AS existing_reward_policy_on_stop,
              c.starts_at AS campaign_starts_at, c.ends_at AS campaign_ends_at,
              cfg.eligible_weekdays, cfg.window_start_minute, cfg.window_end_minute,
              ir.manual_code, ir.public_reference, ir.status,
              COALESCE(rd.title, ir.snapshot_title) AS canonical_title,
              ir.snapshot_title, ir.snapshot_subtitle, ir.snapshot_is_price_discount,
              ir.snapshot_retail_value_cents, ir.snapshot_discount_cents,
              ir.snapshot_physical_cogs_cents, ir.snapshot_min_spend_cents,
              ir.snapshot_business_timezone, ir.snapshot_terms_json,
              ir.issued_at, ir.expires_at, ir.redeemed_at,
              t.subtotal_cents AS tx_subtotal_cents,
              t.discount_cents AS tx_discount_cents,
              t.net_paid_cents AS tx_net_paid_cents,
              u.display_name AS redeemed_by_name,
              r.redeemed_at AS redemption_recorded_at
         FROM bridge_issued_rewards ir
         JOIN bridge_campaigns c ON c.id = ir.campaign_id AND c.merchant_id = ir.merchant_id
         JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
         JOIN bridge_merchants m ON m.id = ir.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = ir.merchant_id
         LEFT JOIN bridge_reward_definitions rd ON rd.id = ir.reward_definition_id AND rd.merchant_id = ir.merchant_id
         LEFT JOIN bridge_redemptions r ON r.issued_reward_id = ir.id AND r.merchant_id = ir.merchant_id
         LEFT JOIN bridge_transactions t ON t.redemption_id = r.id AND t.merchant_id = ir.merchant_id
         LEFT JOIN bridge_users u ON u.id = r.redeemed_by_user_id
        WHERE ${whereClause}
          AND ir.merchant_id = $2`,
      [lookupValue, params.merchantId]
    );

    const row = res.rows[0];
    if (!row) {
      return {
        tone: 'red',
        statusCode: 'not_found_or_wrong_merchant',
        headline: 'Reward Not Found for This Business',
        detail:
          'No reward matching that QR code or manual code exists for your business. Check the code or confirm the customer is at the right merchant.',
        canRedeem: false,
        reward: null,
      };
    }

    const rewardPayload: NonNullable<MerchantRewardLookupResult['reward']> = {
      issuedRewardId: row.issued_reward_id,
      campaignId: row.campaign_id,
      locationId: row.location_id,
      merchantName: row.merchant_name,
      locationName: row.location_name,
      campaignName: row.campaign_name,
      manualCode: row.manual_code,
      publicReference: row.public_reference,
      title: row.canonical_title,
      issuedSnapshotTitle: row.snapshot_title !== row.canonical_title ? row.snapshot_title : null,
      subtitle: row.snapshot_subtitle,
      isPriceDiscount: Boolean(row.snapshot_is_price_discount),
      retailValueCents: Number(row.snapshot_retail_value_cents),
      discountCents: Number(row.snapshot_discount_cents),
      physicalCogsCents: Number(row.snapshot_physical_cogs_cents),
      minSpendCents: Number(row.snapshot_min_spend_cents),
      businessTimezone: row.snapshot_business_timezone,
      eligibleWeekdays: Array.isArray(row.eligible_weekdays) ? row.eligible_weekdays : [],
      windowStartMinute: Number(row.window_start_minute),
      windowEndMinute: Number(row.window_end_minute),
      terms: Array.isArray(row.snapshot_terms_json) ? row.snapshot_terms_json : [],
      status: row.status,
      issuedAtIso: toIso(row.issued_at),
      expiresAtIso: toIso(row.expires_at),
      redeemedAtIso: toNullableIso(row.redeemed_at),
      priorRedemptionSummary:
        row.tx_subtotal_cents !== null && row.redemption_recorded_at
          ? {
              subtotalCents: Number(row.tx_subtotal_cents),
              discountCents: Number(row.tx_discount_cents ?? 0),
              netPaidCents: Number(row.tx_net_paid_cents ?? 0),
              redeemedByName: row.redeemed_by_name ?? 'Staff',
              redeemedAtIso: toIso(row.redemption_recorded_at),
            }
          : null,
    };

    if (params.locationId && row.location_id !== params.locationId) {
      return {
        tone: 'red',
        statusCode: 'wrong_location',
        headline: 'Wrong Business Location',
        detail: `This reward is valid only at ${row.location_name}.`,
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    if (row.status === 'redeemed') {
      return {
        tone: 'red',
        statusCode: 'already_redeemed',
        headline: 'Already Redeemed',
        detail:
          'This reward was already redeemed and cannot be used a second time. Screenshots of previously redeemed passes are not valid.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    if (row.status === 'cancelled') {
      return {
        tone: 'red',
        statusCode: 'cancelled',
        headline: 'Reward Cancelled',
        detail: 'This reward has been cancelled and is no longer eligible.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    const expiresMs = new Date(row.expires_at).getTime();
    if (row.status === 'expired' || expiresMs <= now.getTime()) {
      return {
        tone: 'red',
        statusCode: 'expired',
        headline: 'Reward Expired',
        detail: 'This reward passed its expiration timestamp and can no longer be redeemed.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    if (row.merchant_status !== 'active' || !row.location_active) {
      return {
        tone: 'red',
        statusCode: 'campaign_inactive',
        headline: 'Merchant or Location Inactive',
        detail: 'This business or location is no longer active for reward redemptions.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    const emergencyState = await loadGlobalBridgeEmergencyStateTx(tx);
    if (
      emergencyState.suspended &&
      emergencyState.existingRewardPolicy === 'suspend_all_redemptions'
    ) {
      return {
        tone: 'amber',
        statusCode: 'campaign_paused',
        headline: 'Redemptions Temporarily Suspended',
        detail:
          'Bridge promotional redemptions are temporarily suspended by BaraTrust operations. Existing rewards and completed transactions remain preserved.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    if (row.campaign_status === 'paused') {
      return {
        tone: 'amber',
        statusCode: 'campaign_paused',
        headline: 'Campaign Temporarily Paused',
        detail:
          'This campaign is currently paused by management. Redemption is temporarily suspended.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    const nowMs = now.getTime();
    const honoredAfterEarlyEnd =
      row.campaign_status === 'ended' &&
      row.existing_reward_policy_on_stop === 'honor_issued_valid' &&
      nowMs >= new Date(row.campaign_starts_at).getTime() &&
      nowMs < new Date(row.campaign_ends_at).getTime();

    if (
      (row.campaign_status !== 'active' && !honoredAfterEarlyEnd) ||
      nowMs < new Date(row.campaign_starts_at).getTime() ||
      nowMs >= new Date(row.campaign_ends_at).getTime()
    ) {
      return {
        tone: 'red',
        statusCode: 'campaign_inactive',
        headline: 'Campaign Inactive',
        detail: 'This promotional campaign is outside its active dates.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    const windowCheck = isWithinLocalBusinessWindow({
      now,
      businessTimezone: row.snapshot_business_timezone,
      eligibleWeekdays: rewardPayload.eligibleWeekdays,
      windowStartMinute: rewardPayload.windowStartMinute,
      windowEndMinute: rewardPayload.windowEndMinute,
    });

    if (!windowCheck.eligible) {
      return {
        tone: 'amber',
        statusCode: 'outside_redemption_window',
        headline: 'Outside Eligible Redemption Hours',
        detail:
          'This reward is valid, but the current local business time is outside the configured redemption window.',
        canRedeem: false,
        reward: rewardPayload,
      };
    }

    return {
      tone: 'green',
      statusCode: 'valid_and_eligible',
      headline: 'Valid & Ready to Redeem',
      detail: 'Reward is authentic, unexpired, and eligible right now. Enter the qualifying pre-discount subtotal to confirm.',
      canRedeem: true,
      reward: rewardPayload,
    };
  });
}

/**
 * Atomically locks a single-use issued reward (`status = 'issued' -> 'redeemed'`),
 * derives discount & physical COGS strictly server-side from `snapshot_*` (Phase 3C Section 7),
 * records the Refined Option A integer-cent transaction, detects conflicting idempotency reuse (409),
 * and appends an audit event.
 */
export async function recordAtomicRedemptionAndTransaction(
  adapter: BridgeTransactionAdapter,
  input: AtomicRedemptionInput
): Promise<AtomicRedemptionResult> {
  if (!Number.isInteger(input.subtotalCents) || input.subtotalCents < 0 || input.subtotalCents > 10_000_000) {
    throw new BridgeFinancialValidationError(
      'Qualifying pre-discount subtotal must be a valid nonnegative integer-cent amount.'
    );
  }
  const partySize = input.partySize ?? 1;
  if (!Number.isInteger(partySize) || partySize < 1 || partySize > 50) {
    throw new BridgeFinancialValidationError('Party size must be between 1 and 50.');
  }
  const customerType = input.customerType ?? 'unknown';
  const posReference = input.posReference?.trim() ? input.posReference.trim().slice(0, 80) : null;
  const now = input.now ?? new Date();
  const enforceWindow = input.enforceRedemptionWindow ?? false;

  const requestPayloadHash = computeRedemptionPayloadHash({
    issuedRewardId: input.issuedRewardId,
    subtotalCents: input.subtotalCents,
    partySize,
    customerType,
    posReference,
  });

  return withBridgeTransaction(adapter, async (tx) => {
    // 1. Check idempotent retry first — AND detect conflicting payload reuse!
    const existing = await tx.query<{
      redemption_id: string;
      transaction_id: string;
      request_payload_hash: string;
      subtotal_cents: number;
      discount_cents: number;
      net_paid_cents: number;
      physical_cogs_cents: number;
      canonical_title: string;
      snapshot_title: string;
      manual_code: string;
      redeemed_at: Date | string;
    }>(
      `SELECT r.id AS redemption_id, t.id AS transaction_id, r.request_payload_hash,
              t.subtotal_cents, t.discount_cents, t.net_paid_cents, t.physical_cogs_cents,
              COALESCE(rd.title, ir.snapshot_title) AS canonical_title,
              ir.snapshot_title, ir.manual_code, r.redeemed_at
         FROM bridge_redemptions r
         JOIN bridge_transactions t ON t.redemption_id = r.id AND t.merchant_id = r.merchant_id
         JOIN bridge_issued_rewards ir ON ir.id = r.issued_reward_id AND ir.merchant_id = r.merchant_id
         LEFT JOIN bridge_reward_definitions rd ON rd.id = ir.reward_definition_id AND rd.merchant_id = ir.merchant_id
        WHERE r.merchant_id = $1 AND r.idempotency_key = $2`,
      [input.merchantId, input.idempotencyKey]
    );

    if (existing.rows[0]) {
      const prior = existing.rows[0];
      if (prior.request_payload_hash && prior.request_payload_hash !== requestPayloadHash) {
        throw new BridgeIdempotencyConflictError();
      }
      return {
        ok: true,
        idempotentReplay: true,
        redemptionId: prior.redemption_id,
        transactionId: prior.transaction_id,
        subtotalCents: Number(prior.subtotal_cents),
        discountCents: Number(prior.discount_cents),
        netPaidCents: Number(prior.net_paid_cents),
        physicalCogsCents: Number(prior.physical_cogs_cents),
        rewardTitle: prior.canonical_title,
        issuedSnapshotTitle:
          prior.snapshot_title !== prior.canonical_title ? prior.snapshot_title : null,
        manualCode: prior.manual_code,
        redeemedAtIso: toIso(prior.redeemed_at),
      };
    }

    // 2. Lock campaign row FOR SHARE so mid-redemption suspension cannot race
    const campRes = await tx.query<{
      id: string;
      status: string;
      merchant_status: string;
      location_active: boolean;
      existing_reward_policy_on_stop: string;
      location_id: string;
      starts_at: Date | string;
      ends_at: Date | string;
      business_timezone: string;
      eligible_weekdays: number[] | null;
      window_start_minute: number | null;
      window_end_minute: number | null;
    }>(
      `SELECT c.id, c.status,
              m.status AS merchant_status,
              l.is_active AS location_active,
              COALESCE(to_jsonb(c)->>'existing_reward_policy_on_stop', 'honor_issued_valid') AS existing_reward_policy_on_stop,
              c.location_id, c.starts_at, c.ends_at, c.business_timezone,
              cfg.eligible_weekdays, cfg.window_start_minute, cfg.window_end_minute
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
         LEFT JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
        WHERE c.id = $1 AND c.merchant_id = $2
        FOR SHARE OF c`,
      [input.campaignId, input.merchantId]
    );

    const camp = campRes.rows[0];
    if (!camp) {
      return {
        ok: false,
        reason: 'campaign_not_found',
        message: 'Campaign not found for this merchant.',
      };
    }
    if (camp.merchant_status !== 'active' || !camp.location_active) {
      return {
        ok: false,
        reason: 'campaign_inactive',
        message: 'This merchant or business location is no longer active for redemptions.',
      };
    }
    const emergencyState = await loadGlobalBridgeEmergencyStateTx(tx);
    if (
      emergencyState.suspended &&
      emergencyState.existingRewardPolicy === 'suspend_all_redemptions'
    ) {
      return {
        ok: false,
        reason: 'campaign_paused',
        message:
          'Bridge redemptions are temporarily suspended by BaraTrust operations. Existing transactions remain preserved.',
      };
    }
    if (camp.status === 'paused') {
      return {
        ok: false,
        reason: 'campaign_paused',
        message: 'This campaign is currently paused and redemptions are suspended.',
      };
    }
    const nowMs = now.getTime();
    const honoredAfterEarlyEnd =
      camp.status === 'ended' &&
      camp.existing_reward_policy_on_stop === 'honor_issued_valid' &&
      nowMs >= new Date(camp.starts_at).getTime() &&
      nowMs < new Date(camp.ends_at).getTime();

    if (
      (camp.status !== 'active' && !honoredAfterEarlyEnd) ||
      nowMs < new Date(camp.starts_at).getTime() ||
      nowMs >= new Date(camp.ends_at).getTime()
    ) {
      return {
        ok: false,
        reason: 'campaign_inactive',
        message: 'This campaign is not currently active.',
      };
    }
    if (camp.location_id !== input.locationId) {
      return {
        ok: false,
        reason: 'wrong_location',
        message: 'This reward is not valid at this business location.',
      };
    }

    if (
      enforceWindow &&
      Array.isArray(camp.eligible_weekdays) &&
      camp.window_start_minute !== null &&
      camp.window_end_minute !== null
    ) {
      const win = isWithinLocalBusinessWindow({
        now,
        businessTimezone: camp.business_timezone,
        eligibleWeekdays: camp.eligible_weekdays,
        windowStartMinute: Number(camp.window_start_minute),
        windowEndMinute: Number(camp.window_end_minute),
      });
      if (!win.eligible) {
        return {
          ok: false,
          reason: 'outside_redemption_window',
          message: 'Current local business time is outside the eligible redemption window.',
        };
      }
    }

    // 3. Row-lock issued reward exclusively (`FOR UPDATE`) — single winner only!
    const rewardRes = await tx.query<{
      id: string;
      reward_definition_id: string;
      manual_code: string;
      status: string;
      expires_at: Date | string;
      snapshot_title: string;
      snapshot_is_price_discount: boolean;
      snapshot_discount_cents: number;
      snapshot_physical_cogs_cents: number;
      snapshot_min_spend_cents: number;
    }>(
      `SELECT id, reward_definition_id, manual_code, status, expires_at, snapshot_title,
              snapshot_is_price_discount, snapshot_discount_cents,
              snapshot_physical_cogs_cents, snapshot_min_spend_cents
         FROM bridge_issued_rewards
        WHERE id = $1
          AND merchant_id = $2
          AND campaign_id = $3
        FOR UPDATE`,
      [input.issuedRewardId, input.merchantId, input.campaignId]
    );

    const rewardRow = rewardRes.rows[0];
    if (!rewardRow) {
      return {
        ok: false,
        reason: 'already_redeemed_or_ineligible',
        message: 'Reward not found for this merchant and campaign.',
      };
    }
    if (rewardRow.status === 'redeemed') {
      return {
        ok: false,
        reason: 'already_redeemed',
        message: 'This reward has already been redeemed.',
      };
    }
    if (rewardRow.status === 'cancelled') {
      return {
        ok: false,
        reason: 'cancelled',
        message: 'This reward was cancelled and cannot be redeemed.',
      };
    }
    if (rewardRow.status === 'expired' || new Date(rewardRow.expires_at).getTime() <= nowMs) {
      return {
        ok: false,
        reason: 'expired',
        message: 'This reward has expired.',
      };
    }
    if (rewardRow.status !== 'issued') {
      return {
        ok: false,
        reason: 'already_redeemed_or_ineligible',
        message: 'Reward is not eligible for redemption.',
      };
    }

    // 4. Authoritative server-derived Refined Option A financial calculation
    const minSpendCents = Number(rewardRow.snapshot_min_spend_cents);
    if (input.subtotalCents < minSpendCents) {
      throw new BridgeFinancialValidationError(
        `Qualifying pre-discount subtotal ($${(input.subtotalCents / 100).toFixed(2)}) is below the minimum purchase requirement ($${(minSpendCents / 100).toFixed(2)}).`
      );
    }

    const derivedDiscountCents = rewardRow.snapshot_is_price_discount
      ? Number(rewardRow.snapshot_discount_cents)
      : 0;
    const derivedPhysicalCogsCents = rewardRow.snapshot_is_price_discount
      ? 0
      : Number(rewardRow.snapshot_physical_cogs_cents);

    if (derivedDiscountCents > input.subtotalCents) {
      throw new BridgeFinancialValidationError(
        'Promotional discount cannot exceed qualifying pre-discount subtotal.'
      );
    }

    const netPaidCents = input.subtotalCents - derivedDiscountCents;

    // 5. Mark reward redeemed atomically
    await tx.query(
      `UPDATE bridge_issued_rewards
          SET status = 'redeemed',
              redeemed_at = $1::timestamptz
        WHERE id = $2 AND merchant_id = $3 AND status = 'issued'`,
      [now.toISOString(), input.issuedRewardId, input.merchantId]
    );

    const redemptionInsert = await tx.query<{ id: string; redeemed_at: Date | string }>(
      `INSERT INTO bridge_redemptions (
         issued_reward_id, merchant_id, location_id, redeemed_by_user_id,
         idempotency_key, request_payload_hash, redeemed_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
       RETURNING id, redeemed_at`,
      [
        input.issuedRewardId,
        input.merchantId,
        input.locationId,
        input.redeemedByUserId,
        input.idempotencyKey,
        requestPayloadHash,
        now.toISOString(),
      ]
    );

    const redemptionId = redemptionInsert.rows[0].id;
    const redeemedAtIso = toIso(redemptionInsert.rows[0].redeemed_at);

    const txInsert = await tx.query<{ id: string }>(
      `INSERT INTO bridge_transactions (
         redemption_id, campaign_id, merchant_id, location_id,
         subtotal_cents, discount_cents, net_paid_cents, physical_cogs_cents,
         party_size, customer_type, pos_reference, status, transaction_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'completed', $12::timestamptz)
       RETURNING id`,
      [
        redemptionId,
        input.campaignId,
        input.merchantId,
        input.locationId,
        input.subtotalCents,
        derivedDiscountCents,
        netPaidCents,
        derivedPhysicalCogsCents,
        partySize,
        customerType,
        posReference,
        now.toISOString(),
      ]
    );

    const transactionId = txInsert.rows[0].id;

    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId: input.redeemedByUserId,
      eventType: 'reward.redeemed',
      entityType: 'bridge_transactions',
      entityId: transactionId,
      metadata: {
        redemptionId,
        issuedRewardId: input.issuedRewardId,
        subtotalCents: input.subtotalCents,
        discountCents: derivedDiscountCents,
        netPaidCents,
        physicalCogsCents: derivedPhysicalCogsCents,
      },
    });

    const canonicalDefRes = await tx.query<{ title: string }>(
      `SELECT title FROM bridge_reward_definitions WHERE id = $1 AND merchant_id = $2`,
      [rewardRow.reward_definition_id, input.merchantId]
    );
    const canonicalTitle = canonicalDefRes.rows[0]?.title || rewardRow.snapshot_title;

    return {
      ok: true,
      idempotentReplay: false,
      redemptionId,
      transactionId,
      subtotalCents: input.subtotalCents,
      discountCents: derivedDiscountCents,
      netPaidCents,
      physicalCogsCents: derivedPhysicalCogsCents,
      rewardTitle: canonicalTitle,
      issuedSnapshotTitle:
        rewardRow.snapshot_title !== canonicalTitle ? rewardRow.snapshot_title : null,
      manualCode: rewardRow.manual_code,
      redeemedAtIso,
    };
  });
}

/**
 * Lists recent completed/reversed redemptions scoped strictly to a merchant (and optional location).
 */
export async function listRecentMerchantRedemptions(
  adapter: BridgeTransactionAdapter,
  params: { merchantId: string; locationId?: string | null; limit?: number }
): Promise<RecentMerchantRedemptionItem[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 15, 50));

  return withBridgeTransaction(adapter, async (tx) => {
    const queryParams: unknown[] = [params.merchantId];
    let locationFilter = '';
    if (params.locationId) {
      queryParams.push(params.locationId);
      locationFilter = `AND r.location_id = $${queryParams.length}`;
    }
    queryParams.push(limit);

    const res = await tx.query<{
      redemption_id: string;
      transaction_id: string;
      manual_code: string;
      reward_title: string;
      snapshot_title: string;
      campaign_name: string;
      subtotal_cents: number;
      discount_cents: number;
      net_paid_cents: number;
      physical_cogs_cents: number;
      party_size: number;
      customer_type: string;
      pos_reference: string | null;
      transaction_status: string;
      redeemed_by_name: string;
      redeemed_at: Date | string;
    }>(
      `SELECT r.id AS redemption_id, t.id AS transaction_id,
              ir.manual_code,
              COALESCE(rd.title, ir.snapshot_title) AS reward_title,
              ir.snapshot_title,
              c.name AS campaign_name,
              t.subtotal_cents, t.discount_cents, t.net_paid_cents, t.physical_cogs_cents,
              t.party_size, t.customer_type, t.pos_reference,
              t.status AS transaction_status,
              u.display_name AS redeemed_by_name,
              r.redeemed_at
         FROM bridge_redemptions r
         JOIN bridge_transactions t ON t.redemption_id = r.id AND t.merchant_id = r.merchant_id
         JOIN bridge_issued_rewards ir ON ir.id = r.issued_reward_id AND ir.merchant_id = r.merchant_id
         LEFT JOIN bridge_reward_definitions rd ON rd.id = ir.reward_definition_id AND rd.merchant_id = ir.merchant_id
         JOIN bridge_campaigns c ON c.id = t.campaign_id AND c.merchant_id = r.merchant_id
         JOIN bridge_users u ON u.id = r.redeemed_by_user_id
        WHERE r.merchant_id = $1
          ${locationFilter}
        ORDER BY r.redeemed_at DESC
        LIMIT $${queryParams.length}`,
      queryParams
    );

    return res.rows.map((r) => ({
      redemptionId: r.redemption_id,
      transactionId: r.transaction_id,
      manualCode: r.manual_code,
      rewardTitle: r.reward_title,
      issuedSnapshotTitle: r.snapshot_title !== r.reward_title ? r.snapshot_title : null,
      campaignName: r.campaign_name,
      subtotalCents: Number(r.subtotal_cents),
      discountCents: Number(r.discount_cents),
      netPaidCents: Number(r.net_paid_cents),
      physicalCogsCents: Number(r.physical_cogs_cents),
      partySize: Number(r.party_size),
      customerType: r.customer_type,
      posReference: r.pos_reference,
      transactionStatus: r.transaction_status,
      redeemedByName: r.redeemed_by_name,
      redeemedAtIso: toIso(r.redeemed_at),
    }));
  });
}

/**
 * Atomically records a transaction reversal distinguishing pre-fulfillment voids
 * (recoverable physical COGS) from post-consumption refunds (incurred physical COGS).
 * Enforces elevated role (`baratrust_admin` or `merchant_owner`) when `actorRole` is provided.
 */
export async function recordTransactionReversal(
  adapter: BridgeTransactionAdapter,
  input: AtomicReversalInput
): Promise<{
  reversalId: string;
  newStatus: 'voided' | 'refunded';
  recoveredCogsCents: number;
  incurredCogsCents: number;
  idempotentReplay: boolean;
}> {
  if (input.actorRole && input.actorRole === 'merchant_employee') {
    throw new BridgeAuthorizationError(
      'Financial reversals require Merchant Owner or BaraTrust Administrator authorization.'
    );
  }

  return withBridgeTransaction(adapter, async (tx) => {
    const existingRev = await tx.query<{
      id: string;
      transaction_id: string;
      reversal_type: string;
      recovered_cogs_cents: number;
      incurred_cogs_cents: number;
    }>(
      `SELECT id, transaction_id, reversal_type, recovered_cogs_cents, incurred_cogs_cents
         FROM bridge_transaction_reversals
        WHERE merchant_id = $1 AND idempotency_key = $2`,
      [input.merchantId, input.idempotencyKey]
    );
    if (existingRev.rows[0]) {
      const prior = existingRev.rows[0];
      if (
        prior.transaction_id !== input.transactionId ||
        prior.reversal_type !== input.reversalType
      ) {
        throw new BridgeIdempotencyConflictError(
          'Idempotency key was already used for a different transaction reversal.'
        );
      }
      return {
        reversalId: prior.id,
        newStatus: prior.reversal_type === 'void_recoverable' ? 'voided' : 'refunded',
        recoveredCogsCents: Number(prior.recovered_cogs_cents),
        incurredCogsCents: Number(prior.incurred_cogs_cents),
        idempotentReplay: true,
      };
    }

    const txRows = await tx.query<{
      id: string;
      location_id: string;
      status: string;
      physical_cogs_cents: number;
    }>(
      `SELECT id, location_id, status, physical_cogs_cents
         FROM bridge_transactions
        WHERE id = $1 AND merchant_id = $2
        FOR UPDATE`,
      [input.transactionId, input.merchantId]
    );

    const row = txRows.rows[0];
    if (!row) {
      throw new Error('Transaction not found for merchant.');
    }
    if (input.scopedLocationId && row.location_id !== input.scopedLocationId) {
      throw new BridgeAuthorizationError(
        'Cross-location transaction reversal is not permitted for location-restricted staff.'
      );
    }
    if (row.status !== 'completed') {
      throw new Error(`Cannot reverse transaction in status '${row.status}'.`);
    }

    const isVoid = input.reversalType === 'void_recoverable';
    const newStatus: 'voided' | 'refunded' = isVoid ? 'voided' : 'refunded';
    const recoveredCogsCents = isVoid ? Number(row.physical_cogs_cents) : 0;
    const incurredCogsCents = isVoid ? 0 : Number(row.physical_cogs_cents);

    await tx.query(
      `UPDATE bridge_transactions SET status = $1 WHERE id = $2 AND merchant_id = $3`,
      [newStatus, input.transactionId, input.merchantId]
    );

    const revInsert = await tx.query<{ id: string }>(
      `INSERT INTO bridge_transaction_reversals (
         transaction_id, merchant_id, reversal_type,
         recovered_cogs_cents, incurred_cogs_cents,
         reason, actor_user_id, idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        input.transactionId,
        input.merchantId,
        input.reversalType,
        recoveredCogsCents,
        incurredCogsCents,
        input.reason,
        input.actorUserId,
        input.idempotencyKey,
      ]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId: input.actorUserId,
      eventType: isVoid ? 'transaction.voided' : 'transaction.refunded',
      entityType: 'bridge_transaction_reversals',
      entityId: revInsert.rows[0].id,
      metadata: {
        transactionId: input.transactionId,
        recoveredCogsCents,
        incurredCogsCents,
      },
    });

    return {
      reversalId: revInsert.rows[0].id,
      newStatus,
      recoveredCogsCents,
      incurredCogsCents,
      idempotentReplay: false,
    };
  });
}
