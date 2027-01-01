import { z } from 'zod';
import {
  withBridgeTransaction,
  type BridgeTransactionAdapter,
} from '@/db/bridge-pool';
import {
  BridgeDateRangeValidationError,
  hasObviouslyInvertedDateRange,
  isValidStrictIsoDateOrTimestamp,
  resolveBridgeDateRangeBoundaries,
} from '@/lib/bridge/calendar';
import {
  canTransitionCampaignStatus,
  isValidIanaTimezone,
  type BridgeCampaignStatus,
} from '@/lib/bridge/campaign-config';
import {
  appendBridgeAuditEventTx,
  BridgeAuthorizationError,
} from '@/lib/bridge/transactions';
import { resolveBridgeRuntimeEnvironmentMode } from '@/lib/bridge/runtime-environment';
import { STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE } from '@/lib/bridge/staging-cooldown-override';
import {
  loadMerchantDashboardAnalyticsTx,
  type MerchantDashboardAnalyticsPayload,
} from '@/lib/bridge/analytics-ledger';
import type { FinancialModelingAssumptions } from '@/lib/bridge/financials';
import {
  resolveCustomerFacingReviewerName,
  type BridgeReportApprovalKind,
  type OperatorReportCommentary,
  type StoredBridgeCampaignReport,
} from '@/lib/bridge/report-pdf';
export { resolveCustomerFacingReviewerName };
import type { BiCampaignAssessment } from '@/lib/bridge/intelligence';

/**
 * BaraTrust Bridge — Operator Campaign Management, Staff Access,
 * Delivery Time Tracking & Report Snapshot Persistence Service (Phase 3D)
 */

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const BRIDGE_BUSINESS_OBJECTIVES = [
  'increase_slow_period_traffic',
  'encourage_first_time_visits',
  'increase_repeat_visits',
  'increase_avg_transaction',
  'promote_specific_products',
  'encourage_loyalty_enrollment',
] as const;

export const BRIDGE_LOYALTY_MODES = ['existing_program', 'baratrust_assisted', 'none'] as const;

export const createMerchantSchema = z.object({
  slug: z.string().trim().regex(SLUG_RE, 'Merchant slug must be lowercase kebab-case.'),
  businessName: z.string().trim().min(2).max(120),
  industryLabel: z.string().trim().min(2).max(80),
  tagline: z.string().trim().max(180).default(''),
  logoUrl: z.string().trim().url().optional().or(z.literal('')),
  primaryColor: z.string().regex(HEX_COLOR_RE).default('#143B2E'),
  accentColor: z.string().regex(HEX_COLOR_RE).default('#D97706'),
  surfaceColor: z.string().regex(HEX_COLOR_RE).default('#FAF7F0'),
  internalNotes: z.string().trim().max(2000).default(''),
  initialLocation: z.object({
    name: z.string().trim().min(2).max(120),
    addressLine: z.string().trim().max(160).default(''),
    city: z.string().trim().max(80).default(''),
    state: z.string().trim().max(40).default(''),
    postalCode: z.string().trim().max(20).default(''),
    businessTimezone: z
      .string()
      .refine(isValidIanaTimezone, 'Invalid IANA timezone.')
      .default('America/Kentucky/Louisville'),
  }),
});

export const updateMerchantSchema = z.object({
  merchantId: z.string().uuid(),
  businessName: z.string().trim().min(2).max(120).optional(),
  industryLabel: z.string().trim().min(2).max(80).optional(),
  tagline: z.string().trim().max(180).optional(),
  primaryColor: z.string().regex(HEX_COLOR_RE).optional(),
  accentColor: z.string().regex(HEX_COLOR_RE).optional(),
  surfaceColor: z.string().regex(HEX_COLOR_RE).optional(),
  status: z.enum(['active', 'suspended', 'offboarded', 'archived']).optional(),
  internalNotes: z.string().trim().max(2000).optional(),
});

export const createLocationSchema = z.object({
  merchantId: z.string().uuid(),
  name: z.string().trim().min(2).max(120),
  addressLine: z.string().trim().max(160).default(''),
  city: z.string().trim().max(80).default(''),
  state: z.string().trim().max(40).default(''),
  postalCode: z.string().trim().max(20).default(''),
  businessTimezone: z
    .string()
    .refine(isValidIanaTimezone, 'Invalid IANA timezone.')
    .default('America/Kentucky/Louisville'),
});

export const campaignRewardInputSchema = z
  .object({
    codePrefix: z.string().trim().min(2).max(10).default('BT'),
    title: z.string().trim().min(2).max(120),
    subtitle: z.string().trim().max(260).default(''),
    badgeLabel: z.string().trim().min(1).max(40).default('Featured Offer'),
    isPriceDiscount: z.boolean().default(false),
    retailValueCents: z.number().int().min(0),
    discountCents: z.number().int().min(0),
    physicalCogsCents: z.number().int().min(0),
    minSpendCents: z.number().int().min(0),
    distributionWeight: z.number().int().min(1).max(100).default(100),
    maxInventory: z.number().int().min(1).max(10000),
    terms: z.array(z.string().trim().min(1)).min(1),
  })
  .superRefine((r, ctx) => {
    if (r.isPriceDiscount && r.physicalCogsCents !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['physicalCogsCents'],
        message: 'Price-discount rewards must have physicalCogsCents = 0 to prevent double counting.',
      });
    }
    if (r.isPriceDiscount && r.discountCents <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discountCents'],
        message: 'Price-discount rewards require a positive discountCents value.',
      });
    }
    if (!r.isPriceDiscount && r.discountCents !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discountCents'],
        message:
          'Complimentary physical-item rewards must have discountCents = 0 to prevent unintended bill discounts and double counting.',
      });
    }
  });

export const createGuidedCampaignSchema = z
  .object({
    merchantId: z.string().uuid(),
    locationId: z.string().uuid(),
    slug: z.string().trim().regex(SLUG_RE, 'Campaign slug must be lowercase kebab-case.'),
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().max(600).default(''),
    businessObjective: z.enum(BRIDGE_BUSINESS_OBJECTIVES),
    experienceTemplate: z.enum(['guaranteed-offer', 'mystery-lantern']),
    allowRandomizedLive: z.boolean().default(false),
    loyaltyMode: z.enum(BRIDGE_LOYALTY_MODES).default('none'),
    businessTimezone: z
      .string()
      .refine(isValidIanaTimezone, 'Invalid IANA timezone.')
      .default('America/Kentucky/Louisville'),
    startsAtIso: z.string().datetime({ offset: true }),
    endsAtIso: z.string().datetime({ offset: true }),
    eligibleWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    windowStartMinute: z.number().int().min(0).max(1439),
    windowEndMinute: z.number().int().min(1).max(1440),
    headline: z.string().trim().min(3).max(140),
    subheadline: z.string().trim().max(260).default(''),
    ctaLabel: z.string().trim().min(2).max(60).default('Claim Offer'),
    termsSummary: z.string().trim().max(1000).default(''),
    rewardExpiryDays: z.number().int().min(1).max(365).default(7),
    participationPolicy: z
      .enum([
        'one_per_campaign',
        'rolling_24h',
        'merchant_calendar_day',
        'weekly',
        'custom_cooldown',
        'demo_mode',
      ])
      .default('rolling_24h'),
    cooldownSeconds: z.number().int().min(0).default(86400),
    allowMultipleOutstanding: z.boolean().default(false),
    campaignIssuanceCap: z.number().int().min(1).nullable().default(null),
    maxPromotionalExposureCents: z.number().int().min(0),
    budgetWarningThresholdBps: z.number().int().min(100).max(10000).default(8000),
    existingRewardPolicyOnStop: z
      .enum(['honor_issued_valid', 'suspend_all_redemptions'])
      .default('honor_issued_valid'),
    serviceFeeCents: z.number().int().min(0).default(49900),
    additionalMerchantExpensesCents: z.number().int().min(0).default(0),
    defaultIncrementalityBps: z.number().int().min(0).max(10000).default(6000),
    defaultMarginBps: z.number().int().min(0).max(10000).default(6500),
    internalNotes: z.string().trim().max(2000).default(''),
    pulseContext: z.record(z.string(), z.string()).default({}),
    rewards: z.array(campaignRewardInputSchema).min(1).max(5),
    activateImmediately: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (Date.parse(data.endsAtIso) <= Date.parse(data.startsAtIso)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endsAtIso'],
        message: 'Campaign end date must be after start date.',
      });
    }
    if (data.windowEndMinute <= data.windowStartMinute) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['windowEndMinute'],
        message: 'Redemption window end time must be after start time.',
      });
    }
    const maxRewardExposure = data.rewards.reduce(
      (sum, r) => sum + (r.isPriceDiscount ? r.discountCents : r.physicalCogsCents) * r.maxInventory,
      0
    );
    if (maxRewardExposure > data.maxPromotionalExposureCents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxPromotionalExposureCents'],
        message: `Maximum reward exposure (${maxRewardExposure} cents) exceeds configured cap (${data.maxPromotionalExposureCents} cents).`,
      });
    }
    if (
      data.activateImmediately &&
      data.experienceTemplate === 'mystery-lantern' &&
      !data.allowRandomizedLive
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowRandomizedLive'],
        message:
          'Randomized mystery-lantern campaigns cannot be activated immediately unless allowRandomizedLive is explicitly enabled.',
      });
    }
  });

