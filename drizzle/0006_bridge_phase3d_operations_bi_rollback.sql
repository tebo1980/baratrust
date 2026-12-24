-- BaraTrust Bridge — Phase 3D Migration Rollback (0006)
-- Cleanly reverses 0006_bridge_phase3d_operations_bi.sql without disturbing 0004 + 0005 tables.

DROP TABLE IF EXISTS "bridge_operator_delivery_logs";
DROP TABLE IF EXISTS "bridge_operator_economics";
DROP TABLE IF EXISTS "bridge_campaign_reports";
DROP TABLE IF EXISTS "bridge_loyalty_events";

DROP INDEX IF EXISTS "bridge_transactions_needs_review_idx";
ALTER TABLE "bridge_transactions"
  DROP CONSTRAINT IF EXISTS "bridge_transactions_prior_visit_tenant_fk",
  DROP COLUMN IF EXISTS "linked_prior_visit_tx_id",
  DROP COLUMN IF EXISTS "needs_review",
  DROP COLUMN IF EXISTS "review_note",
  DROP COLUMN IF EXISTS "is_historical_baseline";

ALTER TABLE "bridge_campaign_configs"
  DROP CONSTRAINT IF EXISTS "bridge_campaign_configs_expiry_days_check",
  DROP COLUMN IF EXISTS "reward_expiry_days",
  DROP COLUMN IF EXISTS "terms_summary";

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_objective_check",
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_loyalty_mode_check",
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_stop_policy_check",
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_phase3d_bounds_check",
  DROP COLUMN IF EXISTS "description",
  DROP COLUMN IF EXISTS "business_objective",
  DROP COLUMN IF EXISTS "loyalty_mode",
  DROP COLUMN IF EXISTS "campaign_issuance_cap",
  DROP COLUMN IF EXISTS "budget_warning_threshold_bps",
  DROP COLUMN IF EXISTS "existing_reward_policy_on_stop",
  DROP COLUMN IF EXISTS "approved_by_user_id",
  DROP COLUMN IF EXISTS "approved_at",
  DROP COLUMN IF EXISTS "emergency_stopped_at",
  DROP COLUMN IF EXISTS "emergency_stop_reason",
  DROP COLUMN IF EXISTS "internal_notes",
  DROP COLUMN IF EXISTS "package_tier",
  DROP COLUMN IF EXISTS "planned_duration_days",
  DROP COLUMN IF EXISTS "revision_rounds_included",
  DROP COLUMN IF EXISTS "target_delivery_hours_tenths",
  DROP COLUMN IF EXISTS "additional_merchant_expenses_cents",
  DROP COLUMN IF EXISTS "campaign_views_count",
  DROP COLUMN IF EXISTS "pulse_context_json";

UPDATE "bridge_staff_memberships"
   SET "role" = 'merchant_employee'
 WHERE "role" = 'merchant_manager';

ALTER TABLE "bridge_staff_memberships"
  DROP CONSTRAINT IF EXISTS "bridge_staff_memberships_role_check";
ALTER TABLE "bridge_staff_memberships"
  ADD CONSTRAINT "bridge_staff_memberships_role_check"
  CHECK ("role" IN ('merchant_owner', 'merchant_employee'));

UPDATE "bridge_merchants"
   SET "status" = 'offboarded'
 WHERE "status" = 'archived';

ALTER TABLE "bridge_merchants"
  DROP CONSTRAINT IF EXISTS "bridge_merchants_status_check";
ALTER TABLE "bridge_merchants"
  ADD CONSTRAINT "bridge_merchants_status_check"
  CHECK ("status" IN ('active', 'suspended', 'offboarded'));

ALTER TABLE "bridge_merchants"
  DROP COLUMN IF EXISTS "industry_label",
  DROP COLUMN IF EXISTS "archived_at",
  DROP COLUMN IF EXISTS "internal_notes";
