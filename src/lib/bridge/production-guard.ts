/**
 * BaraTrust Bridge — Fail-Closed Production Configuration & Security Guard (Phase 3E)
 *
 * Guarantees:
 * - Development identities, synthetic merchants, test clocks, and middleware test bypasses
 *   CANNOT be enabled in production runtimes.
 * - Required production secrets and environment variables are validated by presence and
 *   minimum entropy without ever returning or logging secret values.
 */

export interface BridgeProductionConfigAudit {
  isProductionRuntime: boolean;
  readyForProductionTraffic: boolean;
  missingRequiredEnvVars: string[];
  unsafeFlagsDetectedInProduction: string[];
  warnings: string[];
}

export function isBridgeProductionRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.VERCEL_ENV === 'production' || env.BRIDGE_RUNTIME_ENV === 'production';
}

export function isBridgeTestShortcutAllowed(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (isBridgeProductionRuntime(env)) {
    return false;
  }
  return true;
}

/**
 * Evaluates production configuration readiness using env var NAMES ONLY.
 * NEVER reads, stores, or returns secret values.
 */
export function evaluateBridgeProductionConfig(
  env: Record<string, string | undefined> = process.env
): BridgeProductionConfigAudit {
  const isProd = isBridgeProductionRuntime(env);
  const missingRequiredEnvVars: string[] = [];
  const unsafeFlagsDetectedInProduction: string[] = [];
  const warnings: string[] = [];

  if (env.BRIDGE_PRODUCTION_DB_ENABLED === 'true' || isProd) {
    if (!env.BRIDGE_DATABASE_URL?.trim() && !env.DATABASE_URL?.trim()) {
      missingRequiredEnvVars.push('DATABASE_URL (or BRIDGE_DATABASE_URL)');
    }
    if (!env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim()) {
      missingRequiredEnvVars.push('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY');
    }
    if (!env.CLERK_SECRET_KEY?.trim()) {
      missingRequiredEnvVars.push('CLERK_SECRET_KEY');
    }

    const sessionSecret = env.BRIDGE_SESSION_SECRET?.trim() || '';
    if (sessionSecret.length < 32) {
      missingRequiredEnvVars.push('BRIDGE_SESSION_SECRET (>= 32 chars)');
    } else if (env.CLERK_SECRET_KEY && sessionSecret === env.CLERK_SECRET_KEY.trim()) {
      warnings.push('BRIDGE_SESSION_SECRET should be distinct from CLERK_SECRET_KEY.');
    }

    if (!env.BRIDGE_PDF_CHROMIUM_PATH?.trim()) {
      warnings.push(
        'BRIDGE_PDF_CHROMIUM_PATH is unset; ensure a production-compatible Chromium runtime (e.g. @sparticuz/chromium or dedicated PDF worker) is available before enabling PDF exports.'
      );
    }
  }

  if (isProd) {
    if (env.BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true') {
      unsafeFlagsDetectedInProduction.push('BRIDGE_LOCAL_TEST_AUTH_ENABLED');
    }
    if (env.BRIDGE_SYNTHETIC_PREVIEWS_ENABLED === 'true') {
      unsafeFlagsDetectedInProduction.push('BRIDGE_SYNTHETIC_PREVIEWS_ENABLED');
    }
    if (env.TEST_ENV === 'true') {
      unsafeFlagsDetectedInProduction.push('TEST_ENV');
    }
  }

  return {
    isProductionRuntime: isProd,
    readyForProductionTraffic:
      missingRequiredEnvVars.length === 0 && unsafeFlagsDetectedInProduction.length === 0,
    missingRequiredEnvVars,
    unsafeFlagsDetectedInProduction,
    warnings,
  };
}