export type CreateGuidedCampaignInput = z.infer<typeof createGuidedCampaignSchema>;

export async function createMerchantWithLocation(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  rawInput: z.infer<typeof createMerchantSchema>
) {
  const input = createMerchantSchema.parse(rawInput);
  return withBridgeTransaction(adapter, async (tx) => {
    const mRes = await tx.query<{ id: string; slug: string; business_name: string }>(
      `INSERT INTO bridge_merchants (
         slug, business_name, industry_label, tagline, logo_url,
         primary_color, accent_color, surface_color, status, internal_notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9)
       RETURNING id, slug, business_name`,
      [
        input.slug,
        input.businessName,
        input.industryLabel,
        input.tagline,
        input.logoUrl || null,
        input.primaryColor,
        input.accentColor,
        input.surfaceColor,
        input.internalNotes,
      ]
    );
    const merchant = mRes.rows[0];

    const lRes = await tx.query<{ id: string; name: string }>(
      `INSERT INTO bridge_locations (
         merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)
       RETURNING id, name`,
      [
        merchant.id,
        input.initialLocation.name,
        input.initialLocation.addressLine,
        input.initialLocation.city,
        input.initialLocation.state,
        input.initialLocation.postalCode,
        input.initialLocation.businessTimezone,
      ]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: merchant.id,
      actorUserId,
      eventType: 'merchant_created',
      entityType: 'bridge_merchant',
      entityId: merchant.id,
      metadata: { slug: merchant.slug, locationId: lRes.rows[0].id },
    });

    return {
      merchantId: merchant.id,
      slug: merchant.slug,
      businessName: merchant.business_name,
      locationId: lRes.rows[0].id,
      locationName: lRes.rows[0].name,
    };
  });
}

export async function updateMerchantRecord(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  rawInput: z.infer<typeof updateMerchantSchema>
) {
  const input = updateMerchantSchema.parse(rawInput);
  return withBridgeTransaction(adapter, async (tx) => {
    const res = await tx.query<{ id: string; status: string; business_name: string }>(
      `UPDATE bridge_merchants
          SET business_name = COALESCE($2, business_name),
              industry_label = COALESCE($3, industry_label),
              tagline = COALESCE($4, tagline),
              primary_color = COALESCE($5, primary_color),
              accent_color = COALESCE($6, accent_color),
              surface_color = COALESCE($7, surface_color),
              status = COALESCE($8, status),
              archived_at = CASE WHEN $8 = 'archived' THEN NOW() WHEN $8 IS NOT NULL THEN NULL ELSE archived_at END,
              internal_notes = COALESCE($9, internal_notes),
              updated_at = NOW()
        WHERE id = $1
        RETURNING id, status, business_name`,
      [
        input.merchantId,
        input.businessName ?? null,
        input.industryLabel ?? null,
        input.tagline ?? null,
        input.primaryColor ?? null,
        input.accentColor ?? null,
        input.surfaceColor ?? null,
        input.status ?? null,
        input.internalNotes ?? null,
      ]
    );
    const updated = res.rows[0];
    if (!updated) throw new Error('Merchant not found.');

    let revokedStaffCount = 0;
    if (
      input.status === 'archived' ||
      input.status === 'suspended' ||
      input.status === 'offboarded'
    ) {
      const revRes = await tx.query<{ id: string }>(
        `UPDATE bridge_staff_memberships
            SET is_active = false,
                revoked_at = COALESCE(revoked_at, NOW()),
                updated_at = NOW()
          WHERE merchant_id = $1 AND is_active = true
          RETURNING id`,
        [updated.id]
      );
      revokedStaffCount = revRes.rows.length;

      if (input.status === 'archived' || input.status === 'offboarded') {
        await tx.query(
          `UPDATE bridge_campaigns
              SET status = 'paused',
                  paused_at = COALESCE(paused_at, NOW()),
                  updated_at = NOW()
            WHERE merchant_id = $1 AND status = 'active'`,
          [updated.id]
        );
      }
    }

    await appendBridgeAuditEventTx(tx, {
      merchantId: updated.id,
      actorUserId,
      eventType:
        input.status === 'archived'
          ? 'merchant_archived'
          : input.status === 'offboarded'
            ? 'merchant_offboarded'
            : input.status === 'suspended'
              ? 'merchant_suspended'
              : 'merchant_updated',
      entityType: 'bridge_merchant',
      entityId: updated.id,
      metadata: { status: updated.status, revokedStaffCount },
    });

    return updated;
  });
}

export async function createMerchantLocation(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  rawInput: z.infer<typeof createLocationSchema>
) {
  const input = createLocationSchema.parse(rawInput);
  return withBridgeTransaction(adapter, async (tx) => {
    const res = await tx.query<{ id: string; name: string }>(
      `INSERT INTO bridge_locations (
         merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)
       RETURNING id, name`,
      [
        input.merchantId,
        input.name,
        input.addressLine,
        input.city,
        input.state,
        input.postalCode,
        input.businessTimezone,
      ]
    );
    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId,
      eventType: 'location_created',
      entityType: 'bridge_location',
      entityId: res.rows[0].id,
      metadata: { name: input.name, timezone: input.businessTimezone },
    });
    return res.rows[0];
  });
}

