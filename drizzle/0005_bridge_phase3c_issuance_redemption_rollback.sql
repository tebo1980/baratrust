-- BaraTrust Bridge — Phase 3C Migration Rollback (0005)
-- Cleanly reverts Phase 3C schema extensions while preserving Phase 3B tables intact.

ALTER TABLE "bridge_redemptions"
  DROP COLUMN IF EXISTS "request_payload_hash";

DROP INDEX IF EXISTS "bridge_issued_rewards_session_issued_idx";
ALTER TABLE "bridge_issued_rewards"
  DROP CONSTRAINT IF EXISTS "bridge_issued_rewards_public_reference_unique",
  DROP COLUMN IF EXISTS "next_eligible_at",
  DROP COLUMN IF EXISTS "public_reference";

ALTER TABLE "bridge_campaign_configs"
  DROP CONSTRAINT IF EXISTS "bridge_campaign_configs_cooldown_nonneg_check",
  DROP CONSTRAINT IF EXISTS "bridge_campaign_configs_participation_policy_check",
  DROP COLUMN IF EXISTS "allow_multiple_outstanding",
  DROP COLUMN IF EXISTS "cooldown_seconds",
  DROP COLUMN IF EXISTS "participation_policy";

ALTER TABLE "bridge_campaigns"
  DROP CONSTRAINT IF EXISTS "bridge_campaigns_committed_exposure_check",
  DROP COLUMN IF EXISTS "committed_exposure_cents";
