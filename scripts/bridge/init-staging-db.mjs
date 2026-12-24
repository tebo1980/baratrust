#!/usr/bin/env node
/**
 * BaraTrust Bridge — Safe Staging Database Initializer & Synthetic Pilot Seed (Phase 3E.1)
 *
 * Strictly initializes an isolated staging PostgreSQL branch (`BRIDGE_STAGING_DATABASE_URL`)
 * with migrations 0004–0006 and the fictional pilot merchant:
 *   "Riverview Links & Sim Lounge" — Campaign: "Midweek Play & Save" ($10 off $55+)
 *
 * SAFETY GUARANTEES (FAIL-CLOSED):
 * - Requires `--confirm-staging` CLI flag.
 * - Requires `BRIDGE_RUNTIME_ENV === "staging"`.
 * - Refuses to run when `VERCEL_ENV === "production"`.
 * - Requires `BRIDGE_STAGING_DATABASE_URL` and REFUSES any fallback to `DATABASE_URL` / `POSTGRES_*`.
 * - Refuses to run if `BRIDGE_STAGING_DATABASE_URL` matches any production DB variable.
 * - Seeds strictly fictional synthetic records — NEVER copies or touches production customer data.
 *
 * Usage:
 *   BRIDGE_RUNTIME_ENV=staging BRIDGE_STAGING_DATABASE_URL="postgres://..." node scripts/bridge/init-staging-db.mjs --confirm-staging
 */

import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const confirmed = args.has('--confirm-staging');

function normalizeUrl(raw) {
  return (raw || '').trim().replace(/\/+$/, '');
}

function fail(message) {
  console.error(`[init-staging-db] BLOCKED: ${message}`);
  process.exit(1);
}

if (!confirmed && !dryRun) {
  fail('Pass --confirm-staging (or --dry-run) to execute staging database initialization.');
}

if (process.env.VERCEL_ENV === 'production') {
  fail('Cannot run staging initializer under VERCEL_ENV=production.');
}

if (process.env.BRIDGE_RUNTIME_ENV !== 'staging') {
  fail('BRIDGE_RUNTIME_ENV must equal "staging".');
}

const stagingUrl = normalizeUrl(process.env.BRIDGE_STAGING_DATABASE_URL);
if (!stagingUrl) {
  fail('BRIDGE_STAGING_DATABASE_URL is required (fallback to DATABASE_URL / POSTGRES_URL is disabled).');
}

const prodVars = [
  'DATABASE_URL',
  'POSTGRES_URL',
  'POSTGRES_DATABASE_URL',
  'POSTGRES_DATABASE_URL_UNPOOLED',
  'POSTGRES_PRISMA_URL',
  'BRIDGE_DATABASE_URL',
];
for (const key of prodVars) {
  if (normalizeUrl(process.env[key]) && normalizeUrl(process.env[key]) === stagingUrl) {
    fail(`BRIDGE_STAGING_DATABASE_URL matches ${key}. Staging must use an isolated synthetic database branch.`);
  }
}

const repoRoot = process.cwd();
const migrationFiles = [
  'drizzle/0004_bridge_production_foundation.sql',
  'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
  'drizzle/0006_bridge_phase3d_operations_bi.sql',
];

for (const rel of migrationFiles) {
  const full = path.join(repoRoot, rel);
  if (!fs.existsSync(full)) {
    fail(`Required migration file missing: ${rel}`);
  }
}

// Deterministic synthetic IDs for staging-only Riverview Links & Sim Lounge
const STAGING_IDS = {
  merchant: '91000000-0000-4000-8000-000000000001',
  location: '92000000-0000-4000-8000-000000000001',
  campaign: '93000000-0000-4000-8000-000000000001',
  config: '93500000-0000-4000-8000-000000000001',
  reward: '94000000-0000-4000-8000-000000000001',
  users: {
    operatorTodd: '95000000-0000-4000-8000-000000000001',
    operatorNoelah: '95000000-0000-4000-8000-000000000002',
    owner: '95000000-0000-4000-8000-000000000003',
    manager: '95000000-0000-4000-8000-000000000004',
    employee: '95000000-0000-4000-8000-000000000005',
  },
};

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        mode: 'dry_run',
        stagingGuardPassed: true,
        migrationsToApply: migrationFiles,
        syntheticMerchant: 'Riverview Links & Sim Lounge',
        syntheticCampaign: 'Midweek Play & Save ($10 off $55+)',
        rolesPrepared: [
          'BaraTrust Operator (Todd / Noelah)',
          'Merchant Owner (Riverview Links)',
          'Merchant Manager (Riverview Links)',
          'Counter Employee (Riverview Links)',
          'Anonymous Customer (No account required)',
        ],
      },
      null,
      2
    )
  );
  process.exit(0);
}