export async function createGuidedCampaign(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  rawInput: CreateGuidedCampaignInput
) {
  const input = createGuidedCampaignSchema.parse(rawInput);
  return withBridgeTransaction(adapter, async (tx) => {
    const locRes = await tx.query<{
      id: string;
      is_active: boolean;
      merchant_status: string;
    }>(
      `SELECT l.id, l.is_active, m.status AS merchant_status
         FROM bridge_locations l
         JOIN bridge_merchants m ON m.id = l.merchant_id
        WHERE l.id = $1 AND l.merchant_id = $2`,
      [input.locationId, input.merchantId]
    );
    const location = locRes.rows[0];
    if (!location) {
      throw new Error('Selected location does not belong to this merchant.');
    }
    if (location.merchant_status !== 'active') {
      throw new Error('Cannot create a campaign for an inactive merchant.');
    }
    if (!location.is_active) {
      throw new Error('Cannot create a campaign for an inactive merchant location.');
    }

    const status: BridgeCampaignStatus = input.activateImmediately ? 'active' : 'draft';
    const campRes = await tx.query<{ id: string; slug: string; status: string }>(
      `INSERT INTO bridge_campaigns (
         merchant_id, location_id, slug, name, description, business_objective,
         experience_template, status, is_primary_for_merchant, allow_randomized_live,
         loyalty_mode, business_timezone, starts_at, ends_at,
         max_promotional_exposure_cents, campaign_issuance_cap,
         budget_warning_threshold_bps, existing_reward_policy_on_stop,
         approved_by_user_id, approved_at, internal_notes,
         additional_merchant_expenses_cents, pulse_context_json
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, false, $9,
         $10, $11, $12::timestamptz, $13::timestamptz,
         $14, $15, $16, $17,
         $18, $19, $20, $21, $22::jsonb
       )
       RETURNING id, slug, status`,
      [
        input.merchantId,
        input.locationId,
        input.slug,
        input.name,
        input.description,
        input.businessObjective,
        input.experienceTemplate,
        status,
        input.allowRandomizedLive,
        input.loyaltyMode,
        input.businessTimezone,
        input.startsAtIso,
        input.endsAtIso,
        input.maxPromotionalExposureCents,
        input.campaignIssuanceCap,
        input.budgetWarningThresholdBps,
        input.existingRewardPolicyOnStop,
        input.activateImmediately ? actorUserId : null,
        input.activateImmediately ? new Date().toISOString() : null,
        input.internalNotes,
        input.additionalMerchantExpensesCents,
        JSON.stringify(input.pulseContext),
      ]
    );
    const camp = campRes.rows[0];

    await tx.query(
      `INSERT INTO bridge_campaign_configs (
         campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
         headline, subheadline, cta_label, service_fee_cents,
         default_incrementality_bps, default_margin_bps,
         participation_policy, cooldown_seconds, allow_multiple_outstanding,
         reward_expiry_days, terms_summary
       )
       VALUES (
         $1, $2, $3::jsonb, $4, $5,
         $6, $7, $8, $9,
         $10, $11,
         $12, $13, $14,
         $15, $16
       )`,
      [
        camp.id,
        input.merchantId,
        JSON.stringify(input.eligibleWeekdays),
        input.windowStartMinute,
        input.windowEndMinute,
        input.headline,
        input.subheadline,
        input.ctaLabel,
        input.serviceFeeCents,
        input.defaultIncrementalityBps,
        input.defaultMarginBps,
        input.participationPolicy,
        input.cooldownSeconds,
        input.allowMultipleOutstanding,
        input.rewardExpiryDays,
        input.termsSummary,
      ]
    );

    const createdRewards: Array<{ id: string; title: string }> = [];
    for (const r of input.rewards) {
      const rRes = await tx.query<{ id: string; title: string }>(
        `INSERT INTO bridge_reward_definitions (
           campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
           is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
           min_spend_cents, distribution_weight, max_inventory, issued_count, terms_json, is_active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14::jsonb, true)
         RETURNING id, title`,
        [
          camp.id,
          input.merchantId,
          r.codePrefix.toUpperCase(),
          r.title,
          r.subtitle,
          r.badgeLabel,
          r.isPriceDiscount,
          r.retailValueCents,
          r.discountCents,
          r.physicalCogsCents,
          r.minSpendCents,
          r.distributionWeight,
          r.maxInventory,
          JSON.stringify(r.terms),
        ]
      );
      createdRewards.push(rRes.rows[0]);
    }

    // Seed default internal $499 operator economics record
    await tx.query(
      `INSERT INTO bridge_operator_economics (merchant_id, campaign_id, campaign_revenue_cents)
       VALUES ($1, $2, $3)
       ON CONFLICT (campaign_id) DO NOTHING`,
      [input.merchantId, camp.id, input.serviceFeeCents]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: input.merchantId,
      actorUserId,
      eventType: input.activateImmediately ? 'campaign_created_and_activated' : 'campaign_created_draft',
      entityType: 'bridge_campaign',
      entityId: camp.id,
      metadata: { slug: camp.slug, rewardCount: createdRewards.length, objective: input.businessObjective },
    });

    return { campaignId: camp.id, slug: camp.slug, status: camp.status, rewards: createdRewards };
  });
}

