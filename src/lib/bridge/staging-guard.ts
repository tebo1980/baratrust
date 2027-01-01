/**
 * BaraTrust Bridge — Protected Staging Safety & Isolation Guard (Phase 3E.2)
 *
 * Guarantees that ANY staging or preview deployment (`BRIDGE_RUNTIME_ENV === 'staging'`,
 * `VERCEL_GIT_COMMIT_REF` starting with `staging/`, OR `VERCEL_ENV === 'preview'`):
 * 1. Fails CLOSED if `BRIDGE_RUNTIME_ENV` is missing, empty, or set to anything other than `'staging'`.
 * 2. NEVER falls back to production `DATABASE_URL` or `POSTGRES_*` connection strings.
 * 3. Compares BOTH normalized URLs AND parsed `hostname + database` pairs against all inherited
 *    production DB variables so pooled vs. unpooled URLs on the same production host/DB are blocked.
 * 4. Requires explicit `BRIDGE_EXPECTED_STAGING_DB_IDENTITY` AND independently verifies the database
 *    identity table (`bridge_staging_identity`) + absence of production non-Bridge tables with live rows.
 * 5. Hard-blocks production Clerk keys (`pk_live_*` / `sk_live_*`) and requires `pk_test_*` / `sk_test_*`.
 * 6. Requires a dedicated `>= 32`-character `BRIDGE_SESSION_SECRET`.
 * 7. Hard-blocks outbound email (`CUSTOMER_AUTO_ACK_ENABLED !== 'false'`), production analytics
 *    (`NEXT_PUBLIC_GA_MEASUREMENT_ID` set), and synthetic auth shortcuts (`BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true'`).
 * 8. Restricts staging middleware strictly to Bridge routes + Clerk auth routes so non-Bridge routes
 *    cannot touch inherited production environment variables.
 *
 * Zero secret values are ever logged or returned in diagnostics (environment variable NAMES ONLY).
 */

export interface BridgeStagingSafetyAudit {
  isStagingDeployment: boolean;
  isStagingRuntimeFlagSet: boolean;
  safeToServeStaging: boolean;
  blockingIssues: string[];
  warnings: string[];
}

export const FORBIDDEN_NON_BRIDGE_PRODUCTION_TABLES = [
  'reality_checks',
  'customer_inquiries',
  'leads',
  'stripe_events',
  'acquisition_prospects',
] as const;

const ALLOWED_STAGING_ROUTE_PREFIXES = [
  '/play',
  '/api/bridge/play',
  '/api/bridge/health',
  '/merchant',
  '/api/bridge/merchant',
  '/internal/bridge',
  '/api/bridge/operator',
  '/api/bridge/reports',
  '/bridge',
  '/sign-in',
  '/sign-up',
] as const;

export function isDedicatedStagingBranch(
  env: Record<string, string | undefined> = process.env
): boolean {
  const ref = (env.VERCEL_GIT_COMMIT_REF ?? '').trim().toLowerCase();
  return ref.startsWith('staging/') || ref === 'staging' || ref.includes('bridge-staging');
}

/**
 * Returns true whenever this runtime is EITHER explicitly configured as staging OR
 * running on a dedicated staging Git branch OR running as a Vercel Preview deployment.
 * Prevents silent fallback to production resources even if BRIDGE_RUNTIME_ENV is omitted!
 */
export function isBridgeStagingOrPreviewDeployment(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (env.VERCEL_ENV === 'production') {
    return false;
  }
  return (
    env.BRIDGE_RUNTIME_ENV === 'staging' ||
    isDedicatedStagingBranch(env) ||
    env.VERCEL_ENV === 'preview'
  );
}

/** Backwards-compatible alias kept for callers checking staging mode. */
export function isBridgeStagingRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  return isBridgeStagingOrPreviewDeployment(env);
}

/**
 * Determines whether a request pathname is allowed on an isolated Bridge staging deployment.
 * All non-Bridge pages, APIs, Hunter/Nightwatch routes, Stripe checkouts, and Reality Check
 * endpoints are blocked on staging so they can never touch inherited production credentials.
 */
