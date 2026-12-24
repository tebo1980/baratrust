import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * BaraTrust Bridge — Phase 3B/3C Production Foundation Schema
 *
 * Logically isolated under the `bridge_*` namespace with zero foreign keys
 * to Hunter, Nightwatch, or legacy BaraTrust tables.
 *
 * Tenant Isolation Strategy:
 * - Every tenant-owned table carries `merchant_id` (UUID).
 * - Child tables enforce COMPOSITE foreign keys `(parent_id, merchant_id)`
 *   referencing parent `UNIQUE (id, merchant_id)` constraints so PostgreSQL
 *   rejects cross-tenant references at the database layer even if an
 *   application query has a bug.
 * - All monetary values are stored strictly as integer cents (`*_cents`).
 * - Issued rewards snapshot their original terms at issuance time so later
 *   campaign edits never mutate an already-issued customer reward.
 */

export const bridgeMerchants = pgTable(
  'bridge_merchants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    businessName: text('business_name').notNull(),
    tagline: text('tagline').notNull().default(''),
    logoUrl: text('logo_url'),
    primaryColor: text('primary_color').notNull().default('#143B2E'),
    accentColor: text('accent_color').notNull().default('#D97706'),
    surfaceColor: text('surface_color').notNull().default('#FAF7F0'),
    industryLabel: text('industry_label').notNull().default(''),
    status: text('status').notNull().default('active'), // 'active' | 'suspended' | 'offboarded' | 'archived'
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    internalNotes: text('internal_notes').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    slugUnique: unique('bridge_merchants_slug_unique').on(table.slug),
  })
);

export const bridgeLocations = pgTable(
  'bridge_locations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    addressLine: text('address_line').notNull().default(''),
    city: text('city').notNull().default(''),
    state: text('state').notNull().default(''),
    postalCode: text('postal_code').notNull().default(''),
    businessTimezone: text('business_timezone').notNull().default('America/Kentucky/Louisville'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_locations_id_merchant_unique').on(table.id, table.merchantId),
    merchantIdx: index('bridge_locations_merchant_idx').on(table.merchantId),
  })
);

/**
 * Identity mapping bridging Clerk authenticated accounts (`clerk_user_id`)
 * to Bridge RBAC memberships and append-only audit trails without duplicating
 * credentials or storing passwords.
 */
export const bridgeUsers = pgTable(
  'bridge_users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clerkUserId: text('clerk_user_id').notNull(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    isBaratrustAdmin: boolean('is_baratrust_admin').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    clerkUserIdUnique: unique('bridge_users_clerk_user_id_unique').on(table.clerkUserId),
  })
);

export const bridgeStaffMemberships = pgTable(
  'bridge_staff_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    locationId: uuid('location_id'), // Nullable for merchant-wide owner; set for location-scoped employee
    userId: uuid('user_id')
      .notNull()
      .references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    role: text('role').notNull(), // 'merchant_owner' | 'merchant_manager' | 'merchant_employee'
    isActive: boolean('is_active').notNull().default(true),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    merchantUserUnique: unique('bridge_staff_memberships_merchant_user_unique').on(
      table.merchantId,
      table.userId
    ),
    locationTenantFk: foreignKey({
      name: 'bridge_staff_memberships_location_tenant_fk',
      columns: [table.locationId, table.merchantId],
      foreignColumns: [bridgeLocations.id, bridgeLocations.merchantId],
    }),
    userIdx: index('bridge_staff_memberships_user_idx').on(table.userId),
  })
);