export async function duplicateCampaignAsDraft(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  sourceCampaignId: string,
  newSlug: string,
  newName: string
) {
  const cleanSlug = newSlug.trim();
  const cleanName = newName.trim();
  if (!SLUG_RE.test(cleanSlug)) {
    throw new Error('Duplicate campaign slug must be lowercase kebab-case.');
  }
  if (cleanName.length < 2 || cleanName.length > 120) {
    throw new Error('Duplicate campaign name must be between 2 and 120 characters.');
  }
  return withBridgeTransaction(adapter, async (tx) => {
    const srcRes = await tx.query<Record<string, unknown>>(
      `SELECT c.*, m.status AS merchant_status, l.is_active AS location_active
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
        WHERE c.id = $1`,
      [sourceCampaignId]
    );
    const src = srcRes.rows[0];
    if (!src) throw new Error('Source campaign not found.');
    if (src.merchant_status !== 'active') {
      throw new Error('Cannot duplicate a campaign belonging to an inactive merchant.');
    }
    if (!src.location_active) {
      throw new Error('Cannot duplicate a campaign belonging to an inactive location.');
    }

    const cfgRes = await tx.query<Record<string, unknown>>(
      `SELECT * FROM bridge_campaign_configs WHERE campaign_id = $1`,
      [sourceCampaignId]
    );
    const cfg = cfgRes.rows[0];

    const newCampRes = await tx.query<{ id: string; slug: string }>(
      `INSERT INTO bridge_campaigns (
         merchant_id, location_id, slug, name, description, business_objective,
         experience_template, status, is_primary_for_merchant, allow_randomized_live,
         loyalty_mode, business_timezone, starts_at, ends_at,
         max_promotional_exposure_cents, campaign_issuance_cap,
         budget_warning_threshold_bps, existing_reward_policy_on_stop,
         internal_notes, additional_merchant_expenses_cents, pulse_context_json
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, 'draft', false, $8,
         $9, $10, $11, $12,
         $13, $14, $15, $16,
         $17, $18, $19::jsonb
       )
       RETURNING id, slug`,
      [
        src.merchant_id,
        src.location_id,
        cleanSlug,
        cleanName,
        src.description ?? '',
        src.business_objective ?? 'increase_slow_period_traffic',
        src.experience_template,
        Boolean(src.allow_randomized_live),
        src.loyalty_mode ?? 'none',
        src.business_timezone,
        src.starts_at,
        src.ends_at,
        src.max_promotional_exposure_cents,
        src.campaign_issuance_cap ?? null,
        src.budget_warning_threshold_bps ?? 8000,
        src.existing_reward_policy_on_stop ?? 'honor_issued_valid',
        `Duplicated from ${String(src.name)}`,
        src.additional_merchant_expenses_cents ?? 0,
        JSON.stringify(src.pulse_context_json ?? {}),
      ]
    );
    const newCamp = newCampRes.rows[0];

    if (cfg) {
      await tx.query(
        `INSERT INTO bridge_campaign_configs (
           campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
           headline, subheadline, cta_label, service_fee_cents,
           default_incrementality_bps, default_margin_bps,
           participation_policy, cooldown_seconds, allow_multiple_outstanding,
           reward_expiry_days, terms_summary
         )
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          newCamp.id,
          src.merchant_id,
          JSON.stringify(cfg.eligible_weekdays ?? [3]),
          cfg.window_start_minute,
          cfg.window_end_minute,
          cfg.headline,
          cfg.subheadline ?? '',
          cfg.cta_label ?? 'Claim Offer',
          cfg.service_fee_cents ?? 49900,
          cfg.default_incrementality_bps ?? 6000,
          cfg.default_margin_bps ?? 6500,
          cfg.participation_policy ?? 'rolling_24h',
          cfg.cooldown_seconds ?? 86400,
          Boolean(cfg.allow_multiple_outstanding),
          cfg.reward_expiry_days ?? 7,
          cfg.terms_summary ?? '',
        ]
      );
    }

    const rRes = await tx.query<Record<string, unknown>>(
      `SELECT * FROM bridge_reward_definitions WHERE campaign_id = $1`,
      [sourceCampaignId]
    );
    for (const r of rRes.rows) {
      await tx.query(
        `INSERT INTO bridge_reward_definitions (
           campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
           is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
           min_spend_cents, distribution_weight, max_inventory, issued_count, terms_json, is_active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14::jsonb, true)`,
        [
          newCamp.id,
          src.merchant_id,
          r.code_prefix,
          r.title,
          r.subtitle ?? '',
          r.badge_label ?? 'Featured Offer',
          Boolean(r.is_price_discount),
          r.retail_value_cents,
          r.discount_cents,
          r.physical_cogs_cents,
          r.min_spend_cents,
          r.distribution_weight,
          r.max_inventory,
          JSON.stringify(r.terms_json ?? []),
        ]
      );
    }

    await tx.query(
      `INSERT INTO bridge_operator_economics (merchant_id, campaign_id, campaign_revenue_cents)
       VALUES ($1, $2, $3)
       ON CONFLICT (campaign_id) DO NOTHING`,
      [src.merchant_id, newCamp.id, Number(cfg?.service_fee_cents ?? 49900)]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: String(src.merchant_id),
      actorUserId,
      eventType: 'campaign_duplicated',
      entityType: 'bridge_campaign',
      entityId: newCamp.id,
      metadata: { sourceCampaignId, newSlug },
    });

    return newCamp;
  });
}

export async function transitionCampaignLifecycle(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    campaignId: string;
    merchantId?: string;
    scopedLocationId?: string | null;
    action: 'approve_and_activate' | 'schedule' | 'pause' | 'resume' | 'emergency_stop' | 'end' | 'archive';
    reason?: string;
    existingRewardPolicyOnStop?: 'honor_issued_valid' | 'suspend_all_redemptions';
  }
) {
  return withBridgeTransaction(adapter, async (tx) => {
    const campRes = await tx.query<{
      id: string;
      merchant_id: string;
      location_id: string;
      status: BridgeCampaignStatus;
      name: string;
      experience_template: string;
      allow_randomized_live: boolean;
      merchant_status: string;
      location_active: boolean;
    }>(
      `SELECT c.id, c.merchant_id, c.location_id, c.status, c.name,
              c.experience_template, c.allow_randomized_live,
              m.status AS merchant_status, l.is_active AS location_active
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
        WHERE c.id = $1 AND ($2::uuid IS NULL OR c.merchant_id = $2::uuid)
        FOR UPDATE OF c`,
      [params.campaignId, params.merchantId ?? null]
    );
    const camp = campRes.rows[0];
    if (!camp) throw new Error('Campaign not found or access denied.');
    if (params.scopedLocationId && camp.location_id !== params.scopedLocationId) {
      throw new BridgeAuthorizationError(
        'Cross-location campaign modification is not permitted for location-restricted staff.'
      );
    }

    let nextStatus: BridgeCampaignStatus;
    if (params.action === 'approve_and_activate' || params.action === 'resume') {
      nextStatus = 'active';
    } else if (params.action === 'schedule') {
      nextStatus = 'scheduled';
    } else if (params.action === 'pause' || params.action === 'emergency_stop') {
      nextStatus = 'paused';
    } else if (params.action === 'end') {
      nextStatus = 'ended';
    } else {
      nextStatus = 'archived';
    }

    if (nextStatus === 'active') {
      if (camp.merchant_status !== 'active') {
        throw new Error('Cannot activate or resume a campaign for an inactive merchant.');
      }
      if (!camp.location_active) {
        throw new Error('Cannot activate or resume a campaign for an inactive location.');
      }
      if (camp.experience_template === 'mystery-lantern' && !camp.allow_randomized_live) {
        throw new Error(
          'Randomized mystery-lantern campaigns cannot be activated unless allowRandomizedLive is explicitly enabled.'
        );
      }
    }

    if (params.action !== 'emergency_stop' && camp.status !== nextStatus && !canTransitionCampaignStatus(camp.status, nextStatus)) {
      throw new Error(`Invalid campaign transition from "${camp.status}" to "${nextStatus}".`);
    }

    await tx.query(
      `UPDATE bridge_campaigns
          SET status = $2,
              paused_at = CASE WHEN $2 = 'paused' THEN NOW() WHEN $2 = 'active' THEN NULL ELSE paused_at END,
              approved_by_user_id = CASE WHEN $3 = 'approve_and_activate' THEN $4 ELSE approved_by_user_id END,
              approved_at = CASE WHEN $3 = 'approve_and_activate' THEN NOW() ELSE approved_at END,
              emergency_stopped_at = CASE WHEN $3 = 'emergency_stop' THEN NOW() ELSE emergency_stopped_at END,
              emergency_stop_reason = CASE WHEN $3 = 'emergency_stop' THEN $5 ELSE emergency_stop_reason END,
              existing_reward_policy_on_stop = COALESCE($6, existing_reward_policy_on_stop),
              updated_at = NOW()
        WHERE id = $1`,
      [
        camp.id,
        nextStatus,
        params.action,
        actorUserId,
        params.reason ?? null,
        params.existingRewardPolicyOnStop ?? null,
      ]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: camp.merchant_id,
      actorUserId,
      eventType: `campaign_${params.action}`,
      entityType: 'bridge_campaign',
      entityId: camp.id,
      metadata: {
        fromStatus: camp.status,
        toStatus: nextStatus,
        reason: params.reason ?? null,
        existingRewardPolicyOnStop: params.existingRewardPolicyOnStop ?? null,
      },
    });

    return { campaignId: camp.id, previousStatus: camp.status, status: nextStatus };
  });
}

export async function updateRewardInventoryCap(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    rewardDefinitionId: string;
    maxInventory: number;
    maxPromotionalExposureCents?: number;
  }
) {
  return withBridgeTransaction(adapter, async (tx) => {
    const rdRes = await tx.query<{
      id: string;
      campaign_id: string;
      merchant_id: string;
      issued_count: number;
      max_inventory: number;
    }>(
      `SELECT id, campaign_id, merchant_id, issued_count, max_inventory
         FROM bridge_reward_definitions
        WHERE id = $1
        FOR UPDATE`,
      [params.rewardDefinitionId]
    );
    const rd = rdRes.rows[0];
    if (!rd) throw new Error('Reward definition not found.');
    if (!Number.isInteger(params.maxInventory) || params.maxInventory < 0) {
      throw new Error('Max inventory must be a non-negative integer.');
    }
    if (params.maxInventory < Number(rd.issued_count)) {
      throw new Error(
        `Cannot reduce max inventory (${params.maxInventory}) below already issued count (${rd.issued_count}).`
      );
    }

    let previousMaxExposureCents: number | null = null;
    if (params.maxPromotionalExposureCents !== undefined) {
      if (
        !Number.isInteger(params.maxPromotionalExposureCents) ||
        params.maxPromotionalExposureCents < 0
      ) {
        throw new Error('Max promotional exposure must be a non-negative integer (cents).');
      }
      const campRes = await tx.query<{
        id: string;
        max_promotional_exposure_cents: number;
        committed_exposure_cents: number;
      }>(
        `SELECT id, max_promotional_exposure_cents, committed_exposure_cents
           FROM bridge_campaigns
          WHERE id = $1
          FOR UPDATE`,
        [rd.campaign_id]
      );
      const camp = campRes.rows[0];
      if (!camp) throw new Error('Campaign not found.');
      if (params.maxPromotionalExposureCents < Number(camp.committed_exposure_cents)) {
        throw new Error(
          `Cannot reduce max promotional exposure (${params.maxPromotionalExposureCents} cents) below already committed exposure (${camp.committed_exposure_cents} cents).`
        );
      }
      previousMaxExposureCents = Number(camp.max_promotional_exposure_cents);
    }

    await tx.query(
      `UPDATE bridge_reward_definitions SET max_inventory = $2, updated_at = NOW() WHERE id = $1`,
      [rd.id, params.maxInventory]
    );

    if (params.maxPromotionalExposureCents !== undefined) {
      await tx.query(
        `UPDATE bridge_campaigns SET max_promotional_exposure_cents = $2, updated_at = NOW() WHERE id = $1`,
        [rd.campaign_id, params.maxPromotionalExposureCents]
      );
    }

    await appendBridgeAuditEventTx(tx, {
      merchantId: rd.merchant_id,
      actorUserId,
      eventType: 'reward_inventory_updated',
      entityType: 'bridge_reward_definition',
      entityId: rd.id,
      metadata: {
        previousMaxInventory: rd.max_inventory,
        newMaxInventory: params.maxInventory,
        ...(params.maxPromotionalExposureCents !== undefined
          ? {
              previousMaxPromotionalExposureCents: previousMaxExposureCents,
              newMaxPromotionalExposureCents: params.maxPromotionalExposureCents,
            }
          : {}),
      },
    });

    return { rewardDefinitionId: rd.id, maxInventory: params.maxInventory };
  });
}

export async function updateCampaignNotesAndPulseContext(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    campaignId: string;
    internalNotes?: string;
    additionalMerchantExpensesCents?: number;
    pulseContext?: Record<string, string>;
  }
) {
  if (
    params.additionalMerchantExpensesCents !== undefined &&
    (!Number.isInteger(params.additionalMerchantExpensesCents) ||
      params.additionalMerchantExpensesCents < 0)
  ) {
    throw new Error('Additional merchant expenses must be a non-negative integer (cents).');
  }
  return withBridgeTransaction(adapter, async (tx) => {
    const res = await tx.query<{ id: string; merchant_id: string }>(
      `UPDATE bridge_campaigns
          SET internal_notes = COALESCE($2, internal_notes),
              additional_merchant_expenses_cents = COALESCE($3, additional_merchant_expenses_cents),
              pulse_context_json = COALESCE($4::jsonb, pulse_context_json),
              updated_at = NOW()
        WHERE id = $1
        RETURNING id, merchant_id`,
      [
        params.campaignId,
        params.internalNotes ?? null,
        params.additionalMerchantExpensesCents ?? null,
        params.pulseContext ? JSON.stringify(params.pulseContext) : null,
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('Campaign not found.');

    await appendBridgeAuditEventTx(tx, {
      merchantId: row.merchant_id,
      actorUserId,
      eventType: 'campaign_notes_and_pulse_updated',
      entityType: 'bridge_campaign',
      entityId: row.id,
      metadata: {
        updatedPulseContext: Boolean(params.pulseContext),
        additionalMerchantExpensesCents: params.additionalMerchantExpensesCents ?? null,
      },
    });
    return row;
  });
}

export async function manageMerchantStaffAccess(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    merchantId: string;
    scopedLocationId?: string | null;
    action: 'upsert_member' | 'revoke_member' | 'reactivate_member';
    membershipId?: string;
    email?: string;
    displayName?: string;
    role?: 'merchant_owner' | 'merchant_manager' | 'merchant_employee';
    locationId?: string | null;
  }
) {
  return withBridgeTransaction(adapter, async (tx) => {
    if (params.action === 'revoke_member' || params.action === 'reactivate_member') {
      if (!params.membershipId) throw new Error('membershipId is required.');
      const targetRes = await tx.query<{
        id: string;
        user_id: string;
        role: string;
        location_id: string | null;
      }>(
        `SELECT id, user_id, role, location_id
           FROM bridge_staff_memberships
          WHERE id = $1 AND merchant_id = $2
          FOR UPDATE`,
        [params.membershipId, params.merchantId]
      );
      const target = targetRes.rows[0];
      if (!target) throw new Error('Staff membership not found for this merchant.');
      if (params.scopedLocationId && target.location_id !== params.scopedLocationId) {
        throw new BridgeAuthorizationError(
          'Cross-location staff modification is not permitted for location-restricted accounts.'
        );
      }

      const isActive = params.action === 'reactivate_member';
      const res = await tx.query<{ id: string; user_id: string; role: string }>(
        `UPDATE bridge_staff_memberships
            SET is_active = $3,
                revoked_at = CASE WHEN $3 = false THEN NOW() ELSE NULL END,
                updated_at = NOW()
          WHERE id = $1 AND merchant_id = $2
          RETURNING id, user_id, role`,
        [params.membershipId, params.merchantId, isActive]
      );
      if (!res.rows[0]) throw new Error('Staff membership not found for this merchant.');

      await appendBridgeAuditEventTx(tx, {
        merchantId: params.merchantId,
        actorUserId,
        eventType: isActive ? 'staff_access_reactivated' : 'staff_access_revoked',
        entityType: 'bridge_staff_membership',
        entityId: res.rows[0].id,
        metadata: { targetUserId: res.rows[0].user_id, role: res.rows[0].role },
      });
      return { membershipId: res.rows[0].id, isActive };
    }

    if (!params.email || !params.displayName || !params.role) {
      throw new Error('email, displayName, and role are required.');
    }
    if (params.scopedLocationId) {
      if (params.role === 'merchant_owner' || params.locationId !== params.scopedLocationId) {
        throw new BridgeAuthorizationError(
          'Location-restricted accounts can only assign non-owner staff to their own assigned location.'
        );
      }
    }
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanDisplayName = params.displayName.trim();

    if (params.locationId) {
      const locCheck = await tx.query<{ id: string }>(
        `SELECT id FROM bridge_locations WHERE id = $1 AND merchant_id = $2`,
        [params.locationId, params.merchantId]
      );
      if (!locCheck.rows[0]) {
        throw new Error('Selected location does not belong to this merchant.');
      }
    }

    // Prefer an existing bridge_users record matching this email (especially a real Clerk user ID)
    // so adding or updating staff via email never creates a duplicate phantom `clerk_local_*` row.
    const existingByEmail = await tx.query<{ id: string }>(
      `SELECT id
         FROM bridge_users
        WHERE LOWER(email) = $1
        ORDER BY (clerk_user_id NOT LIKE 'clerk_local_%') DESC, updated_at DESC
        LIMIT 1`,
      [cleanEmail]
    );

    let userId: string;
    if (existingByEmail.rows[0]) {
      if (params.scopedLocationId) {
        const existingMem = await tx.query<{ location_id: string | null }>(
          `SELECT location_id
             FROM bridge_staff_memberships
            WHERE merchant_id = $1 AND user_id = $2
            LIMIT 1`,
          [params.merchantId, existingByEmail.rows[0].id]
        );
        if (
          existingMem.rows[0] &&
          existingMem.rows[0].location_id !== params.scopedLocationId
        ) {
          throw new BridgeAuthorizationError(
            'Cannot modify an existing staff membership scoped to another location or all locations.'
          );
        }
      }
      const updatedUser = await tx.query<{ id: string }>(
        `UPDATE bridge_users
            SET display_name = $2,
                updated_at = NOW()
          WHERE id = $1
          RETURNING id`,
        [existingByEmail.rows[0].id, cleanDisplayName]
      );
      userId = updatedUser.rows[0].id;
    } else {
      const clerkUserId = `clerk_local_${cleanEmail.replace(/[^a-z0-9]/g, '_')}`;
      const uRes = await tx.query<{ id: string }>(
        `INSERT INTO bridge_users (clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ($1, $2, $3, false)
         ON CONFLICT (clerk_user_id) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = NOW()
         RETURNING id`,
        [clerkUserId, cleanEmail, cleanDisplayName]
      );
      userId = uRes.rows[0].id;
    }

    const mRes = await tx.query<{ id: string; role: string }>(
      `INSERT INTO bridge_staff_memberships (merchant_id, location_id, user_id, role, is_active, revoked_at)
       VALUES ($1, $2, $3, $4, true, NULL)
       ON CONFLICT (merchant_id, user_id) DO UPDATE SET
         role = EXCLUDED.role,
         location_id = EXCLUDED.location_id,
         is_active = true,
         revoked_at = NULL,
         updated_at = NOW()
       RETURNING id, role`,
      [params.merchantId, params.locationId ?? null, userId, params.role]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: params.merchantId,
      actorUserId,
      eventType: 'staff_access_granted',
      entityType: 'bridge_staff_membership',
      entityId: mRes.rows[0].id,
      metadata: { role: params.role, locationId: params.locationId ?? null },
    });

    return { membershipId: mRes.rows[0].id, userId, role: mRes.rows[0].role };
  });
}

export async function logOperatorDeliveryTime(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    merchantId: string;
    campaignId: string;
    activityCategory:
      | 'onboarding'
      | 'configuration'
      | 'design_preview'
      | 'qa_launch'
      | 'support'
      | 'reporting';
    minutesSpent: number;
    note?: string;
  }
) {
  const ALLOWED_ACTIVITY_CATEGORIES = new Set([
    'onboarding',
    'configuration',
    'design_preview',
    'qa_launch',
    'support',
    'reporting',
  ]);
  if (!ALLOWED_ACTIVITY_CATEGORIES.has(params.activityCategory)) {
    throw new Error('Invalid delivery activity category.');
  }
  if (!Number.isInteger(params.minutesSpent) || params.minutesSpent < 1 || params.minutesSpent > 1440) {
    throw new Error('minutesSpent must be an integer between 1 and 1440.');
  }
  return withBridgeTransaction(adapter, async (tx) => {
    const campCheck = await tx.query<{ id: string }>(
      `SELECT id FROM bridge_campaigns WHERE id = $1 AND merchant_id = $2`,
      [params.campaignId, params.merchantId]
    );
    if (!campCheck.rows[0]) {
      throw new Error('Campaign not found for this merchant.');
    }
    const res = await tx.query<{ id: string }>(
      `INSERT INTO bridge_operator_delivery_logs (
         merchant_id, campaign_id, actor_user_id, activity_category, minutes_spent, note
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        params.merchantId,
        params.campaignId,
        actorUserId,
        params.activityCategory,
        params.minutesSpent,
        params.note ?? '',
      ]
    );
    await appendBridgeAuditEventTx(tx, {
      merchantId: params.merchantId,
      actorUserId,
      eventType: 'operator_delivery_time_logged',
      entityType: 'bridge_operator_delivery_log',
      entityId: res.rows[0].id,
      metadata: {
        campaignId: params.campaignId,
        activityCategory: params.activityCategory,
        minutesSpent: params.minutesSpent,
      },
    });
    return { logId: res.rows[0].id };
  });
}

export async function resolveRedemptionReviewFlag(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: { transactionId: string; resolutionNote: string }
) {
  return withBridgeTransaction(adapter, async (tx) => {
    const res = await tx.query<{ id: string; merchant_id: string }>(
      `UPDATE bridge_transactions
          SET needs_review = false,
              review_note = $2
        WHERE id = $1
        RETURNING id, merchant_id`,
      [params.transactionId, params.resolutionNote]
    );
    if (!res.rows[0]) throw new Error('Transaction not found.');

    await appendBridgeAuditEventTx(tx, {
      merchantId: res.rows[0].merchant_id,
      actorUserId,
      eventType: 'redemption_review_resolved',
      entityType: 'bridge_transaction',
      entityId: res.rows[0].id,
      metadata: { resolutionNote: params.resolutionNote },
    });
    return res.rows[0];
  });
}

export async function recordReportPdfExportFailureAudit(
  adapter: BridgeTransactionAdapter,
  params: {
    merchantId: string;
    actorUserId: string;
    reportId: string;
    versionNumber: number;
    errorCode: string;
  }
): Promise<void> {
  await withBridgeTransaction(adapter, async (tx) => {
    await appendBridgeAuditEventTx(tx, {
      merchantId: params.merchantId,
      actorUserId: params.actorUserId,
      eventType: 'report_pdf_export_failed',
      entityType: 'bridge_campaign_report',
      entityId: params.reportId,
      metadata: {
        versionNumber: params.versionNumber,
        errorCode: params.errorCode,
      },
    });
  });
}

// =============================================================================
// HUMAN-REVIEWED MERCHANT REPORTS — DRAFT, EDIT, APPROVE IMMUTABLE SNAPSHOT
// =============================================================================

export async function createCampaignReportDraft(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    merchantId: string;
    campaignId: string;
    reportingPeriodStartIso?: string;
    reportingPeriodEndIso?: string;
    assumptionsOverride?: Partial<FinancialModelingAssumptions>;
    operatorCommentary?: Partial<OperatorReportCommentary>;
    isFictionalTestData?: boolean;
    now?: Date;
  }
): Promise<StoredBridgeCampaignReport> {
  const now = params.now ?? new Date();
  if (
    params.reportingPeriodStartIso &&
    !isValidStrictIsoDateOrTimestamp(params.reportingPeriodStartIso)
  ) {
    throw new BridgeDateRangeValidationError('Invalid reportingPeriodStartIso timestamp format.');
  }
  if (
    params.reportingPeriodEndIso &&
    !isValidStrictIsoDateOrTimestamp(params.reportingPeriodEndIso)
  ) {
    throw new BridgeDateRangeValidationError('Invalid reportingPeriodEndIso timestamp format.');
  }
  if (
    hasObviouslyInvertedDateRange(params.reportingPeriodStartIso, params.reportingPeriodEndIso)
  ) {
    throw new BridgeDateRangeValidationError(
      'Reporting period end date cannot be earlier than start date.'
    );
  }
  return withBridgeTransaction(adapter, async (tx) => {
    let dashboard: MerchantDashboardAnalyticsPayload | null;
    try {
      dashboard = await loadMerchantDashboardAnalyticsTx(tx, {
        merchantId: params.merchantId,
        campaignId: params.campaignId,
        dateFromIso: params.reportingPeriodStartIso ?? null,
        dateToIso: params.reportingPeriodEndIso ?? null,
        assumptionsOverride: params.assumptionsOverride,
        datasetScope: 'all',
        now,
      });
    } catch (err) {
      if (
        err instanceof BridgeDateRangeValidationError &&
        err.message === 'dateTo cannot be earlier than dateFrom.'
      ) {
        throw new BridgeDateRangeValidationError(
          'Reporting period end date cannot be earlier than start date.'
        );
      }
      throw err;
    }
    if (!dashboard) {
      throw new Error('Campaign not found for report generation.');
    }

    const verRes = await tx.query<{ next_ver: string }>(
      `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_ver
         FROM bridge_campaign_reports
        WHERE campaign_id = $1`,
      [params.campaignId]
    );
    const versionNumber = Number(verRes.rows[0].next_ver);

    const camp = dashboard.availableCampaigns.find((c) => c.id === params.campaignId);
    const resolvedPeriod = resolveBridgeDateRangeBoundaries({
      dateFromRaw: params.reportingPeriodStartIso ?? null,
      dateToRaw: params.reportingPeriodEndIso ?? null,
      timeZone: dashboard.scope.businessTimezone,
    });
    const periodStart = resolvedPeriod.dateFromIso || camp?.startsAtIso || now.toISOString();
    const periodEnd = resolvedPeriod.dateToIso || now.toISOString();

    const isFictional = params.isFictionalTestData ?? true;
    const commentary: OperatorReportCommentary = {
      executiveSummaryNote: params.operatorCommentary?.executiveSummaryNote ?? '',
      customRecommendationsNote: params.operatorCommentary?.customRecommendationsNote ?? '',
      merchantQuestionsNote: params.operatorCommentary?.merchantQuestionsNote ?? '',
      limitationsDisclosure: params.operatorCommentary?.limitationsDisclosure ?? '',
      ...(params.operatorCommentary?.preparedByDisplayName
        ? { preparedByDisplayName: params.operatorCommentary.preparedByDisplayName }
        : {}),
      ...(isFictional && params.operatorCommentary?.reviewerDisplayName
        ? { reviewerDisplayName: params.operatorCommentary.reviewerDisplayName }
        : {}),
    };

    const insRes = await tx.query<{ id: string; created_at: Date | string; updated_at: Date | string }>(
      `INSERT INTO bridge_campaign_reports (
         merchant_id, campaign_id, version_number, status,
         reporting_period_start, reporting_period_end,
         assumptions_json, frozen_snapshot_json, bi_assessment_json, operator_commentary_json,
         is_fictional_test_data, created_by_user_id, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, 'draft',
         $4::timestamptz, $5::timestamptz,
         $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
         $10, $11, $12::timestamptz, $12::timestamptz
       )
       RETURNING id, created_at, updated_at`,
      [
        params.merchantId,
        params.campaignId,
        versionNumber,
        periodStart,
        periodEnd,
        JSON.stringify(dashboard.financials.activeModel.assumptions),
        JSON.stringify(dashboard),
        JSON.stringify(dashboard.intelligence),
        JSON.stringify(commentary),
        isFictional,
        actorUserId,
        now.toISOString(),
      ]
    );

    const actorRes = await tx.query<{ display_name: string }>(
      `SELECT display_name FROM bridge_users WHERE id = $1`,
      [actorUserId]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: params.merchantId,
      actorUserId,
      eventType: 'report_draft_created',
      entityType: 'bridge_campaign_report',
      entityId: insRes.rows[0].id,
      metadata: { campaignId: params.campaignId, versionNumber },
    });

    const preparedByName =
      resolveCustomerFacingReviewerName(actorRes.rows[0]?.display_name ?? 'BaraTrust Operations Team', {
        isFictionalTestData: isFictional,
        configuredDisplayName: commentary.preparedByDisplayName,
      }) ?? 'BaraTrust Operations Team';

    return {
      id: insRes.rows[0].id,
      merchantId: params.merchantId,
      campaignId: params.campaignId,
      versionNumber,
      status: 'draft',
      reportingPeriodStartIso: periodStart,
      reportingPeriodEndIso: periodEnd,
      isFictionalTestData: isFictional,
      createdByName: preparedByName,
      approvedByName: null,
      approvedAtIso: null,
      createdAtIso: new Date(insRes.rows[0].created_at).toISOString(),
      updatedAtIso: new Date(insRes.rows[0].updated_at).toISOString(),
      frozenSnapshot: dashboard,
      biAssessment: dashboard.intelligence,
      operatorCommentary: commentary,
    };
  });
}

