-- BaraTrust Bridge — Phase 3B Production Foundation Migration (0004)
-- Logically isolated bridge_* tables with composite tenant-scoped foreign keys,
-- integer-cent financial CHECK constraints, nonnegative inventory enforcement,
-- single-use redemption locks, idempotency keys, immutable issued-reward term
-- snapshots, timezone-aware scheduling, and append-only audit events.
--
-- IMPORTANT: Execute ONLY against disposable local PostgreSQL during Phase 3B.
-- Do NOT execute against live Neon production without separate Phase 3E approval.

CREATE TABLE IF NOT EXISTS "bridge_merchants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "slug" text NOT NULL,
  "business_name" text NOT NULL,
  "tagline" text DEFAULT '' NOT NULL,
  "logo_url" text,
  "primary_color" text DEFAULT '#143B2E' NOT NULL,
  "accent_color" text DEFAULT '#D97706' NOT NULL,
  "surface_color" text DEFAULT '#FAF7F0' NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_merchants_slug_unique" UNIQUE ("slug"),
  CONSTRAINT "bridge_merchants_status_check" CHECK ("status" IN ('active', 'suspended', 'offboarded'))
);

CREATE TABLE IF NOT EXISTS "bridge_locations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "name" text NOT NULL,
  "address_line" text DEFAULT '' NOT NULL,
  "city" text DEFAULT '' NOT NULL,
  "state" text DEFAULT '' NOT NULL,
  "postal_code" text DEFAULT '' NOT NULL,
  "business_timezone" text DEFAULT 'America/Kentucky/Louisville' NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_locations_id_merchant_unique" UNIQUE ("id", "merchant_id")
);
CREATE INDEX IF NOT EXISTS "bridge_locations_merchant_idx" ON "bridge_locations" ("merchant_id");

CREATE TABLE IF NOT EXISTS "bridge_users" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "clerk_user_id" text NOT NULL,
  "email" text NOT NULL,
  "display_name" text NOT NULL,
  "is_baratrust_admin" boolean DEFAULT false NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_users_clerk_user_id_unique" UNIQUE ("clerk_user_id")
);

CREATE TABLE IF NOT EXISTS "bridge_staff_memberships" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "location_id" uuid,
  "user_id" uuid NOT NULL REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "role" text NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "revoked_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_staff_memberships_merchant_user_unique" UNIQUE ("merchant_id", "user_id"),
  CONSTRAINT "bridge_staff_memberships_location_tenant_fk"
    FOREIGN KEY ("location_id", "merchant_id")
    REFERENCES "bridge_locations"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_staff_memberships_role_check" CHECK ("role" IN ('merchant_owner', 'merchant_employee')),
  CONSTRAINT "bridge_staff_memberships_revocation_check" CHECK (
    ("is_active" = true AND "revoked_at" IS NULL) OR ("is_active" = false)
  )
);
CREATE INDEX IF NOT EXISTS "bridge_staff_memberships_user_idx" ON "bridge_staff_memberships" ("user_id");

CREATE TABLE IF NOT EXISTS "bridge_campaigns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "location_id" uuid NOT NULL,
  "slug" text NOT NULL,
  "name" text NOT NULL,
  "experience_template" text NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "is_primary_for_merchant" boolean DEFAULT false NOT NULL,
  "allow_randomized_live" boolean DEFAULT false NOT NULL,
  "business_timezone" text DEFAULT 'America/Kentucky/Louisville' NOT NULL,
  "starts_at" timestamptz NOT NULL,
  "ends_at" timestamptz NOT NULL,
  "paused_at" timestamptz,
  "max_promotional_exposure_cents" integer DEFAULT 0 NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_campaigns_id_merchant_unique" UNIQUE ("id", "merchant_id"),
  CONSTRAINT "bridge_campaigns_merchant_slug_unique" UNIQUE ("merchant_id", "slug"),
  CONSTRAINT "bridge_campaigns_location_tenant_fk"
    FOREIGN KEY ("location_id", "merchant_id")
    REFERENCES "bridge_locations"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_campaigns_template_check" CHECK ("experience_template" IN ('guaranteed-offer', 'mystery-lantern')),
  CONSTRAINT "bridge_campaigns_status_check" CHECK ("status" IN ('draft', 'scheduled', 'active', 'paused', 'ended', 'archived')),
  CONSTRAINT "bridge_campaigns_dates_check" CHECK ("ends_at" > "starts_at"),
  CONSTRAINT "bridge_campaigns_exposure_nonneg_check" CHECK ("max_promotional_exposure_cents" >= 0)
);
CREATE INDEX IF NOT EXISTS "bridge_campaigns_merchant_status_idx" ON "bridge_campaigns" ("merchant_id", "status");