export function isAllowedBridgeStagingRoute(pathname: string): boolean {
  if (!pathname) return false;
  for (const prefix of ALLOWED_STAGING_ROUTE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function normalizeDbUrlForComparison(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

interface ParsedPgTarget {
  hostname: string;
  port: string;
  database: string;
}

function parsePgTarget(raw: string): ParsedPgTarget | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return null;
    }
    const dbName = parsed.pathname.replace(/^\/+/, '').trim().toLowerCase();
    return {
      hostname: parsed.hostname.toLowerCase().replace(/-pooler\./, '.'),
      port: parsed.port || '5432',
      database: dbName,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves the staging database URL strictly from `BRIDGE_STAGING_DATABASE_URL`,
 * refusing any fallback to production variables and blocking both exact URL matches
 * AND same-host/same-database matches (including Neon pooled vs unpooled hostnames).
 */
export function resolveBridgeStagingDatabaseUrl(
  env: Record<string, string | undefined> = process.env
): { ok: true; url: string; parsed: ParsedPgTarget } | { ok: false; reason: string } {
  const stagingUrl = normalizeDbUrlForComparison(env.BRIDGE_STAGING_DATABASE_URL);
  if (!stagingUrl) {
    return {
      ok: false,
      reason:
        'BRIDGE_STAGING_DATABASE_URL is required in staging mode (fallback to DATABASE_URL / POSTGRES_URL is strictly blocked).',
    };
  }

  const parsedStaging = parsePgTarget(stagingUrl);
  if (!parsedStaging || !parsedStaging.database) {
    return {
      ok: false,
      reason:
        'BRIDGE_STAGING_DATABASE_URL must be a valid postgres:// or postgresql:// connection string including a database name.',
    };
  }

  const prodCandidateNames = [
    'DATABASE_URL',
    'POSTGRES_URL',
    'POSTGRES_DATABASE_URL',
    'POSTGRES_DATABASE_URL_UNPOOLED',
    'POSTGRES_PRISMA_URL',
    'BRIDGE_DATABASE_URL',
  ] as const;

  for (const varName of prodCandidateNames) {
    const raw = normalizeDbUrlForComparison(env[varName]);
    if (!raw) continue;
    if (raw === stagingUrl) {
      return {
        ok: false,
        reason: `BRIDGE_STAGING_DATABASE_URL matches inherited ${varName}; staging must target an isolated synthetic database branch.`,
      };
    }
    const parsedProd = parsePgTarget(raw);
    if (
      parsedProd &&
      parsedProd.hostname === parsedStaging.hostname &&
      parsedProd.database === parsedStaging.database
    ) {
      return {
        ok: false,
        reason: `BRIDGE_STAGING_DATABASE_URL resolves to the same PostgreSQL host and database as ${varName} (including pooled/unpooled variants).`,
      };
    }
  }

  return { ok: true, url: stagingUrl, parsed: parsedStaging };
}

/**
 * Evaluates all 10 staging safety invariants using env var NAMES ONLY (zero secrets logged).
 * Fails CLOSED whenever any required staging invariant is missing, empty, or misconfigured.
 */
export function evaluateBridgeStagingSafety(
  env: Record<string, string | undefined> = process.env
): BridgeStagingSafetyAudit {
  const isStagingDeployment = isBridgeStagingOrPreviewDeployment(env);
  const isStagingRuntimeFlagSet = env.BRIDGE_RUNTIME_ENV === 'staging';
  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  if (env.VERCEL_ENV === 'production' && isStagingRuntimeFlagSet) {
    return {
      isStagingDeployment: true,
      isStagingRuntimeFlagSet: true,
      safeToServeStaging: false,
      blockingIssues: ['BRIDGE_RUNTIME_ENV="staging" cannot run under VERCEL_ENV=production.'],
      warnings,
    };
  }

  if (!isStagingDeployment) {
    return {
      isStagingDeployment: false,
      isStagingRuntimeFlagSet: false,
      safeToServeStaging: false,
      blockingIssues: ['Not a staging/preview deployment (BRIDGE_RUNTIME_ENV is not "staging").'],
      warnings,
    };
  }

  // 1 & 2. Explicit valid BRIDGE_RUNTIME_ENV === 'staging' required (missing, empty, or wrong fails closed!)
  if (!isStagingRuntimeFlagSet) {
    const actualState = env.BRIDGE_RUNTIME_ENV ? `invalid value` : 'missing/empty';
    blockingIssues.push(
      `BRIDGE_RUNTIME_ENV is ${actualState} on a staging/preview deployment; must be explicitly set to "staging".`
    );
  }

  // 3 & 4. Dedicated isolated staging DB URL (no fallback, no same-host/db match with inherited prod vars)
  const dbCheck = resolveBridgeStagingDatabaseUrl(env);
  if (!dbCheck.ok) {
    blockingIssues.push(dbCheck.reason);
  }

  // 5. Independent expected database identity required before allowing migrations or runtime writes
  const expectedIdentity = (env.BRIDGE_EXPECTED_STAGING_DB_IDENTITY ?? '').trim();
  if (!expectedIdentity) {
    blockingIssues.push(
      'BRIDGE_EXPECTED_STAGING_DB_IDENTITY is required so the target database identity is independently verified before migrations or writes.'
    );
  } else if (/^prod(uction)?$/i.test(expectedIdentity) || !/^[a-z0-9_-]{6,64}$/i.test(expectedIdentity)) {
    blockingIssues.push(
      'BRIDGE_EXPECTED_STAGING_DB_IDENTITY must be a non-production alphanumeric/underscore/hyphen staging identifier (6–64 chars).'
    );
  }

  // 6. Clerk Development instance keys strictly required (pk_test_* and sk_test_* only; pk_live_*/sk_live_* blocked)
  const clerkPk = (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? '').trim();
  const clerkSk = (env.CLERK_SECRET_KEY ?? '').trim();
  if (!clerkPk || !clerkSk) {
    blockingIssues.push(
      'Staging requires Clerk Development keys (NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY).'
    );
  } else {
    if (clerkPk.startsWith('pk_live_') || !clerkPk.startsWith('pk_test_')) {
      blockingIssues.push(
        'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY must be a Clerk Development test key (pk_test_*); production keys (pk_live_*) are blocked in staging.'
      );
    }
    if (clerkSk.startsWith('sk_live_') || !clerkSk.startsWith('sk_test_')) {
      blockingIssues.push(
        'CLERK_SECRET_KEY must be a Clerk Development test key (sk_test_*); production keys (sk_live_*) are blocked in staging.'
      );
    }
  }

  // 7. Dedicated staging session secret >= 32 chars
  const sessionSecret = (env.BRIDGE_SESSION_SECRET ?? '').trim();
  if (sessionSecret.length < 32) {
    blockingIssues.push('BRIDGE_SESSION_SECRET (minimum 32 characters) is required in staging.');
  }

  // 8. Outbound email MUST be explicitly disabled
  if (env.CUSTOMER_AUTO_ACK_ENABLED !== 'false') {
    blockingIssues.push(
      'CUSTOMER_AUTO_ACK_ENABLED must be explicitly set to "false" in staging to prevent external customer emails.'
    );
  }

  // 9. Production analytics MUST NOT be configured in staging
  if (env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim()) {
    blockingIssues.push(
      'NEXT_PUBLIC_GA_MEASUREMENT_ID must be unset/empty in staging to prevent production Google Analytics contamination.'
    );
  }

  // 10. Synthetic local auth shortcuts MUST be disabled in staging
  if (env.BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true') {
    blockingIssues.push(
      'BRIDGE_LOCAL_TEST_AUTH_ENABLED must be false in staging; synthetic auth shortcuts are prohibited on protected staging.'
    );
  }

  return {
    isStagingDeployment: true,
    isStagingRuntimeFlagSet,
    safeToServeStaging: blockingIssues.length === 0,
    blockingIssues,
    warnings,
  };
}

export interface StagingDbIdentityVerificationResult {
  ok: boolean;
  databaseName: string | null;
  verifiedIdentityKey: string | null;
  reason: string | null;
}

/**
 * Independently verifies the connected PostgreSQL database before permitting staging
 * migrations or runtime writes:
 * 1. Refuses if any known non-Bridge production table (`reality_checks`, `customer_inquiries`,
 *    `leads`, `stripe_events`, `acquisition_prospects`) exists AND contains rows.
 * 2. Checks `bridge_staging_identity` (if present): refuses if `environment_tag !== 'staging_synthetic'`
 *    or if `identity_key !== expectedIdentity`.
 * 3. In `'runtime'` mode, REQUIRES `bridge_staging_identity` to already exist and match `expectedIdentity`
 *    (so an uninitialized or wrong database fails closed immediately!).
 */
export async function verifyStagingDatabaseIdentity(
  query: <T extends Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ) => Promise<{ rows: T[] }>,
  expectedIdentity: string,
  mode: 'init' | 'runtime'
): Promise<StagingDbIdentityVerificationResult> {
  const cleanExpected = expectedIdentity.trim();
  if (!cleanExpected || /^prod(uction)?$/i.test(cleanExpected)) {
    return {
      ok: false,
      databaseName: null,
      verifiedIdentityKey: null,
      reason: 'Expected staging DB identity is missing or unsafe.',
    };
  }

  const dbRes = await query<{ db_name: string }>('SELECT current_database() AS db_name');
  const dbName = dbRes.rows[0]?.db_name ?? null;

  // 1. Refuse if any forbidden non-Bridge production table exists with live rows
  for (const tbl of FORBIDDEN_NON_BRIDGE_PRODUCTION_TABLES) {
    const existsRes = await query<{ reg: string | null }>('SELECT to_regclass($1) AS reg', [
      `public.${tbl}`,
    ]);
    if (existsRes.rows[0]?.reg) {
      const cntRes = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM "${tbl}"`);
      if (Number(cntRes.rows[0]?.cnt ?? 0) > 0) {
        return {
          ok: false,
          databaseName: dbName,
          verifiedIdentityKey: null,
          reason: `Target database contains live non-Bridge production rows in table "${tbl}"; refusing staging operation.`,
        };
      }
    }
  }

  // 2. Check `bridge_staging_identity` marker table
  const idTableRes = await query<{ reg: string | null }>(
    `SELECT to_regclass('public.bridge_staging_identity') AS reg`
  );
  if (!idTableRes.rows[0]?.reg) {
    if (mode === 'runtime') {
      return {
        ok: false,
        databaseName: dbName,
        verifiedIdentityKey: null,
        reason:
          'Target database lacks verified bridge_staging_identity marker; run init-staging-db.mjs on an isolated staging DB first.',
      };
    }
    return {
      ok: true,
      databaseName: dbName,
      verifiedIdentityKey: null,
      reason: null,
    };
  }

  const markerRes = await query<{ environment_tag: string; identity_key: string }>(
    `SELECT environment_tag, identity_key FROM bridge_staging_identity WHERE id = 1`
  );
  const marker = markerRes.rows[0];
  if (!marker) {
    if (mode === 'runtime') {
      return {
        ok: false,
        databaseName: dbName,
        verifiedIdentityKey: null,
        reason: 'bridge_staging_identity table is empty; refusing staging runtime access.',
      };
    }
    return { ok: true, databaseName: dbName, verifiedIdentityKey: null, reason: null };
  }

  if (marker.environment_tag !== 'staging_synthetic') {
    return {
      ok: false,
      databaseName: dbName,
      verifiedIdentityKey: marker.identity_key,
      reason: `Database environment_tag is "${marker.environment_tag}", not "staging_synthetic".`,
    };
  }

  if (marker.identity_key !== cleanExpected) {
    return {
      ok: false,
      databaseName: dbName,
      verifiedIdentityKey: marker.identity_key,
      reason: `Database identity_key ("${marker.identity_key}") does not match BRIDGE_EXPECTED_STAGING_DB_IDENTITY ("${cleanExpected}").`,
    };
  }

  return {
    ok: true,
    databaseName: dbName,
    verifiedIdentityKey: marker.identity_key,
    reason: null,
  };
}