export async function updateDraftReportCommentary(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    reportId: string;
    operatorCommentary: Partial<OperatorReportCommentary>;
  }
) {
  return withBridgeTransaction(adapter, async (tx) => {
    const existingRes = await tx.query<{
      id: string;
      merchant_id: string;
      status: string;
      is_fictional_test_data: boolean;
      operator_commentary_json: OperatorReportCommentary;
    }>(
      `SELECT id, merchant_id, status, is_fictional_test_data, operator_commentary_json
         FROM bridge_campaign_reports
        WHERE id = $1
        FOR UPDATE`,
      [params.reportId]
    );
    const existing = existingRes.rows[0];
    if (!existing) throw new Error('Report not found.');
    if (existing.status !== 'draft') {
      throw new Error(
        'Approved or superseded reports are immutable. Create a new report version to record corrections.'
      );
    }

    const isFictional = Boolean(existing.is_fictional_test_data);
    const sanitizedPatch: Partial<OperatorReportCommentary> = {};
    if (typeof params.operatorCommentary.executiveSummaryNote === 'string') {
      sanitizedPatch.executiveSummaryNote = params.operatorCommentary.executiveSummaryNote;
    }
    if (typeof params.operatorCommentary.customRecommendationsNote === 'string') {
      sanitizedPatch.customRecommendationsNote = params.operatorCommentary.customRecommendationsNote;
    }
    if (typeof params.operatorCommentary.merchantQuestionsNote === 'string') {
      sanitizedPatch.merchantQuestionsNote = params.operatorCommentary.merchantQuestionsNote;
    }
    if (typeof params.operatorCommentary.limitationsDisclosure === 'string') {
      sanitizedPatch.limitationsDisclosure = params.operatorCommentary.limitationsDisclosure;
    }
    if (typeof params.operatorCommentary.preparedByDisplayName === 'string') {
      sanitizedPatch.preparedByDisplayName = params.operatorCommentary.preparedByDisplayName;
    }
    if (isFictional && typeof params.operatorCommentary.reviewerDisplayName === 'string') {
      sanitizedPatch.reviewerDisplayName = params.operatorCommentary.reviewerDisplayName;
    }

    const merged: OperatorReportCommentary = {
      ...existing.operator_commentary_json,
      ...sanitizedPatch,
    };
    delete merged.humanReviewConfirmed;
    delete merged.approvalKind;
    delete merged.authenticatedReviewerName;
    if (!isFictional) {
      delete merged.reviewerDisplayName;
    }

    await tx.query(
      `UPDATE bridge_campaign_reports
          SET operator_commentary_json = $2::jsonb, updated_at = NOW()
        WHERE id = $1`,
      [existing.id, JSON.stringify(merged)]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: existing.merchant_id,
      actorUserId,
      eventType: 'report_draft_edited',
      entityType: 'bridge_campaign_report',
      entityId: existing.id,
      metadata: {},
    });

    return { reportId: existing.id, operatorCommentary: merged };
  });
}

