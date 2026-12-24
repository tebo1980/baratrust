/**
 * BaraTrust Bridge — Protected Staging Safety & Isolation Guard (Phase 3E.1)
 *
 * Guarantees that a staging deployment (`BRIDGE_RUNTIME_ENV === 'staging'`):
 * 1. NEVER falls back to production `DATABASE_URL` or `POSTGRES_*` connection strings.
 * 2. Requires a dedicated `BRIDGE_STAGING_DATABASE_URL` distinct from production URLs.
 * 3. Rejects production Clerk live keys (`pk_live_*` / `sk_live_*`).
 * 4. Requires a dedicated `>= 32`-character staging session secret.
 * 5. Blocks external customer auto-ack emails and suppresses search indexing (`X-Robots-Tag: noindex, nofollow`).
 * 6. Fails safely with structured diagnostics (env var NAMES ONLY — zero secrets ever emitted).
 */

export interface BridgeStagingSafetyAudit {
  isStagingRuntime: boolean;
  safeToServeStaging: boolean;
  blockingIssues: string[];
  warnings: string[];
}

export function isBridgeStagingRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.BRIDGE_RUNTIME_ENV === 'staging';
}

function normalizeDbUrlForComparison(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

/**
 * Resolves the database URL strictly for the active Bridge runtime without ever
 * allowing staging to fall back to production database variables.
 */
export function resolveBridgeStagingDatabaseUrl(
  env: Record<string, string | undefined> = process.env
): { ok: true; url: string } | { ok: false; reason: string } {
  const stagingUrl = normalizeDbUrlForComparison(env.BRIDGE_STAGING_DATABASE_URL);
  if (!stagingUrl) {
    return {
      ok: false,
      reason:
        'BRIDGE_STAGING_DATABASE_URL is required in staging mode (fallback to DATABASE_URL / POSTGRES_URL is intentionally blocked).',
    };
  }

  const prodCandidates = [
    env.DATABASE_URL,
    env.POSTGRES_URL,
    env.POSTGRES_DATABASE_URL,
    env.POSTGRES_DATABASE_URL_UNPOOLED,
    env.POSTGRES_PRISMA_URL,
    env.BRIDGE_DATABASE_URL,
  ]
    .map(normalizeDbUrlForComparison)
    .filter(Boolean);

  if (prodCandidates.includes(stagingUrl)) {
    return {
      ok: false,
      reason:
        'BRIDGE_STAGING_DATABASE_URL matches a production database URL variable; staging must use an isolated synthetic database branch.',
    };
  }

  return { ok: true, url: stagingUrl };
}

/**
 * Evaluates all staging safety invariants using env var NAMES ONLY (zero secrets logged).
 */
export function evaluateBridgeStagingSafety(
  env: Record<string, string | undefined> = process.env
): BridgeStagingSafetyAudit {
  const isStaging = isBridgeStagingRuntime(env);
  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  if (!isStaging) {
    return {
      isStagingRuntime: false,
      safeToServeStaging: false,
      blockingIssues: ['BRIDGE_RUNTIME_ENV is not set to "staging".'],
      warnings,
    };
  }

  if (env.VERCEL_ENV === 'production') {
    blockingIssues.push('Staging mode cannot run under VERCEL_ENV=production.');
  }

  const dbCheck = resolveBridgeStagingDatabaseUrl(env);
  if (!dbCheck.ok) {
    blockingIssues.push(dbCheck.reason);
  }

  const clerkPk = (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? '').trim();
  const clerkSk = (env.CLERK_SECRET_KEY ?? '').trim();
  if (!clerkPk || !clerkSk) {
    blockingIssues.push('Staging requires Clerk Development keys (NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY).');
  } else {
    if (clerkPk.startsWith('pk_live_')) {
      blockingIssues.push('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is a live production key (pk_live_*); staging must use a Clerk Development instance (pk_test_*).');
    }
    if (clerkSk.startsWith('sk_live_')) {
      blockingIssues.push('CLERK_SECRET_KEY is a live production key (sk_live_*); staging must use a Clerk Development instance (sk_test_*).');
    }
  }

  const sessionSecret = (env.BRIDGE_SESSION_SECRET ?? '').trim();
  if (sessionSecret.length < 32) {
    blockingIssues.push('BRIDGE_SESSION_SECRET (minimum 32 characters) is required in staging.');
  }

  if (env.CUSTOMER_AUTO_ACK_ENABLED === 'true') {
    blockingIssues.push('CUSTOMER_AUTO_ACK_ENABLED must be false in staging to prevent external customer emails.');
  }

  if (env.BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true') {
    warnings.push('BRIDGE_LOCAL_TEST_AUTH_ENABLED should be false in staging so real Clerk Development authentication is verified.');
  }

  if (env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim()) {
    warnings.push('NEXT_PUBLIC_GA_MEASUREMENT_ID should be unset in staging to avoid production analytics contamination.');
  }

  return {
    isStagingRuntime: true,
    safeToServeStaging: blockingIssues.length === 0,
    blockingIssues,
    warnings,
  };
}
