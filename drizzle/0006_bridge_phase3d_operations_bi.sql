-- BaraTrust Bridge — Phase 3D Campaign Management, Merchant Dashboard & Business Intelligence Migration (0006)
-- Extends Migrations 0004 + 0005 cleanly in the isolated bridge_* namespace.
--
-- IMPORTANT: Execute ONLY against disposable local PostgreSQL during Phase 3D.
-- Do NOT execute against live Neon production without explicit future authorization.

-- 1. Extend bridge_merchants with industry, archive timestamp & operator internal notes
ALTER TABLE "bridge_merchants"
  ADD COLUMN IF NOT EXISTS "industry_label" text DEFAULT '' NOT NULL,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "internal_notes" text DEFAULT '' NOT NULL;

ALTER TABLE "bridge_merchants"
  DROP CONSTRAINT IF EXISTS "bridge_merchants_status_check";
ALTER TABLE "bridge_merchants"
  ADD CONSTRAINT "bridge_merchants_status_check"
  CHECK ("status" IN ('active', 'suspended', 'offboarded', 'archived'));

-- 2. Extend bridge_staff_memberships to support merchant_manager role
ALTER TABLE "bridge_staff_memberships"
  DROP CONSTRAINT IF EXISTS "bridge_staff_memberships_role_check";
ALTER TABLE "bridge_staff_memberships"
  ADD CONSTRAINT "bridge_staff_memberships_role_check"
  CHECK ("role" IN ('merchant_owner', 'merchant_manager', 'merchant_employee'));

-- 3. Extend bridge_campaigns with guided setup, safeguards, loyalty mode, $499 package defaults & Business Pulse context
ALTER TABLE "bridge_campaigns"
  ADD COLUMN IF NOT EXISTS "description" text DEFAULT '' NOT NULL,
  ADD COLUMN IF NOT EXISTS "business_objective" text DEFAULT 'increase_slow_period_traffic' NOT NULL,
  ADD COLUMN IF NOT EXISTS "loyalty_mode" text DEFAULT 'none' NOT NULL,
  ADD COLUMN IF NOT EXISTS "campaign_issuance_cap" integer,
  ADD COLUMN IF NOT EXISTS "budget_warning_threshold_bps" integer DEFAULT 8000 NOT NULL,
  ADD COLUMN IF NOT EXISTS "existing_reward_policy_on_stop" text DEFAULT 'honor_issued_valid' NOT NULL,
  ADD COLUMN IF NOT EXISTS "approved_by_user_id" uuid REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "approved_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "emergency_stopped_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "emergency_stop_reason" text,
  ADD COLUMN IF NOT EXISTS "internal_notes" text DEFAULT '' NOT NULL,
  ADD COLUMN IF NOT EXISTS "package_tier" text DEFAULT 'intro_499' NOT NULL,
  ADD COLUMN IF NOT EXISTS "planned_duration_days" integer DEFAULT 28 NOT NULL,
  ADD COLUMN IF NOT EXISTS "revision_rounds_included" integer DEFAULT 1 NOT NULL,
  ADD COLUMN IF NOT EXISTS "target_delivery_hours_tenths" integer DEFAULT 60 NOT NULL,
  ADD COLUMN IF NOT EXISTS "additional_merchant_expenses_cents" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "campaign_views_count" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "pulse_context_json" jsonb DEFAULT '{}'::jsonb NOT NULL;

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_objective_check";
ALTER TABLE "bridge_campaigns"
  ADD CONSTRAINT "bridge_campaigns_objective_check"
  CHECK ("business_objective" IN (
    'increase_slow_period_traffic',
    'encourage_first_time_visits',
    'increase_repeat_visits',
    'increase_avg_transaction',
    'promote_specific_products',
    'encourage_loyalty_enrollment'
  ));

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_loyalty_mode_check";
ALTER TABLE "bridge_campaigns"
  ADD CONSTRAINT "bridge_campaigns_loyalty_mode_check"
  CHECK ("loyalty_mode" IN ('existing_program', 'baratrust_assisted', 'none'));

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_stop_policy_check";
ALTER TABLE "bridge_campaigns"
  ADD CONSTRAINT "bridge_campaigns_stop_policy_check"
  CHECK ("existing_reward_policy_on_stop" IN ('honor_issued_valid', 'suspend_all_redemptions'));

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_phase3d_bounds_check";
ALTER TABLE "bridge_campaigns"
  ADD CONSTRAINT "bridge_campaigns_phase3d_bounds_check"
  CHECK (
    ("campaign_issuance_cap" IS NULL OR "campaign_issuance_cap" >= 0)
    AND "budget_warning_threshold_bps" >= 100 AND "budget_warning_threshold_bps" <= 10000
    AND "planned_duration_days" >= 1
    AND "revision_rounds_included" >= 0
    AND "target_delivery_hours_tenths" >= 1
    AND "additional_merchant_expenses_cents" >= 0
    AND "campaign_views_count" >= 0
  );

