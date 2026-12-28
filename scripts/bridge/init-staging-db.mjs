#!/usr/bin/env node
/**
 * BaraTrust Bridge — Safe Staging Database Initializer & Synthetic Pilot Seed (Phase 3E.2)
 *
 * Audited line-by-line against migrations 0004, 0005, and 0006.
 * Initializes an isolated staging PostgreSQL database (`BRIDGE_STAGING_DATABASE_URL`)
 * with:
 * - Independent database identity guard (`bridge_staging_identity`)
 * - Migrations 0004, 0005, and 0006
 * - Fictional staging merchant: "Riverview Links & Sim Lounge"
 * - Fictional location: "Riverfront Lounge — Main Bay Floor" (`America/Kentucky/Louisville`)
 * - All 5 staging staff identity mappings (Todd Operator, Noelah Operator, Owner, Manager, Cashier)
 * - Active clean-slate two-phone acceptance campaign: "Midweek Play & Save" ($10 Off $55+)
 *
 * SAFETY GUARANTEES (FAIL-CLOSED):
 * - Requires `--confirm-staging` CLI flag.
 * - Requires ALL 10 staging safety invariants (valid `BRIDGE_RUNTIME_ENV=staging`,
 *   isolated `BRIDGE_STAGING_DATABASE_URL` distinct in URL AND host+db from inherited
 *   production DB vars, explicit `BRIDGE_EXPECTED_STAGING_DB_IDENTITY`, `pk_test_*`/`sk_test_*`,
 *   32+ char `BRIDGE_SESSION_SECRET`, `CUSTOMER_AUTO_ACK_ENABLED=false`, GA unset,
 *   and `BRIDGE_LOCAL_TEST_AUTH_ENABLED !== 'true'`).
 * - Independently verifies the target PostgreSQL database contains ZERO live rows in known
 *   non-Bridge production tables (`reality_checks`, `customer_inquiries`, `leads`, `stripe_events`,
 *   `acquisition_prospects`) and matches `BRIDGE_EXPECTED_STAGING_DB_IDENTITY` before migrating.
 * - 100% idempotent on repeat runs without creating duplicate rows or altering live redemptions.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const confirmed = args.has('--confirm-staging');

const FORBIDDEN_NON_BRIDGE_TABLES = [
  'reality_checks',
  'customer_inquiries',
  'leads',
  'stripe_events',
  'acquisition_prospects',
];

function normalizeUrl(raw) {
  return (raw || '').trim().replace(/\/+$/, '');
}

function parsePgTarget(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null;
    const database = parsed.pathname.replace(/^\/+/, '').trim().toLowerCase();
    if (!database) return null;
    return {
      hostname: parsed.hostname.toLowerCase().replace(/-pooler\./, '.'),
      port: parsed.port || '5432',
      database,
    };
  } catch {
    return null;
  }
}

function fail(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  for (const m of list) {
    console.error(`[init-staging-db] BLOCKED: ${m}`);
  }
  process.exit(1);
}

// Fail-closed environment validation (mirrors src/lib/bridge/staging-guard.ts with zero secret logging)
function validateStagingEnv(env) {
  const issues = [];
  if (env.VERCEL_ENV === 'production') {
    issues.push('Cannot run staging initializer under VERCEL_ENV=production.');
  }
  if (env.BRIDGE_RUNTIME_ENV !== 'staging') {
    issues.push('BRIDGE_RUNTIME_ENV must be explicitly set to "staging".');
  }

  const stagingUrl = normalizeUrl(env.BRIDGE_STAGING_DATABASE_URL);
  const parsedStaging = stagingUrl ? parsePgTarget(stagingUrl) : null;
  if (!stagingUrl || !parsedStaging) {
    issues.push(
      'BRIDGE_STAGING_DATABASE_URL must be a valid postgres:// connection string (fallback to DATABASE_URL / POSTGRES_URL is disabled).'
    );
  } else {
    const prodVars = [
      'DATABASE_URL',
      'POSTGRES_URL',
      'POSTGRES_DATABASE_URL',
      'POSTGRES_DATABASE_URL_UNPOOLED',
      'POSTGRES_PRISMA_URL',
      'BRIDGE_DATABASE_URL',
    ];
    for (const key of prodVars) {
      const candidate = normalizeUrl(env[key]);
      if (!candidate) continue;
      if (candidate === stagingUrl) {
        issues.push(`BRIDGE_STAGING_DATABASE_URL matches ${key}.`);
      } else {
        const parsedProd = parsePgTarget(candidate);
        if (
          parsedProd &&
          parsedProd.hostname === parsedStaging.hostname &&
          parsedProd.database === parsedStaging.database
        ) {
          issues.push(`BRIDGE_STAGING_DATABASE_URL resolves to the same host and database as ${key}.`);
        }
      }
    }
  }

  const expectedIdentity = (env.BRIDGE_EXPECTED_STAGING_DB_IDENTITY || '').trim();
  if (!expectedIdentity || /^prod(uction)?$/i.test(expectedIdentity) || !/^[a-z0-9_-]{6,64}$/i.test(expectedIdentity)) {
    issues.push(
      'BRIDGE_EXPECTED_STAGING_DB_IDENTITY must be a non-production staging identifier (6–64 chars, e.g. "bridge_staging_synthetic").'
    );
  }

  const clerkPk = (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || '').trim();
  const clerkSk = (env.CLERK_SECRET_KEY || '').trim();
  if (!clerkPk.startsWith('pk_test_')) {
    issues.push('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY must be a Clerk Development key (pk_test_*).');
  }
  if (!clerkSk.startsWith('sk_test_')) {
    issues.push('CLERK_SECRET_KEY must be a Clerk Development key (sk_test_*).');
  }

  if ((env.BRIDGE_SESSION_SECRET || '').trim().length < 32) {
    issues.push('BRIDGE_SESSION_SECRET (minimum 32 characters) is required.');
  }
  if (env.CUSTOMER_AUTO_ACK_ENABLED !== 'false') {
    issues.push('CUSTOMER_AUTO_ACK_ENABLED must be explicitly "false".');
  }
  if ((env.NEXT_PUBLIC_GA_MEASUREMENT_ID || '').trim()) {
    issues.push('NEXT_PUBLIC_GA_MEASUREMENT_ID must be unset/empty in staging.');
  }
  if (env.BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true') {
    issues.push('BRIDGE_LOCAL_TEST_AUTH_ENABLED must be false in staging.');
  }

  return { issues, stagingUrl, expectedIdentity };
}

if (!confirmed && !dryRun) {
  fail('Pass --confirm-staging (or --dry-run) to execute staging database initialization.');
}

const { issues, stagingUrl, expectedIdentity } = validateStagingEnv(process.env);
if (issues.length > 0) {
  fail(issues);
}

const repoRoot = process.cwd();
const migrationFiles = [
  'drizzle/0004_bridge_production_foundation.sql',
  'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
  'drizzle/0006_bridge_phase3d_operations_bi.sql',
];
for (const rel of migrationFiles) {
  if (!fs.existsSync(path.join(repoRoot, rel))) {
    fail(`Required migration file missing: ${rel}`);
  }
}

// Deterministic synthetic UUIDs for staging-only Riverview Links & Sim Lounge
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
        expectedDatabaseIdentity: expectedIdentity,
        migrationsToApply: migrationFiles,
        syntheticMerchant: 'Riverview Links & Sim Lounge',
        syntheticCampaign: 'Midweek Play & Save ($10 off $55+)',
        rolesPrepared: [
          'Todd (BaraTrust Operator)',
          'Noelah (BaraTrust Operator)',
          'Jordan Hayes (Riverview Owner)',
          'Morgan Ellis (Riverview Manager)',
          'Sam Rivera (Riverview Counter Cashier)',
        ],
      },
      null,
      2
    )
  );
  process.exit(0);
}

async function verifyIndependentDatabaseIdentity(client) {
  const dbRes = await client.query('SELECT current_database() AS db_name');
  const dbName = dbRes.rows[0]?.db_name || 'unknown';

  // 1. Refuse if any known non-Bridge production table exists with rows
  for (const tbl of FORBIDDEN_NON_BRIDGE_TABLES) {
    const reg = await client.query('SELECT to_regclass($1) AS reg', [`public.${tbl}`]);
    if (reg.rows[0]?.reg) {
      const cnt = await client.query(`SELECT COUNT(*)::int AS cnt FROM "${tbl}"`);
      if ((cnt.rows[0]?.cnt || 0) > 0) {
        throw new Error(
          `Database "${dbName}" contains ${cnt.rows[0].cnt} live rows in non-Bridge table "${tbl}". Refusing staging initialization.`
        );
      }
    }
  }

  // 2. Check existing bridge_staging_identity if table already exists
  const idReg = await client.query(`SELECT to_regclass('public.bridge_staging_identity') AS reg`);
  if (idReg.rows[0]?.reg) {
    const existing = await client.query(
      `SELECT environment_tag, identity_key FROM bridge_staging_identity WHERE id = 1`
    );
    if (existing.rows[0]) {
      if (existing.rows[0].environment_tag !== 'staging_synthetic') {
        throw new Error(
          `Database "${dbName}" has environment_tag="${existing.rows[0].environment_tag}" (expected "staging_synthetic").`
        );
      }
      if (existing.rows[0].identity_key !== expectedIdentity) {
        throw new Error(
          `Database "${dbName}" has identity_key="${existing.rows[0].identity_key}" which does not match BRIDGE_EXPECTED_STAGING_DB_IDENTITY="${expectedIdentity}".`
        );
      }
    }
  }

  return dbName;
}

async function run() {
  const pool = new Pool({ connectionString: stagingUrl, max: 4 });
  const client = await pool.connect();
  try {
    const dbName = await verifyIndependentDatabaseIdentity(client);
    console.log(
      `[init-staging-db] Independent DB identity check PASSED on database "${dbName}" (expected="${expectedIdentity}").`
    );

    // Create & stamp bridge_staging_identity marker table (idempotent)
    await client.query(`
      CREATE TABLE IF NOT EXISTS "bridge_staging_identity" (
        "id" integer PRIMARY KEY CHECK ("id" = 1),
        "environment_tag" text NOT NULL CHECK ("environment_tag" = 'staging_synthetic'),
        "identity_key" text NOT NULL,
        "initialized_at" timestamptz DEFAULT now() NOT NULL,
        "last_verified_at" timestamptz DEFAULT now() NOT NULL
      );
    `);
    await client.query(
      `INSERT INTO "bridge_staging_identity" ("id", "environment_tag", "identity_key")
       VALUES (1, 'staging_synthetic', $1)
       ON CONFLICT ("id") DO UPDATE SET
         "last_verified_at" = now()
       WHERE "bridge_staging_identity"."environment_tag" = 'staging_synthetic'
         AND "bridge_staging_identity"."identity_key" = EXCLUDED."identity_key"`,
      [expectedIdentity]
    );

    console.log('[init-staging-db] Applying Bridge migrations 0004–0006...');
    for (const rel of migrationFiles) {
      const sql = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      await client.query(sql);
      console.log(`  ✓ Applied ${rel}`);
    }

    await client.query('BEGIN');

    // 1. bridge_merchants (0004 + 0006 columns)
    await client.query(
      `INSERT INTO "bridge_merchants" (
         "id", "slug", "business_name", "industry_label", "tagline",
         "primary_color", "accent_color", "surface_color", "status", "internal_notes"
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9)
       ON CONFLICT ("id") DO UPDATE SET
         "business_name" = EXCLUDED."business_name",
         "industry_label" = EXCLUDED."industry_label",
         "tagline" = EXCLUDED."tagline",
         "status" = 'active',
         "updated_at" = now()`,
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

    // 2. bridge_locations (0004 columns)
    await client.query(
      `INSERT INTO "bridge_locations" (
         "id", "merchant_id", "name", "address_line", "city", "state", "postal_code",
         "business_timezone", "is_active"
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
       ON CONFLICT ("id") DO UPDATE SET
         "name" = EXCLUDED."name",
         "business_timezone" = EXCLUDED."business_timezone",
         "is_active" = true,
         "updated_at" = now()`,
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

    // 3. bridge_users & bridge_staff_memberships (0004 + 0006 roles: merchant_owner, merchant_manager, merchant_employee)
    const staffIdentities = [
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

    for (const u of staffIdentities) {
      await client.query(
        `INSERT INTO "bridge_users" ("id", "clerk_user_id", "email", "display_name", "is_baratrust_admin")
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT ("id") DO UPDATE SET
           "clerk_user_id" = EXCLUDED."clerk_user_id",
           "email" = EXCLUDED."email",
           "display_name" = EXCLUDED."display_name",
           "is_baratrust_admin" = EXCLUDED."is_baratrust_admin",
           "updated_at" = now()`,
        [u.id, u.clerkId, u.email, u.name, u.isAdmin]
      );
      if (u.role) {
        await client.query(
          `INSERT INTO "bridge_staff_memberships" ("merchant_id", "location_id", "user_id", "role", "is_active", "revoked_at")
           VALUES ($1, $2, $3, $4, true, NULL)
           ON CONFLICT ("merchant_id", "user_id") DO UPDATE SET
             "role" = EXCLUDED."role",
             "location_id" = EXCLUDED."location_id",
             "is_active" = true,
             "revoked_at" = NULL,
             "updated_at" = now()`,
          [STAGING_IDS.merchant, u.locId, u.id, u.role]
        );
      }
    }

    // 4. bridge_campaigns (EXACT 0004 + 0005 + 0006 columns!)
    // Fixed deterministic schedule window around current date so re-running never drifts or breaks active state.
    const startsAtIso = '2026-01-01T00:00:00-05:00';
    const endsAtIso = '2027-12-31T23:59:59-05:00';

    await client.query(
      `INSERT INTO "bridge_campaigns" (
         "id", "merchant_id", "location_id", "slug", "name", "description",
         "experience_template", "business_objective", "status",
         "is_primary_for_merchant", "allow_randomized_live",
         "business_timezone", "starts_at", "ends_at",
         "max_promotional_exposure_cents", "committed_exposure_cents",
         "loyalty_mode", "campaign_issuance_cap", "budget_warning_threshold_bps",
         "existing_reward_policy_on_stop", "approved_by_user_id", "approved_at",
         "internal_notes", "package_tier", "planned_duration_days",
         "revision_rounds_included", "target_delivery_hours_tenths",
         "additional_merchant_expenses_cents", "campaign_views_count", "pulse_context_json"
       ) VALUES (
         $1, $2, $3, 'midweek-play-and-save', 'Midweek Play & Save',
         'Fictional clean-slate staging campaign for two-phone acceptance testing: $10 off any qualifying $55+ simulator bay and lounge purchase.',
         'guaranteed-offer', 'increase_slow_period_traffic', 'active',
         true, false,
         'America/Kentucky/Louisville', $4::timestamptz, $5::timestamptz,
         150000, 0,
         'none', 150, 8000,
         'honor_issued_valid', $6, now(),
         'Clean-slate staging two-phone acceptance fixture (separate from the 4-week Riverview historical pilot dataset).',
         'intro_499', 28,
         1, 60,
         0, 0, '{"source":"staging_two_phone_acceptance_kit"}'::jsonb
       )
       ON CONFLICT ("id") DO UPDATE SET
         "name" = EXCLUDED."name",
         "description" = EXCLUDED."description",
         "status" = 'active',
         "ends_at" = EXCLUDED."ends_at",
         "updated_at" = now()`,
      [
        STAGING_IDS.campaign,
        STAGING_IDS.merchant,
        STAGING_IDS.location,
        startsAtIso,
        endsAtIso,
        STAGING_IDS.users.operatorTodd,
      ]
    );

    // 5. bridge_campaign_configs (EXACT 0004 + 0005 + 0006 columns — UNIQUE(campaign_id)!)
    // Eligible all 7 weekdays [0..6], 08:00–23:59 (480–1439) so Todd & Noelah can test on any day.
    await client.query(
      `INSERT INTO "bridge_campaign_configs" (
         "id", "campaign_id", "merchant_id",
         "eligible_weekdays", "window_start_minute", "window_end_minute",
         "headline", "subheadline", "cta_label",
         "branding_overrides_json",
         "service_fee_cents", "default_incrementality_bps", "default_margin_bps",
         "participation_policy", "cooldown_seconds", "allow_multiple_outstanding",
         "reward_expiry_days", "terms_summary"
       ) VALUES (
         $1, $2, $3,
         '[0,1,2,3,4,5,6]'::jsonb, 480, 1439,
         '$10 Off Your $55+ Simulator Bay & Lounge Visit',
         'Claim your pass in one tap — present the QR code at checkout.',
         'Claim My $10 Pass',
         '{}'::jsonb,
         49900, 6000, 6500,
         'rolling_24h', 86400, false,
         14,
         'Valid on qualifying orders of $55.00 or more pre-discount. Limit one pass per 24 hours. Fictional staging test offer.'
       )
       ON CONFLICT ("campaign_id") DO UPDATE SET
         "headline" = EXCLUDED."headline",
         "subheadline" = EXCLUDED."subheadline",
         "cta_label" = EXCLUDED."cta_label",
         "terms_summary" = EXCLUDED."terms_summary",
         "updated_at" = now()`,
      [STAGING_IDS.config, STAGING_IDS.campaign, STAGING_IDS.merchant]
    );

    // 6. bridge_reward_definitions (EXACT 0004 columns — NO config_id, includes code_prefix!)
    // ON CONFLICT preserves existing issued_count so idempotent re-runs never corrupt live test inventory!
    await client.query(
      `INSERT INTO "bridge_reward_definitions" (
         "id", "campaign_id", "merchant_id", "code_prefix",
         "title", "subtitle", "badge_label", "is_price_discount",
         "retail_value_cents", "discount_cents", "physical_cogs_cents", "min_spend_cents",
         "distribution_weight", "max_inventory", "issued_count", "terms_json", "is_active"
       ) VALUES (
         $1, $2, $3, 'RVL',
         '$10 Off $55+ Simulator Bay & Lounge Visit',
         'Valid on any qualifying order of $55 or more before tax',
         '$10 OFF', true,
         1000, 1000, 0, 5500,
         100, 150, 0,
         '["Valid on qualifying orders of $55.00 or more pre-discount","Single-use pass; present QR code at checkout","Fictional staging pilot — no real monetary value"]'::jsonb,
         true
       )
       ON CONFLICT ("id") DO UPDATE SET
         "title" = EXCLUDED."title",
         "subtitle" = EXCLUDED."subtitle",
         "badge_label" = EXCLUDED."badge_label",
         "terms_json" = EXCLUDED."terms_json",
         "is_active" = true,
         "updated_at" = now()`,
      [STAGING_IDS.reward, STAGING_IDS.campaign, STAGING_IDS.merchant]
    );

    // 7. bridge_operator_economics (0006 internal $499 package row — idempotent)
    await client.query(
      `INSERT INTO "bridge_operator_economics" (
         "merchant_id", "campaign_id", "campaign_revenue_cents",
         "payment_processing_bps", "payment_processing_fixed_cents",
         "allocated_infra_cents", "target_hourly_rate_cents"
       ) VALUES ($1, $2, 49900, 290, 30, 1500, 7500)
       ON CONFLICT ("campaign_id") DO NOTHING`,
      [STAGING_IDS.merchant, STAGING_IDS.campaign]
    );

    await client.query('COMMIT');

    // Verify final counts inside the database
    const verify = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM bridge_merchants) AS merchants,
        (SELECT COUNT(*)::int FROM bridge_locations) AS locations,
        (SELECT COUNT(*)::int FROM bridge_users) AS users,
        (SELECT COUNT(*)::int FROM bridge_staff_memberships) AS memberships,
        (SELECT COUNT(*)::int FROM bridge_campaigns) AS campaigns,
        (SELECT COUNT(*)::int FROM bridge_campaign_configs) AS configs,
        (SELECT COUNT(*)::int FROM bridge_reward_definitions) AS rewards,
        (SELECT identity_key FROM bridge_staging_identity WHERE id = 1) AS verified_identity
    `);

    console.log(
      JSON.stringify(
        {
          status: 'OK',
          databaseName: dbName,
          counts: verify.rows[0],
          routes: {
            customerCampaign: '/play/riverview-links/midweek-play-and-save',
            merchantRedeem: '/merchant/redeem',
            merchantDashboard: '/merchant/dashboard',
            operatorConsole: '/internal/bridge',
          },
        },
        null,
        2
      )
    );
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