export async function approveCampaignReport(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  reportId: string,
  options?: {
    approvedAt?: Date;
    confirmHumanReview?: boolean;
    confirmedReportId?: string;
    reviewerDisplayName?: string;
  }
): Promise<StoredBridgeCampaignReport> {
  if (options?.confirmHumanReview !== true) {
    throw new Error(
      'Explicit human review confirmation is required before approving a report.'
    );
  }
  if (!options?.confirmedReportId || options.confirmedReportId !== reportId) {
    throw new Error(
      'Human review confirmation must be explicitly bound to the exact target reportId.'
    );
  }
  const approvedAt = options?.approvedAt ?? new Date();
  return withBridgeTransaction(adapter, async (tx) => {
    const actorRes = await tx.query<{
      id: string;
      display_name: string;
      is_baratrust_admin: boolean;
    }>(
      `SELECT id, display_name, is_baratrust_admin
         FROM bridge_users
        WHERE id = $1`,
      [actorUserId]
    );
    const approver = actorRes.rows[0];
    if (!approver || !approver.is_baratrust_admin) {
      throw new Error('Only an authenticated BaraTrust operator account may approve reports.');
    }
    const authenticatedName = approver.display_name.trim() || 'BaraTrust Operator';

    const repRes = await tx.query<{
      id: string;
      merchant_id: string;
      campaign_id: string;
      version_number: number;
      status: string;
      is_fictional_test_data: boolean;
      operator_commentary_json: OperatorReportCommentary;
    }>(
      `SELECT id, merchant_id, campaign_id, version_number, status,
              is_fictional_test_data, operator_commentary_json
         FROM bridge_campaign_reports
        WHERE id = $1
        FOR UPDATE`,
      [reportId]
    );
    const rep = repRes.rows[0];
    if (!rep) throw new Error('Report not found.');
    if (rep.status !== 'draft') {
      throw new Error(`Report v${rep.version_number} is already ${rep.status} and cannot be re-approved.`);
    }

    const isFictional = Boolean(rep.is_fictional_test_data);
    const requestedName = options?.reviewerDisplayName?.trim();
    if (
      !isFictional &&
      requestedName &&
      requestedName.toLowerCase() !== authenticatedName.toLowerCase()
    ) {
      throw new Error(
        'On non-synthetic merchant reports, reviewer attribution is locked to the authenticated operator account and cannot be overridden.'
      );
    }

    const approvalKind: BridgeReportApprovalKind = isFictional
      ? 'synthetic_test'
      : 'human_verified';

    // Supersede any previously approved version for this campaign (preserving its immutable snapshot!)
    await tx.query(
      `UPDATE bridge_campaign_reports
          SET status = 'superseded', updated_at = $3::timestamptz
        WHERE campaign_id = $1 AND status = 'approved' AND id <> $2`,
      [rep.campaign_id, rep.id, approvedAt.toISOString()]
    );

    const baseCommentary: OperatorReportCommentary = {
      ...(rep.operator_commentary_json ?? {
        executiveSummaryNote: '',
        customRecommendationsNote: '',
        merchantQuestionsNote: '',
        limitationsDisclosure: '',
      }),
    };
    if (!isFictional) {
      delete baseCommentary.reviewerDisplayName;
    }

    const updatedCommentary: OperatorReportCommentary = {
      ...baseCommentary,
      humanReviewConfirmed: true,
      approvalKind,
      authenticatedReviewerName: authenticatedName,
      ...(isFictional && requestedName ? { reviewerDisplayName: requestedName } : {}),
    };

    await tx.query(
      `UPDATE bridge_campaign_reports
          SET status = 'approved',
              approved_by_user_id = $2,
              approved_at = $3::timestamptz,
              operator_commentary_json = $4::jsonb,
              updated_at = $3::timestamptz
        WHERE id = $1`,
      [rep.id, actorUserId, approvedAt.toISOString(), JSON.stringify(updatedCommentary)]
    );

    await appendBridgeAuditEventTx(tx, {
      merchantId: rep.merchant_id,
      actorUserId,
      eventType: 'report_approved',
      entityType: 'bridge_campaign_report',
      entityId: rep.id,
      metadata: {
        campaignId: rep.campaign_id,
        versionNumber: rep.version_number,
        approvalKind,
        humanReviewConfirmed: true,
        authenticatedReviewerName: authenticatedName,
      },
    });

    const loaded = await loadStoredReportByIdTx(tx, rep.id, null);
    if (!loaded) throw new Error('Failed to load approved report.');
    return loaded;
  });
}

