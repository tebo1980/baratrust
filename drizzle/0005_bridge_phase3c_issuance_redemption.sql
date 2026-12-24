-- BaraTrust Bridge — Phase 3C Issuance, Cooldown & Authoritative Redemption Migration (0005)
-- Extends Phase 3B's 13 isolated bridge_* tables with:
-- 1. Atomic campaign promotional exposure tracking (`committed_exposure_cents <= max_promotional_exposure_cents`)
-- 2. Configurable participation & cooldown policies (`one_per_campaign`, `rolling_24h`, `merchant_calendar_day`, `weekly`, `custom_cooldown`, `demo_mode`)
-- 3. Opaque server-verifiable `public_reference` & authoritative `next_eligible_at` on issued rewards
-- 4. Idempotency payload-conflict hash (`request_payload_hash`) on redemptions
--
-- IMPORTANT: Execute ONLY against disposable local PostgreSQL during Phase 3C.

ALTER TABLE "bridge_campaigns"
  ADD COLUMN IF NOT EXISTS "committed_exposure_cents" integer DEFAULT 0 NOT NULL;

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_committed_exposure_check";
ALTER TABLE "bridge_campaigns"
  ADD CONSTRAINT "bridge_campaigns_committed_exposure_check"
  CHECK ("committed_exposure_cents" >= 0 AND "committed_exposure_cents" <= "max_promotional_exposure_cents");

ALTER TABLE "bridge_campaign_configs"
  ADD COLUMN IF NOT EXISTS "participation_policy" text DEFAULT 'rolling_24h' NOT NULL,
  ADD COLUMN IF NOT EXISTS "cooldown_seconds" integer DEFAULT 86400 NOT NULL,
  ADD COLUMN IF NOT EXISTS "allow_multiple_outstanding" boolean DEFAULT false NOT NULL;

ALTER TABLE "bridge_campaign_configs"
  DROP CONSTRAINT IF EXISTS "bridge_campaign_configs_participation_policy_check";
ALTER TABLE "bridge_campaign_configs"
  ADD CONSTRAINT "bridge_campaign_configs_participation_policy_check"
  CHECK ("participation_policy" IN ('one_per_campaign', 'rolling_24h', 'merchant_calendar_day', 'weekly', 'custom_cooldown', 'demo_mode'));

ALTER TABLE "bridge_campaign_configs"
  DROP CONSTRAINT IF EXISTS "bridge_campaign_configs_cooldown_nonneg_check";
ALTER TABLE "bridge_campaign_configs"
  ADD CONSTRAINT "bridge_campaign_configs_cooldown_nonneg_check"
  CHECK ("cooldown_seconds" >= 0);

ALTER TABLE "bridge_issued_rewards"
  ADD COLUMN IF NOT EXISTS "public_reference" text,
  ADD COLUMN IF NOT EXISTS "next_eligible_at" timestamptz;

UPDATE "bridge_issued_rewards"
   SET "public_reference" = 'bt_r_' || replace("id"::text, '-', '')
 WHERE "public_reference" IS NULL;

ALTER TABLE "bridge_issued_rewards"
  ALTER COLUMN "public_reference" SET NOT NULL;

ALTER TABLE "bridge_issued_rewards"
  DROP CONSTRAINT IF EXISTS "bridge_issued_rewards_public_reference_unique";
ALTER TABLE "bridge_issued_rewards"
  ADD CONSTRAINT "bridge_issued_rewards_public_reference_unique" UNIQUE ("public_reference");

CREATE INDEX IF NOT EXISTS "bridge_issued_rewards_session_issued_idx"
  ON "bridge_issued_rewards" ("session_id", "issued_at" DESC);

ALTER TABLE "bridge_redemptions"
  ADD COLUMN IF NOT EXISTS "request_payload_hash" text DEFAULT '' NOT NULL;