export const bridgeCampaigns = pgTable(
  'bridge_campaigns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    locationId: uuid('location_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    experienceTemplate: text('experience_template').notNull(), // 'guaranteed-offer' | 'mystery-lantern'
    status: text('status').notNull().default('draft'), // 'draft' | 'scheduled' | 'active' | 'paused' | 'ended' | 'archived'
    isPrimaryForMerchant: boolean('is_primary_for_merchant').notNull().default(false),
    allowRandomizedLive: boolean('allow_randomized_live').notNull().default(false),
    businessTimezone: text('business_timezone').notNull().default('America/Kentucky/Louisville'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    maxPromotionalExposureCents: integer('max_promotional_exposure_cents').notNull().default(0),
    committedExposureCents: integer('committed_exposure_cents').notNull().default(0),
    description: text('description').notNull().default(''),
    businessObjective: text('business_objective').notNull().default('increase_slow_period_traffic'),
    loyaltyMode: text('loyalty_mode').notNull().default('none'),
    campaignIssuanceCap: integer('campaign_issuance_cap'),
    budgetWarningThresholdBps: integer('budget_warning_threshold_bps').notNull().default(8000),
    existingRewardPolicyOnStop: text('existing_reward_policy_on_stop').notNull().default('honor_issued_valid'),
    approvedByUserId: uuid('approved_by_user_id').references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    emergencyStoppedAt: timestamp('emergency_stopped_at', { withTimezone: true }),
    emergencyStopReason: text('emergency_stop_reason'),
    internalNotes: text('internal_notes').notNull().default(''),
    packageTier: text('package_tier').notNull().default('intro_499'),
    plannedDurationDays: integer('planned_duration_days').notNull().default(28),
    revisionRoundsIncluded: integer('revision_rounds_included').notNull().default(1),
    targetDeliveryHoursTenths: integer('target_delivery_hours_tenths').notNull().default(60),
    additionalMerchantExpensesCents: integer('additional_merchant_expenses_cents').notNull().default(0),
    campaignViewsCount: integer('campaign_views_count').notNull().default(0),
    pulseContextJson: jsonb('pulse_context_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_campaigns_id_merchant_unique').on(table.id, table.merchantId),
    merchantSlugUnique: unique('bridge_campaigns_merchant_slug_unique').on(
      table.merchantId,
      table.slug
    ),
    locationTenantFk: foreignKey({
      name: 'bridge_campaigns_location_tenant_fk',
      columns: [table.locationId, table.merchantId],
      foreignColumns: [bridgeLocations.id, bridgeLocations.merchantId],
    }),
    merchantStatusIdx: index('bridge_campaigns_merchant_status_idx').on(
      table.merchantId,
      table.status
    ),
  })
);

export const bridgeCampaignConfigs = pgTable(
  'bridge_campaign_configs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    campaignId: uuid('campaign_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    eligibleWeekdays: jsonb('eligible_weekdays').$type<number[]>().notNull().default([3]), // 0=Sun..6=Sat
    windowStartMinute: integer('window_start_minute').notNull().default(1020), // 17:00 = 1020
    windowEndMinute: integer('window_end_minute').notNull().default(1260), // 21:00 = 1260
    headline: text('headline').notNull(),
    subheadline: text('subheadline').notNull().default(''),
    ctaLabel: text('cta_label').notNull().default('Claim Offer'),
    brandingOverridesJson: jsonb('branding_overrides_json')
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    serviceFeeCents: integer('service_fee_cents').notNull().default(49900),
    defaultIncrementalityBps: integer('default_incrementality_bps').notNull().default(6000), // 60.00%
    defaultMarginBps: integer('default_margin_bps').notNull().default(6500), // 65.00%
    participationPolicy: text('participation_policy').notNull().default('rolling_24h'),
    cooldownSeconds: integer('cooldown_seconds').notNull().default(86400),
    allowMultipleOutstanding: boolean('allow_multiple_outstanding').notNull().default(false),
    rewardExpiryDays: integer('reward_expiry_days').notNull().default(7),
    termsSummary: text('terms_summary').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    campaignUnique: unique('bridge_campaign_configs_campaign_unique').on(table.campaignId),
    campaignTenantFk: foreignKey({
      name: 'bridge_campaign_configs_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
  })
);

export const bridgeRewardDefinitions = pgTable(
  'bridge_reward_definitions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    campaignId: uuid('campaign_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    codePrefix: text('code_prefix').notNull().default('BT'),
    title: text('title').notNull(),
    subtitle: text('subtitle').notNull().default(''),
    badgeLabel: text('badge_label').notNull().default('Featured Offer'),
    isPriceDiscount: boolean('is_price_discount').notNull().default(false),
    retailValueCents: integer('retail_value_cents').notNull().default(0),
    discountCents: integer('discount_cents').notNull().default(0),
    physicalCogsCents: integer('physical_cogs_cents').notNull().default(0),
    minSpendCents: integer('min_spend_cents').notNull().default(0),
    distributionWeight: integer('distribution_weight').notNull().default(100),
    maxInventory: integer('max_inventory').notNull().default(0),
    issuedCount: integer('issued_count').notNull().default(0),
    termsJson: jsonb('terms_json').$type<string[]>().notNull().default([]),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_reward_definitions_id_merchant_unique').on(
      table.id,
      table.merchantId
    ),
    campaignTenantFk: foreignKey({
      name: 'bridge_reward_definitions_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
    campaignIdx: index('bridge_reward_definitions_campaign_idx').on(table.campaignId),
  })
);