async function loadStoredReportByIdTx(
  tx: Parameters<Parameters<typeof withBridgeTransaction>[1]>[0],
  reportId: string,
  scopedMerchantId: string | null
): Promise<StoredBridgeCampaignReport | null> {
  const res = await tx.query<{
    id: string;
    merchant_id: string;
    campaign_id: string;
    campaign_location_id: string | null;
    version_number: number;
    status: 'draft' | 'approved' | 'superseded';
    reporting_period_start: Date | string;
    reporting_period_end: Date | string;
    frozen_snapshot_json: MerchantDashboardAnalyticsPayload;
    bi_assessment_json: BiCampaignAssessment;
    operator_commentary_json: OperatorReportCommentary;
    is_fictional_test_data: boolean;
    created_by_name: string;
    approved_by_name: string | null;
    approved_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `SELECT rp.id, rp.merchant_id, rp.campaign_id, c.location_id AS campaign_location_id,
            rp.version_number, rp.status,
            rp.reporting_period_start, rp.reporting_period_end,
            rp.frozen_snapshot_json, rp.bi_assessment_json, rp.operator_commentary_json,
            rp.is_fictional_test_data,
            cu.display_name AS created_by_name,
            au.display_name AS approved_by_name,
            rp.approved_at, rp.created_at, rp.updated_at
       FROM bridge_campaign_reports rp
       JOIN bridge_campaigns c ON c.id = rp.campaign_id AND c.merchant_id = rp.merchant_id
       JOIN bridge_users cu ON cu.id = rp.created_by_user_id
       LEFT JOIN bridge_users au ON au.id = rp.approved_by_user_id
      WHERE rp.id = $1 AND ($2::uuid IS NULL OR rp.merchant_id = $2::uuid)`,
    [reportId, scopedMerchantId]
  );
  const r = res.rows[0];
  if (!r) return null;

  const isFictional = Boolean(r.is_fictional_test_data);
  const commentary = r.operator_commentary_json ?? {
    executiveSummaryNote: '',
    customRecommendationsNote: '',
    merchantQuestionsNote: '',
    limitationsDisclosure: '',
  };

  const approvalKind: BridgeReportApprovalKind | null =
    r.status === 'draft'
      ? null
      : isFictional
        ? 'synthetic_test'
        : commentary.approvalKind ?? 'human_verified';

  return {
    id: r.id,
    merchantId: r.merchant_id,
    campaignId: r.campaign_id,
    campaignLocationId: r.campaign_location_id ?? null,
    versionNumber: Number(r.version_number),
    status: r.status,
    reportingPeriodStartIso: new Date(r.reporting_period_start).toISOString(),
    reportingPeriodEndIso: new Date(r.reporting_period_end).toISOString(),
    isFictionalTestData: isFictional,
    createdByName:
      resolveCustomerFacingReviewerName(r.created_by_name, {
        isFictionalTestData: isFictional,
        configuredDisplayName: commentary.preparedByDisplayName,
      }) ?? 'BaraTrust Operations Team',
    approvedByName: resolveCustomerFacingReviewerName(r.approved_by_name, {
      isFictionalTestData: isFictional,
      configuredDisplayName: commentary.reviewerDisplayName,
    }),
    approvedAtIso: r.approved_at ? new Date(r.approved_at).toISOString() : null,
    approvalKind,
    humanReviewConfirmed: Boolean(commentary.humanReviewConfirmed),
    createdAtIso: new Date(r.created_at).toISOString(),
    updatedAtIso: new Date(r.updated_at).toISOString(),
    frozenSnapshot: r.frozen_snapshot_json,
    biAssessment: r.bi_assessment_json,
    operatorCommentary: commentary,
  };
}

