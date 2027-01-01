import crypto from 'node:crypto';
import { withBridgeTransaction, type BridgeTransactionAdapter } from '@/db/bridge-pool';
import {
  loadGlobalBridgeEmergencyStateTx,
  type BridgeEmergencyExistingRewardPolicy,
} from '@/lib/bridge/emergency-shutdown';
import {
  resolveBridgeProductionAccessConfig,
  type BridgeProductionAccessMode,
} from '@/lib/bridge/production-access';
import { evaluateBridgeProductionConfig } from '@/lib/bridge/production-guard';
import {
  resolveBridgeRuntimeEnvironmentMode,
  type BridgeRuntimeEnvironmentMode,
} from '@/lib/bridge/runtime-environment';
import {
  evaluateBridgeStagingSafety,
  isBridgeStagingOrPreviewDeployment,
} from '@/lib/bridge/staging-guard';

/**
 * BaraTrust Bridge — Separated Liveness, Readiness & Operational Suspension Probes (Phase 4B.1.1)
 *
 * Architectural Separation:
 * 1. Liveness (`GET /api/bridge/health`):
 *    - Lightweight application + fail-closed config check ONLY.
 *    - Executes ZERO PostgreSQL queries so routine 5-minute HTTP uptime checks NEVER wake
 *      Neon Serverless compute or defeat Neon's 5-minute auto-suspend.
 *    - Explicitly sets `databaseChecked: false` and `commercialAvailabilityVerified: false`
 *      so no HTTP-only uptime monitor can mistake liveness for commercial reward availability.
 * 2. Readiness & Operational Suspension (`GET /api/bridge/health/ready`):
 *    - Restricted to authorized BaraTrust Operators OR timing-safe `x-bridge-readiness-token`
 *      header (never query parameters, never open to unauthenticated internet crawlers).
 *    - Verifies PostgreSQL connectivity (`SELECT 1`) AND reads live global emergency shutdown
 *      state (`bridge_audit_events`), reporting commercial issuance & redemption availability
 *      separately from database liveness.
 * 3. Zero Leakage:
 *    - Never returns credentials, DB URLs, hostnames, stack traces, SQL error messages,
 *      merchant/customer counts, or internal diagnostics.
 */

export interface BridgeLivenessPayload {
  ok: boolean;
  probe: 'liveness';
  status: 'alive' | 'misconfigured';
  service: 'baratrust-bridge';
  mode: BridgeRuntimeEnvironmentMode;
  accessMode: BridgeProductionAccessMode | 'non_production';
  databaseChecked: false;
  commercialAvailabilityVerified: false;
  note: string;
  timestampIso: string;
  checks: {
    runtimeGuard: 'pass' | 'fail';
  };
}

export interface BridgeReadinessPayload {
  ok: boolean;
  probe: 'readiness';
  status: 'ready' | 'closed' | 'suspended' | 'degraded';
  service: 'baratrust-bridge';
  mode: BridgeRuntimeEnvironmentMode;
  accessMode: BridgeProductionAccessMode | 'non_production';
  databaseChecked: boolean;
  commercialAvailabilityVerified: boolean;
  commercialIssuanceAvailable: boolean;
  commercialRedemptionAvailable: boolean;
  operationalSuspension: {
    active: boolean;
    policy: BridgeEmergencyExistingRewardPolicy | null;
  };
  timestampIso: string;
  checks: {
    runtimeGuard: 'pass' | 'fail';
    database: 'pass' | 'unconfigured' | 'fail';
    emergencyShutdown:
      | 'inactive'
      | 'active_honor_issued'
      | 'active_suspend_all'
      | 'unavailable';
  };
}

function evaluateRuntimeGuard(
  mode: BridgeRuntimeEnvironmentMode,
  env: Record<string, string | undefined>
): 'pass' | 'fail' {
  if (mode === 'staging' || isBridgeStagingOrPreviewDeployment(env)) {
    return evaluateBridgeStagingSafety(env).safeToServeStaging ? 'pass' : 'fail';
  }
  if (mode === 'production' && env.BRIDGE_PRODUCTION_DB_ENABLED === 'true') {
    return evaluateBridgeProductionConfig(env).readyForProductionTraffic ? 'pass' : 'fail';
  }
  return 'pass';
}

/**
 * Pure zero-database liveness probe. Safe for 5-minute external uptime checks without
 * waking Neon Postgres compute.
 */