export const bridgeParticipationSessions = pgTable(
  'bridge_participation_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    campaignId: uuid('campaign_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    sessionTokenHash: text('session_token_hash').notNull(),
    usedAccessibleBypass: boolean('used_accessible_bypass').notNull().default(false),
    referrerChannel: text('referrer_channel').notNull().default('direct'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_participation_sessions_id_merchant_unique').on(
      table.id,
      table.merchantId
    ),
    campaignSessionUnique: unique('bridge_participation_sessions_campaign_token_unique').on(
      table.campaignId,
      table.sessionTokenHash
    ),
    campaignTenantFk: foreignKey({
      name: 'bridge_participation_sessions_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
  })
);

/**
 * Issued rewards capture an IMMUTABLE SNAPSHOT of reward terms & unit economics
 * at issuance time (`snapshot_*`) so future campaign edits never alter terms
 * promised to a customer who already received a reward code.
 */
export const bridgeIssuedRewards = pgTable(
  'bridge_issued_rewards',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    campaignId: uuid('campaign_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    rewardDefinitionId: uuid('reward_definition_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    manualCode: text('manual_code').notNull(),
    publicReference: text('public_reference').notNull(),
    qrTokenHash: text('qr_token_hash').notNull(),
    status: text('status').notNull().default('issued'), // 'issued' | 'redeemed' | 'expired' | 'cancelled'
    // Immutable issuance-time term snapshot
    snapshotTitle: text('snapshot_title').notNull(),
    snapshotSubtitle: text('snapshot_subtitle').notNull().default(''),
    snapshotIsPriceDiscount: boolean('snapshot_is_price_discount').notNull().default(false),
    snapshotRetailValueCents: integer('snapshot_retail_value_cents').notNull().default(0),
    snapshotDiscountCents: integer('snapshot_discount_cents').notNull().default(0),
    snapshotPhysicalCogsCents: integer('snapshot_physical_cogs_cents').notNull().default(0),
    snapshotMinSpendCents: integer('snapshot_min_spend_cents').notNull().default(0),
    snapshotBusinessTimezone: text('snapshot_business_timezone').notNull(),
    snapshotTermsJson: jsonb('snapshot_terms_json').$type<string[]>().notNull().default([]),
    issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    nextEligibleAt: timestamp('next_eligible_at', { withTimezone: true }),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_issued_rewards_id_merchant_unique').on(
      table.id,
      table.merchantId
    ),
    manualCodeUnique: unique('bridge_issued_rewards_manual_code_unique').on(table.manualCode),
    publicReferenceUnique: unique('bridge_issued_rewards_public_reference_unique').on(
      table.publicReference
    ),
    qrTokenHashUnique: unique('bridge_issued_rewards_qr_token_hash_unique').on(table.qrTokenHash),
    campaignTenantFk: foreignKey({
      name: 'bridge_issued_rewards_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
    rewardDefTenantFk: foreignKey({
      name: 'bridge_issued_rewards_reward_def_tenant_fk',
      columns: [table.rewardDefinitionId, table.merchantId],
      foreignColumns: [bridgeRewardDefinitions.id, bridgeRewardDefinitions.merchantId],
    }),
    sessionTenantFk: foreignKey({
      name: 'bridge_issued_rewards_session_tenant_fk',
      columns: [table.sessionId, table.merchantId],
      foreignColumns: [bridgeParticipationSessions.id, bridgeParticipationSessions.merchantId],
    }),
    merchantStatusIdx: index('bridge_issued_rewards_merchant_status_idx').on(
      table.merchantId,
      table.status
    ),
    sessionIssuedIdx: index('bridge_issued_rewards_session_issued_idx').on(
      table.sessionId,
      table.issuedAt
    ),
  })
);