-- 4. Extend bridge_campaign_configs with reward expiration days & terms summary
ALTER TABLE "bridge_campaign_configs"
  ADD COLUMN IF NOT EXISTS "reward_expiry_days" integer DEFAULT 7 NOT NULL,
  ADD COLUMN IF NOT EXISTS "terms_summary" text DEFAULT '' NOT NULL;

ALTER TABLE "bridge_campaign_configs"
  DROP CONSTRAINT IF EXISTS "bridge_campaign_configs_expiry_days_check";
ALTER TABLE "bridge_campaign_configs"
  ADD CONSTRAINT "bridge_campaign_configs_expiry_days_check"
  CHECK ("reward_expiry_days" >= 1 AND "reward_expiry_days" <= 365);

-- 5. Extend bridge_transactions with confirmed subsequent visit linkage & operator review flag
ALTER TABLE "bridge_transactions"
  ADD COLUMN IF NOT EXISTS "linked_prior_visit_tx_id" uuid,
  ADD COLUMN IF NOT EXISTS "needs_review" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "review_note" text,
  ADD COLUMN IF NOT EXISTS "is_historical_baseline" boolean DEFAULT false NOT NULL;

ALTER TABLE "bridge_transactions"
  DROP CONSTRAINT IF EXISTS "bridge_transactions_prior_visit_tenant_fk";
ALTER TABLE "bridge_transactions"
  ADD CONSTRAINT "bridge_transactions_prior_visit_tenant_fk"
  FOREIGN KEY ("linked_prior_visit_tx_id", "merchant_id")
  REFERENCES "bridge_transactions"("id", "merchant_id") ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS "bridge_transactions_needs_review_idx"
  ON "bridge_transactions" ("merchant_id", "needs_review") WHERE "needs_review" = true;

-- 6. Optional non-PII Loyalty Events table (declining never invalidates earned reward;
-- first-time enrollment is tracked separately from returning visitor classification)
CREATE TABLE IF NOT EXISTS "bridge_loyalty_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "campaign_id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "issued_reward_id" uuid,
  "loyalty_mode" text NOT NULL,
  "event_status" text NOT NULL,
  "is_first_time_visitor" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_loyalty_events_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_loyalty_events_session_tenant_fk"
    FOREIGN KEY ("session_id", "merchant_id")
    REFERENCES "bridge_participation_sessions"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_loyalty_events_reward_tenant_fk"
    FOREIGN KEY ("issued_reward_id", "merchant_id")
    REFERENCES "bridge_issued_rewards"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_loyalty_events_mode_check"
    CHECK ("loyalty_mode" IN ('existing_program', 'baratrust_assisted', 'none')),
  CONSTRAINT "bridge_loyalty_events_status_check"
    CHECK ("event_status" IN ('invited', 'accepted', 'declined', 'existing_member'))
);
CREATE INDEX IF NOT EXISTS "bridge_loyalty_events_campaign_idx"
  ON "bridge_loyalty_events" ("campaign_id", "event_status");