export async function loadStoredCampaignReport(
  adapter: BridgeTransactionAdapter,
  reportId: string,
  scopedMerchantId: string | null
): Promise<StoredBridgeCampaignReport | null> {
  return withBridgeTransaction(adapter, async (tx) =>
    loadStoredReportByIdTx(tx, reportId, scopedMerchantId)
  );
}

export async function listCampaignReportsForMerchant(
  adapter: BridgeTransactionAdapter,
  merchantId: string,
  options?: { campaignId?: string | null; locationId?: string | null; includeDrafts?: boolean }
) {
  return withBridgeTransaction(adapter, async (tx) => {
    const res = await tx.query<{
      id: string;
      campaign_id: string;
      campaign_name: string;
      version_number: number;
      status: 'draft' | 'approved' | 'superseded';
      reporting_period_start: Date | string;
      reporting_period_end: Date | string;
      is_fictional_test_data: boolean;
      operator_commentary_json: OperatorReportCommentary | null;
      created_by_name: string;
      approved_by_name: string | null;
      approved_at: Date | string | null;
      created_at: Date | string;
    }>(
      `SELECT rp.id, rp.campaign_id, c.name AS campaign_name,
              rp.version_number, rp.status,
              rp.reporting_period_start, rp.reporting_period_end,
              rp.is_fictional_test_data,
              rp.operator_commentary_json,
              cu.display_name AS created_by_name,
              au.display_name AS approved_by_name,
              rp.approved_at, rp.created_at
         FROM bridge_campaign_reports rp
         JOIN bridge_campaigns c ON c.id = rp.campaign_id AND c.merchant_id = rp.merchant_id
         JOIN bridge_users cu ON cu.id = rp.created_by_user_id
         LEFT JOIN bridge_users au ON au.id = rp.approved_by_user_id
        WHERE rp.merchant_id = $1
          AND ($2::uuid IS NULL OR rp.campaign_id = $2::uuid)
          AND ($3::boolean = true OR rp.status IN ('approved', 'superseded'))
          AND ($4::uuid IS NULL OR c.location_id = $4::uuid)
        ORDER BY rp.created_at DESC`,
      [
        merchantId,
        options?.campaignId ?? null,
        options?.includeDrafts ?? false,
        options?.locationId ?? null,
      ]
    );
    return res.rows.map((r) => {
      const isFictional = Boolean(r.is_fictional_test_data);
      const commentary = r.operator_commentary_json ?? null;
      const approvalKind: BridgeReportApprovalKind | null =
        r.status === 'draft'
          ? null
          : isFictional
            ? 'synthetic_test'
            : commentary?.approvalKind ?? 'human_verified';
      return {
        id: r.id,
        campaignId: r.campaign_id,
        campaignName: r.campaign_name,
        versionNumber: Number(r.version_number),
        status: r.status,
        reportingPeriodStartIso: new Date(r.reporting_period_start).toISOString(),
        reportingPeriodEndIso: new Date(r.reporting_period_end).toISOString(),
        isFictionalTestData: isFictional,
        createdByName:
          resolveCustomerFacingReviewerName(r.created_by_name, {
            isFictionalTestData: isFictional,
            configuredDisplayName: commentary?.preparedByDisplayName,
          }) ?? 'BaraTrust Operations Team',
        approvedByName: resolveCustomerFacingReviewerName(r.approved_by_name, {
          isFictionalTestData: isFictional,
          configuredDisplayName: commentary?.reviewerDisplayName,
        }),
        approvedAtIso: r.approved_at ? new Date(r.approved_at).toISOString() : null,
        approvalKind,
        humanReviewConfirmed: Boolean(commentary?.humanReviewConfirmed),
        createdAtIso: new Date(r.created_at).toISOString(),
      };
    });
  });
}

/**
 * Manually restores a campaign's original persisted cooldown policy early in non-production
 * environments by recording an auditable restoration marker (zero schema or policy mutation).
 * Strictly blocked in production.
 */
export async function restoreStagingCooldownOverride(
  adapter: BridgeTransactionAdapter,
  actorUserId: string,
  params: {
    campaignId: string;
    reason?: string;
    now?: Date;
  }
): Promise<{
  campaignId: string;
  merchantId: string;
  restoredAtIso: string;
  preservedPolicy: string;
  preservedCooldownSeconds: number;
}> {
  if (resolveBridgeRuntimeEnvironmentMode(process.env) === 'production') {
    throw new Error('Staging cooldown override controls are disabled in production.');
  }

  const now = params.now ?? new Date();
  return withBridgeTransaction(adapter, async (tx) => {
    const campRes = await tx.query<{
      id: string;
      merchant_id: string;
      slug: string;
      participation_policy: string;
      cooldown_seconds: number;
    }>(
      `SELECT c.id, c.merchant_id, c.slug, cfg.participation_policy, cfg.cooldown_seconds
         FROM bridge_campaigns c
         JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
        WHERE c.id = $1`,
      [params.campaignId]
    );
    const camp = campRes.rows[0];
    if (!camp) {
      throw new Error('Campaign not found.');
    }

    const restoredAtIso = now.toISOString();
    await tx.query(
      `INSERT INTO bridge_audit_events (merchant_id, actor_user_id, event_type, entity_type, entity_id, metadata_json, created_at)
       VALUES ($1, $2, $3, 'bridge_campaigns', $4, $5::jsonb, $6::timestamptz)`,
      [
        camp.merchant_id,
        actorUserId,
        STAGING_COOLDOWN_OVERRIDE_RESTORE_EVENT_TYPE,
        camp.id,
        JSON.stringify({
          reason: (params.reason || 'Manual early restoration by BaraTrust operator').slice(0, 240),
          preservedPolicy: camp.participation_policy,
          preservedCooldownSeconds: Number(camp.cooldown_seconds),
        }),
        restoredAtIso,
      ]
    );

    return {
      campaignId: camp.id,
      merchantId: camp.merchant_id,
      restoredAtIso,
      preservedPolicy: camp.participation_policy,
      preservedCooldownSeconds: Number(camp.cooldown_seconds),
    };
  });
}