export const bridgeRedemptions = pgTable(
  'bridge_redemptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    issuedRewardId: uuid('issued_reward_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    locationId: uuid('location_id').notNull(),
    redeemedByUserId: uuid('redeemed_by_user_id')
      .notNull()
      .references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    requestPayloadHash: text('request_payload_hash').notNull().default(''),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_redemptions_id_merchant_unique').on(table.id, table.merchantId),
    singleUseRewardUnique: unique('bridge_redemptions_issued_reward_unique').on(
      table.issuedRewardId
    ),
    idempotencyTenantUnique: unique('bridge_redemptions_merchant_idempotency_unique').on(
      table.merchantId,
      table.idempotencyKey
    ),
    issuedRewardTenantFk: foreignKey({
      name: 'bridge_redemptions_issued_reward_tenant_fk',
      columns: [table.issuedRewardId, table.merchantId],
      foreignColumns: [bridgeIssuedRewards.id, bridgeIssuedRewards.merchantId],
    }),
    locationTenantFk: foreignKey({
      name: 'bridge_redemptions_location_tenant_fk',
      columns: [table.locationId, table.merchantId],
      foreignColumns: [bridgeLocations.id, bridgeLocations.merchantId],
    }),
  })
);

export const bridgeTransactions = pgTable(
  'bridge_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    redemptionId: uuid('redemption_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    locationId: uuid('location_id').notNull(),
    subtotalCents: integer('subtotal_cents').notNull(),
    discountCents: integer('discount_cents').notNull().default(0),
    netPaidCents: integer('net_paid_cents').notNull(),
    physicalCogsCents: integer('physical_cogs_cents').notNull().default(0),
    partySize: integer('party_size').notNull().default(1),
    customerType: text('customer_type').notNull().default('unknown'), // 'new' | 'returning' | 'unknown'
    posReference: text('pos_reference'),
    status: text('status').notNull().default('completed'), // 'completed' | 'voided' | 'refunded'
    linkedPriorVisitTxId: uuid('linked_prior_visit_tx_id'),
    needsReview: boolean('needs_review').notNull().default(false),
    reviewNote: text('review_note'),
    isHistoricalBaseline: boolean('is_historical_baseline').notNull().default(false),
    transactionAt: timestamp('transaction_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idMerchantUnique: unique('bridge_transactions_id_merchant_unique').on(
      table.id,
      table.merchantId
    ),
    redemptionUnique: unique('bridge_transactions_redemption_unique').on(table.redemptionId),
    redemptionTenantFk: foreignKey({
      name: 'bridge_transactions_redemption_tenant_fk',
      columns: [table.redemptionId, table.merchantId],
      foreignColumns: [bridgeRedemptions.id, bridgeRedemptions.merchantId],
    }),
    campaignTenantFk: foreignKey({
      name: 'bridge_transactions_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
    locationTenantFk: foreignKey({
      name: 'bridge_transactions_location_tenant_fk',
      columns: [table.locationId, table.merchantId],
      foreignColumns: [bridgeLocations.id, bridgeLocations.merchantId],
    }),
    campaignTxAtIdx: index('bridge_transactions_campaign_tx_at_idx').on(
      table.campaignId,
      table.transactionAt
    ),
  })
);

export const bridgeTransactionReversals = pgTable(
  'bridge_transaction_reversals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transactionId: uuid('transaction_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    reversalType: text('reversal_type').notNull(), // 'void_recoverable' | 'refund_cogs_incurred'
    recoveredCogsCents: integer('recovered_cogs_cents').notNull().default(0),
    incurredCogsCents: integer('incurred_cogs_cents').notNull().default(0),
    reason: text('reason').notNull(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    idempotencyTenantUnique: unique('bridge_reversals_merchant_idempotency_unique').on(
      table.merchantId,
      table.idempotencyKey
    ),
    txTenantFk: foreignKey({
      name: 'bridge_reversals_transaction_tenant_fk',
      columns: [table.transactionId, table.merchantId],
      foreignColumns: [bridgeTransactions.id, bridgeTransactions.merchantId],
    }),
  })
);

/**
 * Append-only security and operational audit trail.
 * By convention rows are INSERT-only (no `updated_at`) and must never contain
 * raw credentials, tokens, or unnecessary personal information.
 */
export const bridgeAuditEvents = pgTable(
  'bridge_audit_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id').references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    actorUserId: uuid('actor_user_id').references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    eventType: text('event_type').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    merchantCreatedIdx: index('bridge_audit_events_merchant_created_idx').on(
      table.merchantId,
      table.createdAt
    ),
  })
);