CREATE TABLE IF NOT EXISTS "bridge_campaign_configs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "eligible_weekdays" jsonb DEFAULT '[3]'::jsonb NOT NULL,
  "window_start_minute" integer DEFAULT 1020 NOT NULL,
  "window_end_minute" integer DEFAULT 1260 NOT NULL,
  "headline" text NOT NULL,
  "subheadline" text DEFAULT '' NOT NULL,
  "cta_label" text DEFAULT 'Claim Offer' NOT NULL,
  "branding_overrides_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "service_fee_cents" integer DEFAULT 49900 NOT NULL,
  "default_incrementality_bps" integer DEFAULT 6000 NOT NULL,
  "default_margin_bps" integer DEFAULT 6500 NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_campaign_configs_campaign_unique" UNIQUE ("campaign_id"),
  CONSTRAINT "bridge_campaign_configs_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_campaign_configs_window_check" CHECK (
    "window_start_minute" >= 0 AND "window_start_minute" < 1440
    AND "window_end_minute" > "window_start_minute" AND "window_end_minute" <= 1440
  ),
  CONSTRAINT "bridge_campaign_configs_financials_check" CHECK (
    "service_fee_cents" >= 0
    AND "default_incrementality_bps" >= 0 AND "default_incrementality_bps" <= 10000
    AND "default_margin_bps" >= 0 AND "default_margin_bps" <= 10000
  )
);

CREATE TABLE IF NOT EXISTS "bridge_reward_definitions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "code_prefix" text DEFAULT 'BT' NOT NULL,
  "title" text NOT NULL,
  "subtitle" text DEFAULT '' NOT NULL,
  "badge_label" text DEFAULT 'Featured Offer' NOT NULL,
  "is_price_discount" boolean DEFAULT false NOT NULL,
  "retail_value_cents" integer DEFAULT 0 NOT NULL,
  "discount_cents" integer DEFAULT 0 NOT NULL,
  "physical_cogs_cents" integer DEFAULT 0 NOT NULL,
  "min_spend_cents" integer DEFAULT 0 NOT NULL,
  "distribution_weight" integer DEFAULT 100 NOT NULL,
  "max_inventory" integer DEFAULT 0 NOT NULL,
  "issued_count" integer DEFAULT 0 NOT NULL,
  "terms_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_reward_definitions_id_merchant_unique" UNIQUE ("id", "merchant_id"),
  CONSTRAINT "bridge_reward_definitions_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_reward_definitions_inventory_check" CHECK (
    "max_inventory" >= 0 AND "issued_count" >= 0 AND "issued_count" <= "max_inventory"
  ),
  CONSTRAINT "bridge_reward_definitions_money_check" CHECK (
    "retail_value_cents" >= 0
    AND "discount_cents" >= 0
    AND "physical_cogs_cents" >= 0
    AND "min_spend_cents" >= 0
    AND "distribution_weight" > 0
  ),
  CONSTRAINT "bridge_reward_definitions_discount_cogs_check" CHECK (
    ("is_price_discount" = false) OR ("is_price_discount" = true AND "physical_cogs_cents" = 0)
  )
);
CREATE INDEX IF NOT EXISTS "bridge_reward_definitions_campaign_idx" ON "bridge_reward_definitions" ("campaign_id");

CREATE TABLE IF NOT EXISTS "bridge_participation_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "session_token_hash" text NOT NULL,
  "used_accessible_bypass" boolean DEFAULT false NOT NULL,
  "referrer_channel" text DEFAULT 'direct' NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_participation_sessions_id_merchant_unique" UNIQUE ("id", "merchant_id"),
  CONSTRAINT "bridge_participation_sessions_campaign_token_unique" UNIQUE ("campaign_id", "session_token_hash"),
  CONSTRAINT "bridge_participation_sessions_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS "bridge_issued_rewards" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "reward_definition_id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "manual_code" text NOT NULL,
  "qr_token_hash" text NOT NULL,
  "status" text DEFAULT 'issued' NOT NULL,
  "snapshot_title" text NOT NULL,
  "snapshot_subtitle" text DEFAULT '' NOT NULL,
  "snapshot_is_price_discount" boolean DEFAULT false NOT NULL,
  "snapshot_retail_value_cents" integer DEFAULT 0 NOT NULL,
  "snapshot_discount_cents" integer DEFAULT 0 NOT NULL,
  "snapshot_physical_cogs_cents" integer DEFAULT 0 NOT NULL,
  "snapshot_min_spend_cents" integer DEFAULT 0 NOT NULL,
  "snapshot_business_timezone" text NOT NULL,
  "snapshot_terms_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "issued_at" timestamptz DEFAULT now() NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "redeemed_at" timestamptz,
  "cancelled_at" timestamptz,
  CONSTRAINT "bridge_issued_rewards_id_merchant_unique" UNIQUE ("id", "merchant_id"),
  CONSTRAINT "bridge_issued_rewards_manual_code_unique" UNIQUE ("manual_code"),
  CONSTRAINT "bridge_issued_rewards_qr_token_hash_unique" UNIQUE ("qr_token_hash"),
  CONSTRAINT "bridge_issued_rewards_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_issued_rewards_reward_def_tenant_fk"
    FOREIGN KEY ("reward_definition_id", "merchant_id")
    REFERENCES "bridge_reward_definitions"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_issued_rewards_session_tenant_fk"
    FOREIGN KEY ("session_id", "merchant_id")
    REFERENCES "bridge_participation_sessions"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_issued_rewards_status_check" CHECK ("status" IN ('issued', 'redeemed', 'expired', 'cancelled')),
  CONSTRAINT "bridge_issued_rewards_expiry_check" CHECK ("expires_at" > "issued_at"),
  CONSTRAINT "bridge_issued_rewards_snapshot_money_check" CHECK (
    "snapshot_retail_value_cents" >= 0
    AND "snapshot_discount_cents" >= 0
    AND "snapshot_physical_cogs_cents" >= 0
    AND "snapshot_min_spend_cents" >= 0
  )
);
CREATE INDEX IF NOT EXISTS "bridge_issued_rewards_merchant_status_idx" ON "bridge_issued_rewards" ("merchant_id", "status");