export function evaluateBridgeLiveness(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date()
): { httpStatus: 200 | 503; payload: BridgeLivenessPayload } {
  const mode = resolveBridgeRuntimeEnvironmentMode(env);
  const accessCfg = resolveBridgeProductionAccessConfig(env);
  const runtimeGuard = evaluateRuntimeGuard(mode, env);
  const ok = runtimeGuard === 'pass';

  return {
    httpStatus: ok ? 200 : 503,
    payload: {
      ok,
      probe: 'liveness',
      status: ok ? 'alive' : 'misconfigured',
      service: 'baratrust-bridge',
      mode,
      accessMode: accessCfg.effectiveMode,
      databaseChecked: false,
      commercialAvailabilityVerified: false,
      note: 'Application liveness only; does not query PostgreSQL or confirm commercial reward operations.',
      timestampIso: now.toISOString(),
      checks: {
        runtimeGuard,
      },
    },
  };
}

/**
 * Timing-safe verification of the restricted readiness probe header token.
 * Rejects URL query-parameter tokens so probe credentials cannot appear in access logs.
 */
export function isReadinessProbeTokenAuthorized(
  req: Request,
  env: Record<string, string | undefined> = process.env
): boolean {
  const expected = (env.BRIDGE_READINESS_PROBE_TOKEN ?? '').trim();
  if (expected.length < 24) {
    return false;
  }
  const provided = (req.headers.get('x-bridge-readiness-token') ?? '').trim();
  if (!provided) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Restricted deep readiness & operational suspension probe.
 * Executes `SELECT 1` + reads global emergency shutdown state in one short transaction.
 */
export async function evaluateBridgeReadiness(params: {
  adapter: BridgeTransactionAdapter | null;
  env?: Record<string, string | undefined>;
  now?: Date;
  failOnSuspended?: boolean;
}): Promise<{ httpStatus: 200 | 503; payload: BridgeReadinessPayload }> {
  const env = params.env ?? process.env;
  const now = params.now ?? new Date();
  const mode = resolveBridgeRuntimeEnvironmentMode(env);
  const accessCfg = resolveBridgeProductionAccessConfig(env);
  const runtimeGuard = evaluateRuntimeGuard(mode, env);

  let database: 'pass' | 'unconfigured' | 'fail' = 'unconfigured';
  let emergencyShutdown:
    | 'inactive'
    | 'active_honor_issued'
    | 'active_suspend_all'
    | 'unavailable' = 'unavailable';
  let suspended = false;
  let suspensionPolicy: BridgeEmergencyExistingRewardPolicy | null = null;

  if (params.adapter) {
    try {
      const state = await withBridgeTransaction(params.adapter, async (tx) => {
        await tx.query('SELECT 1 AS ok');
        return loadGlobalBridgeEmergencyStateTx(tx);
      });
      database = 'pass';
      suspended = state.suspended;
      suspensionPolicy = state.suspended ? state.existingRewardPolicy : null;
      if (!state.suspended) {
        emergencyShutdown = 'inactive';
      } else {
        emergencyShutdown =
          state.existingRewardPolicy === 'honor_issued_valid'
            ? 'active_honor_issued'
            : 'active_suspend_all';
      }
    } catch {
      database = 'fail';
      emergencyShutdown = 'unavailable';
    }
  }

  const dbRequired =
    mode === 'staging' ||
    (mode === 'production' && env.BRIDGE_PRODUCTION_DB_ENABLED === 'true');
  const healthy =
    runtimeGuard === 'pass' &&
    database !== 'fail' &&
    (!dbRequired || database === 'pass');

  const commercialAccessOpen = accessCfg.effectiveMode !== 'closed';
  const dbReady = healthy && database === 'pass';
  const commercialIssuanceAvailable = dbReady && commercialAccessOpen && !suspended;
  const commercialRedemptionAvailable =
    dbReady &&
    commercialAccessOpen &&
    (!suspended || suspensionPolicy === 'honor_issued_valid');

  const status: 'ready' | 'closed' | 'suspended' | 'degraded' = !healthy
    ? 'degraded'
    : suspended
      ? 'suspended'
      : !commercialAccessOpen
        ? 'closed'
        : 'ready';

  const httpStatus: 200 | 503 =
    !healthy || (suspended && params.failOnSuspended) ? 503 : 200;

  return {
    httpStatus,
    payload: {
      ok: healthy && (!suspended || !params.failOnSuspended),
      probe: 'readiness',
      status,
      service: 'baratrust-bridge',
      mode,
      accessMode: accessCfg.effectiveMode,
      databaseChecked: database !== 'unconfigured',
      commercialAvailabilityVerified: dbReady,
      commercialIssuanceAvailable,
      commercialRedemptionAvailable,
      operationalSuspension: {
        active: suspended,
        policy: suspensionPolicy,
      },
      timestampIso: now.toISOString(),
      checks: {
        runtimeGuard,
        database,
        emergencyShutdown,
      },
    },
  };
}
