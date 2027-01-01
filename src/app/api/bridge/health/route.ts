import { NextResponse } from 'next/server';
import { withBridgeTransaction } from '@/db/bridge-pool';
import { loadGlobalBridgeEmergencyStateTx } from '@/lib/bridge/emergency-shutdown';
import { resolveBridgeProductionAccessConfig } from '@/lib/bridge/production-access';
import { evaluateBridgeProductionConfig } from '@/lib/bridge/production-guard';
import { resolveBridgeRuntimeEnvironmentMode } from '@/lib/bridge/runtime-environment';
import { getBridgeActiveDbAdapter } from '@/lib/bridge/server-auth';
import {
  evaluateBridgeStagingSafety,
  isBridgeStagingOrPreviewDeployment,
} from '@/lib/bridge/staging-guard';

export const dynamic = 'force-dynamic';

/**
 * Minimal, non-leaking Bridge operational health endpoint (`GET /api/bridge/health`).
 *
 * Strictly prevents exposure of:
 * - Credentials, environment variable values, or connection strings
 * - Infrastructure hostnames (Neon, Clerk, Vercel internal hosts)
 * - Stack traces, raw PostgreSQL error details, or customer/merchant counts
 */
export async function GET() {
  const mode = resolveBridgeRuntimeEnvironmentMode(process.env);
  const accessCfg = resolveBridgeProductionAccessConfig(process.env);

  let runtimeGuard: 'pass' | 'fail' = 'pass';
  if (mode === 'staging' || isBridgeStagingOrPreviewDeployment(process.env)) {
    runtimeGuard = evaluateBridgeStagingSafety(process.env).safeToServeStaging ? 'pass' : 'fail';
  } else if (mode === 'production') {
    // In production, if commercial DB is enabled, production config invariants must pass
    if (process.env.BRIDGE_PRODUCTION_DB_ENABLED === 'true') {
      runtimeGuard = evaluateBridgeProductionConfig(process.env).readyForProductionTraffic
        ? 'pass'
        : 'fail';
    }
  }

  let database: 'pass' | 'unconfigured' | 'fail' = 'unconfigured';
  let emergencyShutdown:
    | 'inactive'
    | 'active_honor_issued'
    | 'active_suspend_all'
    | 'unavailable' = 'unavailable';

  const adapter = getBridgeActiveDbAdapter();
  if (adapter) {
    try {
      const state = await withBridgeTransaction(adapter, async (tx) => {
        await tx.query('SELECT 1 AS ok');
        return loadGlobalBridgeEmergencyStateTx(tx);
      });
      database = 'pass';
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

  const dbRequiredAndFailed =
    (mode === 'staging' && database !== 'pass') ||
    (mode === 'production' &&
      process.env.BRIDGE_PRODUCTION_DB_ENABLED === 'true' &&
      database !== 'pass') ||
    database === 'fail';

  const healthy = runtimeGuard === 'pass' && !dbRequiredAndFailed;
  const status = !healthy
    ? 'degraded'
    : emergencyShutdown.startsWith('active_')
      ? 'suspended'
      : 'healthy';

  return NextResponse.json(
    {
      ok: healthy,
      status,
      service: 'baratrust-bridge',
      mode,
      accessMode: accessCfg.effectiveMode,
      timestampIso: new Date().toISOString(),
      checks: {
        runtimeGuard,
        database,
        emergencyShutdown,
      },
    },
    {
      status: healthy ? 200 : 503,
      headers: {
        'Cache-Control': 'no-store, max-age=0',
      },
    }
  );
}