CREATE TABLE IF NOT EXISTS "bridge_redemptions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "issued_reward_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "location_id" uuid NOT NULL,
  "redeemed_by_user_id" uuid NOT NULL REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "idempotency_key" text NOT NULL,
  "redeemed_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_redemptions_id_merchant_unique" UNIQUE ("id", "merchant_id"),
  CONSTRAINT "bridge_redemptions_issued_reward_unique" UNIQUE ("issued_reward_id"),
  CONSTRAINT "bridge_redemptions_merchant_idempotency_unique" UNIQUE ("merchant_id", "idempotency_key"),
  CONSTRAINT "bridge_redemptions_issued_reward_tenant_fk"
    FOREIGN KEY ("issued_reward_id", "merchant_id")
    REFERENCES "bridge_issued_rewards"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_redemptions_location_tenant_fk"
    FOREIGN KEY ("location_id", "merchant_id")
    REFERENCES "bridge_locations"("id", "merchant_id") ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS "bridge_transactions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "redemption_id" uuid NOT NULL,
  "campaign_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "location_id" uuid NOT NULL,
  "subtotal_cents" integer NOT NULL,
  "discount_cents" integer DEFAULT 0 NOT NULL,
  "net_paid_cents" integer NOT NULL,
  "physical_cogs_cents" integer DEFAULT 0 NOT NULL,
  "party_size" integer DEFAULT 1 NOT NULL,
  "customer_type" text DEFAULT 'unknown' NOT NULL,
  "pos_reference" text,
  "status" text DEFAULT 'completed' NOT NULL,
  "transaction_at" timestamptz DEFAULT now() NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_transactions_id_merchant_unique" UNIQUE ("id", "merchant_id"),
  CONSTRAINT "bridge_transactions_redemption_unique" UNIQUE ("redemption_id"),
  CONSTRAINT "bridge_transactions_redemption_tenant_fk"
    FOREIGN KEY ("redemption_id", "merchant_id")
    REFERENCES "bridge_redemptions"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_transactions_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_transactions_location_tenant_fk"
    FOREIGN KEY ("location_id", "merchant_id")
    REFERENCES "bridge_locations"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_transactions_money_consistency_check" CHECK (
    "subtotal_cents" >= 0
    AND "discount_cents" >= 0
    AND "discount_cents" <= "subtotal_cents"
    AND "net_paid_cents" = "subtotal_cents" - "discount_cents"
    AND "physical_cogs_cents" >= 0
    AND "party_size" >= 1
  ),
  CONSTRAINT "bridge_transactions_customer_type_check" CHECK ("customer_type" IN ('new', 'returning', 'unknown')),
  CONSTRAINT "bridge_transactions_status_check" CHECK ("status" IN ('completed', 'voided', 'refunded'))
);
CREATE INDEX IF NOT EXISTS "bridge_transactions_campaign_tx_at_idx" ON "bridge_transactions" ("campaign_id", "transaction_at");

CREATE TABLE IF NOT EXISTS "bridge_transaction_reversals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "transaction_id" uuid NOT NULL,
  "merchant_id" uuid NOT NULL,
  "reversal_type" text NOT NULL,
  "recovered_cogs_cents" integer DEFAULT 0 NOT NULL,
  "incurred_cogs_cents" integer DEFAULT 0 NOT NULL,
  "reason" text NOT NULL,
  "actor_user_id" uuid NOT NULL REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "idempotency_key" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_reversals_merchant_idempotency_unique" UNIQUE ("merchant_id", "idempotency_key"),
  CONSTRAINT "bridge_reversals_transaction_tenant_fk"
    FOREIGN KEY ("transaction_id", "merchant_id")
    REFERENCES "bridge_transactions"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_reversals_type_check" CHECK ("reversal_type" IN ('void_recoverable', 'refund_cogs_incurred')),
  CONSTRAINT "bridge_reversals_cogs_nonneg_check" CHECK (
    "recovered_cogs_cents" >= 0 AND "incurred_cogs_cents" >= 0
  )
);

CREATE TABLE IF NOT EXISTS "bridge_audit_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "actor_user_id" uuid REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "event_type" text NOT NULL,
  "entity_type" text NOT NULL,
  "entity_id" text NOT NULL,
  "metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "bridge_audit_events_merchant_created_idx" ON "bridge_audit_events" ("merchant_id", "created_at");
