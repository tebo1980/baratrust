-- BaraTrust Bridge — Phase 3B Production Foundation Rollback (0004)
-- Cleanly drops all 13 logically isolated bridge_* tables in reverse dependency order.
-- Zero impact on Hunter, Nightwatch, or existing BaraTrust website tables.

DROP TABLE IF EXISTS "bridge_audit_events";
DROP TABLE IF EXISTS "bridge_transaction_reversals";
DROP TABLE IF EXISTS "bridge_transactions";
DROP TABLE IF EXISTS "bridge_redemptions";
DROP TABLE IF EXISTS "bridge_issued_rewards";
DROP TABLE IF EXISTS "bridge_participation_sessions";
DROP TABLE IF EXISTS "bridge_reward_definitions";
DROP TABLE IF EXISTS "bridge_campaign_configs";
DROP TABLE IF EXISTS "bridge_campaigns";
DROP TABLE IF EXISTS "bridge_staff_memberships";
DROP TABLE IF EXISTS "bridge_users";
DROP TABLE IF EXISTS "bridge_locations";
DROP TABLE IF EXISTS "bridge_merchants";