async function run() {
  const pool = new Pool({ connectionString: stagingUrl, max: 4 });
  const client = await pool.connect();
  try {
    console.log('[init-staging-db] Applying Bridge migrations 0004–0006 to isolated staging branch...');
    for (const rel of migrationFiles) {
      const sql = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      await client.query(sql);
      console.log(`  ✓ Applied ${rel}`);
    }

    await client.query('BEGIN');

    // 1. Seed fictional merchant: Riverview Links & Sim Lounge
    await client.query(
      `INSERT INTO bridge_merchants (
         id, slug, business_name, industry_label, tagline,
         primary_color, accent_color, surface_color, status, internal_notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9)
       ON CONFLICT (id) DO UPDATE SET
         business_name = EXCLUDED.business_name,
         tagline = EXCLUDED.tagline,
         status = 'active'`,
      [
        STAGING_IDS.merchant,
        'riverview-links',
        'Riverview Links & Sim Lounge',
        'Indoor Golf & Social Lounge (Fictional Staging Pilot)',
        'Midweek simulator bays, craft kitchen & social lounge',
        '#143B2E',
        '#D97706',
        '#F6F3EC',
        'Fictional staging acceptance merchant for Todd & Noelah two-phone testing. Zero real customer data.',
      ]
    );

    // 2. Seed fictional location (Eastern Time — Louisville / Southern Indiana)
    await client.query(
      `INSERT INTO bridge_locations (
         id, merchant_id, name, address_line, city, state, postal_code, business_timezone, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         business_timezone = EXCLUDED.business_timezone`,
      [
        STAGING_IDS.location,
        STAGING_IDS.merchant,
        'Riverfront Lounge — Main Bay Floor',
        '400 Riverside Drive (Fictional Test Address)',
        'Jeffersonville',
        'IN',
        '47130',
        'America/Kentucky/Louisville',
      ]
    );

    // 3. Seed 5 staging identity mappings (Bind Clerk Dev emails via CLERK_STAGING_* env vars or placeholders)
    const users = [
      {
        id: STAGING_IDS.users.operatorTodd,
        clerkId: process.env.STAGING_CLERK_OPERATOR_TODD_ID || 'clerk_staging_operator_todd',
        email: process.env.STAGING_OPERATOR_TODD_EMAIL || 'todd-staging@baratrust.example',
        name: 'Todd (BaraTrust Operator)',
        isAdmin: true,
        role: null,
        locId: null,
      },
      {
        id: STAGING_IDS.users.operatorNoelah,
        clerkId: process.env.STAGING_CLERK_OPERATOR_NOELAH_ID || 'clerk_staging_operator_noelah',
        email: process.env.STAGING_OPERATOR_NOELAH_EMAIL || 'noelah-staging@baratrust.example',
        name: 'Noelah (BaraTrust Operator)',
        isAdmin: true,
        role: null,
        locId: null,
      },
      {
        id: STAGING_IDS.users.owner,
        clerkId: process.env.STAGING_CLERK_OWNER_ID || 'clerk_staging_riverview_owner',
        email: process.env.STAGING_OWNER_EMAIL || 'owner-staging@riverviewlinks.example',
        name: 'Jordan Hayes (Riverview Owner)',
        isAdmin: false,
        role: 'merchant_owner',
        locId: null,
      },
      {
        id: STAGING_IDS.users.manager,
        clerkId: process.env.STAGING_CLERK_MANAGER_ID || 'clerk_staging_riverview_manager',
        email: process.env.STAGING_MANAGER_EMAIL || 'manager-staging@riverviewlinks.example',
        name: 'Morgan Ellis (Riverview Manager)',
        isAdmin: false,
        role: 'merchant_manager',
        locId: STAGING_IDS.location,
      },
      {
        id: STAGING_IDS.users.employee,
        clerkId: process.env.STAGING_CLERK_EMPLOYEE_ID || 'clerk_staging_riverview_cashier',
        email: process.env.STAGING_EMPLOYEE_EMAIL || 'cashier-staging@riverviewlinks.example',
        name: 'Sam Rivera (Riverview Counter Cashier)',
        isAdmin: false,
        role: 'merchant_employee',
        locId: STAGING_IDS.location,
      },
    ];

    for (const u of users) {
      await client.query(
        `INSERT INTO bridge_users (id, clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           clerk_user_id = EXCLUDED.clerk_user_id,
           email = EXCLUDED.email,
           display_name = EXCLUDED.display_name,
           is_baratrust_admin = EXCLUDED.is_baratrust_admin`,
        [u.id, u.clerkId, u.email, u.name, u.isAdmin]
      );
      if (u.role) {
        await client.query(
          `INSERT INTO bridge_staff_memberships (merchant_id, location_id, user_id, role, is_active)
           VALUES ($1, $2, $3, $4, true)
           ON CONFLICT (merchant_id, user_id) DO UPDATE SET
             role = EXCLUDED.role,
             location_id = EXCLUDED.location_id,
             is_active = true,
             revoked_at = NULL`,
          [STAGING_IDS.merchant, u.locId, u.id, u.role]
        );
      }
    }

    // 4. Seed active campaign: Midweek Play & Save ($10 off $55+)
    // Configured with generous staging window (all 7 days, 08:00–23:59) so Todd & Noelah can test on any day,
    // while preserving real window enforcement tests!
    const now = new Date();
    const startsAt = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const endsAt = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();

    await client.query(
      `INSERT INTO bridge_campaigns (
         id, merchant_id, location_id, slug, name, description,
         experience_template, business_objective, status,
         starts_at, ends_at, business_timezone,
         eligible_weekdays, window_start_minute, window_end_minute,
         participation_policy, cooldown_seconds, allow_multiple_outstanding,
         loyalty_mode, campaign_fee_cents, additional_merchant_expenses_cents,
         assumed_incrementality_bps, assumed_contribution_margin_bps,
         existing_reward_policy_on_stop
       ) VALUES (
         $1, $2, $3, 'midweek-play-and-save', 'Midweek Play & Save',
         'Fictional staging pilot campaign: $10 off any qualifying $55+ simulator bay and lounge purchase.',
         'guaranteed-offer', 'increase_slow_period_traffic', 'active',
         $4, $5, 'America/Kentucky/Louisville',
         ARRAY[0,1,2,3,4,5,6], 480, 1439,
         'rolling_24h', 86400, false,
         'none', 49900, 0,
         6000, 6500, 'honor_issued_valid'
       )
       ON CONFLICT (id) DO UPDATE SET
         status = 'active',
         ends_at = EXCLUDED.ends_at`,
      [STAGING_IDS.campaign, STAGING_IDS.merchant, STAGING_IDS.location, startsAt, endsAt]
    );

    await client.query(
      `INSERT INTO bridge_campaign_configs (
         id, merchant_id, campaign_id, version_number,
         headline, subheadline, cta_label, terms_summary,
         reward_expiry_days, campaign_max_issuances, max_exposure_cents, budget_warning_pct,
         is_published_version
       ) VALUES (
         $1, $2, $3, 1,
         '$10 Off Your $55+ Simulator Bay & Lounge Visit',
         'Claim your pass in one tap — present the QR code at checkout.',
         'Claim My $10 Pass',
         'Valid on qualifying orders of $55.00 or more before tax. Limit one pass per 24 hours. Non-transferable. Fictional staging pilot.',
         14, 150, 150000, 80, true
       )
       ON CONFLICT (id) DO NOTHING`,
      [STAGING_IDS.config, STAGING_IDS.merchant, STAGING_IDS.campaign]
    );

    await client.query(
      `INSERT INTO bridge_reward_definitions (
         id, merchant_id, campaign_id, config_id,
         title, subtitle, badge_label, is_price_discount,
         retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents,
         distribution_weight, max_inventory, issued_count, terms_json
       ) VALUES (
         $1, $2, $3, $4,
         '$10 Off $55+ Bay & Kitchen Visit',
         'Valid on any qualifying order of $55 or more before tax',
         '$10 OFF', true,
         1000, 1000, 0, 5500,
         100, 150, 0,
         '["Valid on qualifying orders of $55.00 or more pre-discount","Single-use pass; present QR code at checkout","Fictional staging pilot — no real monetary value"]'::jsonb
       )
       ON CONFLICT (id) DO NOTHING`,
      [STAGING_IDS.reward, STAGING_IDS.merchant, STAGING_IDS.campaign, STAGING_IDS.config]
    );

    await client.query('COMMIT');
    console.log('[init-staging-db] ✓ Staging database initialized cleanly with synthetic Riverview Links pilot!');
    console.log('  Customer Campaign Path: /play/riverview-links/midweek-play-and-save');
    console.log('  Merchant Redemption Path: /merchant/redeem');
    console.log('  Merchant Dashboard Path: /merchant/dashboard');
    console.log('  Operator Console Path: /internal/bridge');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[init-staging-db] FAILED:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

run().then(() => process.exit(process.exitCode || 0));