export const bridgeLoyaltyEvents = pgTable(
  'bridge_loyalty_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    campaignId: uuid('campaign_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    issuedRewardId: uuid('issued_reward_id'),
    loyaltyMode: text('loyalty_mode').notNull(), // 'existing_program' | 'baratrust_assisted' | 'none'
    eventStatus: text('event_status').notNull(), // 'invited' | 'accepted' | 'declined' | 'existing_member'
    isFirstTimeVisitor: boolean('is_first_time_visitor').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    campaignTenantFk: foreignKey({
      name: 'bridge_loyalty_events_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
    sessionTenantFk: foreignKey({
      name: 'bridge_loyalty_events_session_tenant_fk',
      columns: [table.sessionId, table.merchantId],
      foreignColumns: [bridgeParticipationSessions.id, bridgeParticipationSessions.merchantId],
    }),
    rewardTenantFk: foreignKey({
      name: 'bridge_loyalty_events_reward_tenant_fk',
      columns: [table.issuedRewardId, table.merchantId],
      foreignColumns: [bridgeIssuedRewards.id, bridgeIssuedRewards.merchantId],
    }),
    campaignIdx: index('bridge_loyalty_events_campaign_idx').on(
      table.campaignId,
      table.eventStatus
    ),
  })
);

export const bridgeCampaignReports = pgTable(
  'bridge_campaign_reports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    campaignId: uuid('campaign_id').notNull(),
    versionNumber: integer('version_number').notNull(),
    status: text('status').notNull().default('draft'), // 'draft' | 'approved' | 'superseded'
    reportingPeriodStart: timestamp('reporting_period_start', { withTimezone: true }).notNull(),
    reportingPeriodEnd: timestamp('reporting_period_end', { withTimezone: true }).notNull(),
    assumptionsJson: jsonb('assumptions_json').$type<Record<string, unknown>>().notNull().default({}),
    frozenSnapshotJson: jsonb('frozen_snapshot_json').$type<Record<string, unknown>>().notNull().default({}),
    biAssessmentJson: jsonb('bi_assessment_json').$type<Record<string, unknown>>().notNull().default({}),
    operatorCommentaryJson: jsonb('operator_commentary_json').$type<Record<string, unknown>>().notNull().default({}),
    isFictionalTestData: boolean('is_fictional_test_data').notNull().default(true),
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    approvedByUserId: uuid('approved_by_user_id').references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    campaignVersionUnique: unique('bridge_campaign_reports_campaign_version_unique').on(
      table.campaignId,
      table.versionNumber
    ),
    campaignTenantFk: foreignKey({
      name: 'bridge_campaign_reports_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
  })
);

export const bridgeOperatorEconomics = pgTable(
  'bridge_operator_economics',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    campaignId: uuid('campaign_id').notNull(),
    campaignRevenueCents: integer('campaign_revenue_cents').notNull().default(49900),
    paymentProcessingBps: integer('payment_processing_bps').notNull().default(290),
    paymentProcessingFixedCents: integer('payment_processing_fixed_cents').notNull().default(30),
    allocatedInfraCents: integer('allocated_infra_cents').notNull().default(1500),
    targetHourlyRateCents: integer('target_hourly_rate_cents').notNull().default(7500),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    campaignUnique: unique('bridge_operator_economics_campaign_unique').on(table.campaignId),
    campaignTenantFk: foreignKey({
      name: 'bridge_operator_economics_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
  })
);

export const bridgeOperatorDeliveryLogs = pgTable(
  'bridge_operator_delivery_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => bridgeMerchants.id, { onDelete: 'restrict' }),
    campaignId: uuid('campaign_id').notNull(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => bridgeUsers.id, { onDelete: 'restrict' }),
    activityCategory: text('activity_category').notNull(),
    minutesSpent: integer('minutes_spent').notNull(),
    note: text('note').notNull().default(''),
    loggedAt: timestamp('logged_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    campaignTenantFk: foreignKey({
      name: 'bridge_operator_delivery_logs_campaign_tenant_fk',
      columns: [table.campaignId, table.merchantId],
      foreignColumns: [bridgeCampaigns.id, bridgeCampaigns.merchantId],
    }),
    campaignIdx: index('bridge_operator_delivery_logs_campaign_idx').on(
      table.campaignId,
      table.loggedAt
    ),
  })
);