-- 7. Human-Reviewed Merchant Reports with Immutable Approved Snapshots & Version History
CREATE TABLE IF NOT EXISTS "bridge_campaign_reports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "campaign_id" uuid NOT NULL,
  "version_number" integer NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "reporting_period_start" timestamptz NOT NULL,
  "reporting_period_end" timestamptz NOT NULL,
  "assumptions_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "frozen_snapshot_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "bi_assessment_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "operator_commentary_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "is_fictional_test_data" boolean DEFAULT true NOT NULL,
  "created_by_user_id" uuid NOT NULL REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "approved_by_user_id" uuid REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "approved_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_campaign_reports_campaign_version_unique" UNIQUE ("campaign_id", "version_number"),
  CONSTRAINT "bridge_campaign_reports_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_campaign_reports_status_check"
    CHECK ("status" IN ('draft', 'approved', 'superseded')),
  CONSTRAINT "bridge_campaign_reports_version_pos_check"
    CHECK ("version_number" >= 1),
  CONSTRAINT "bridge_campaign_reports_approval_consistency_check"
    CHECK (
      ("status" = 'draft' AND "approved_by_user_id" IS NULL AND "approved_at" IS NULL)
      OR ("status" IN ('approved', 'superseded') AND "approved_by_user_id" IS NOT NULL AND "approved_at" IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS "bridge_campaign_reports_merchant_idx"
  ON "bridge_campaign_reports" ("merchant_id", "campaign_id", "version_number" DESC);

-- 8. Internal BaraTrust-Only Campaign Economics & Delivery Time Tracking
-- STRICTLY NEVER EXPOSED TO MERCHANT-FACING ENDPOINTS OR DASHBOARDS
CREATE TABLE IF NOT EXISTS "bridge_operator_economics" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "campaign_id" uuid NOT NULL,
  "campaign_revenue_cents" integer DEFAULT 49900 NOT NULL,
  "payment_processing_bps" integer DEFAULT 290 NOT NULL,
  "payment_processing_fixed_cents" integer DEFAULT 30 NOT NULL,
  "allocated_infra_cents" integer DEFAULT 1500 NOT NULL,
  "target_hourly_rate_cents" integer DEFAULT 7500 NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_operator_economics_campaign_unique" UNIQUE ("campaign_id"),
  CONSTRAINT "bridge_operator_economics_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_operator_economics_nonneg_check"
    CHECK (
      "campaign_revenue_cents" >= 0
      AND "payment_processing_bps" >= 0 AND "payment_processing_bps" <= 2000
      AND "payment_processing_fixed_cents" >= 0
      AND "allocated_infra_cents" >= 0
      AND "target_hourly_rate_cents" >= 0
    )
);

CREATE TABLE IF NOT EXISTS "bridge_operator_delivery_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "merchant_id" uuid NOT NULL REFERENCES "bridge_merchants"("id") ON DELETE RESTRICT,
  "campaign_id" uuid NOT NULL,
  "actor_user_id" uuid NOT NULL REFERENCES "bridge_users"("id") ON DELETE RESTRICT,
  "activity_category" text NOT NULL,
  "minutes_spent" integer NOT NULL,
  "note" text DEFAULT '' NOT NULL,
  "logged_at" timestamptz DEFAULT now() NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "bridge_operator_delivery_logs_campaign_tenant_fk"
    FOREIGN KEY ("campaign_id", "merchant_id")
    REFERENCES "bridge_campaigns"("id", "merchant_id") ON DELETE RESTRICT,
  CONSTRAINT "bridge_operator_delivery_logs_category_check"
    CHECK ("activity_category" IN ('onboarding', 'configuration', 'design_preview', 'qa_launch', 'support', 'reporting')),
  CONSTRAINT "bridge_operator_delivery_logs_minutes_check"
    CHECK ("minutes_spent" >= 1 AND "minutes_spent" <= 1440)
);
CREATE INDEX IF NOT EXISTS "bridge_operator_delivery_logs_campaign_idx"
  ON "bridge_operator_delivery_logs" ("campaign_id", "logged_at" DESC);
