import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  evaluateBridgeReadiness,
  isReadinessProbeTokenAuthorized,
} from '@/lib/bridge/health-probes';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';

export const dynamic = 'force-dynamic';

/**
 * Restricted Bridge Deep Readiness & Operational Suspension Probe (`GET /api/bridge/health/ready`).
 *
 * Prevents unauthenticated internet callers from waking Neon Serverless compute or probing
 * database connectivity. Authorization requires EITHER:
 * 1. A valid timing-safe `x-bridge-readiness-token` header matching `BRIDGE_READINESS_PROBE_TOKEN`, OR
 * 2. An authenticated BaraTrust Operator (`merchant:manage_all`).
 *
 * Never accepts probe tokens in URL query parameters.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  if (url.searchParams.has('token') || url.searchParams.has('key')) {
    return NextResponse.json(
      { error: 'Readiness probe tokens must be supplied via request header, never URL query parameters.' },
      { status: 400, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  }

  let adapter = null;
  try {
    adapter = getBridgeActiveDbAdapter();
  } catch {
    // Missing or invalid DB configuration must yield a structured 503 degraded readiness JSON,
    // never an uncaught HTTP 500 error.
    adapter = null;
  }

  let authorized = isReadinessProbeTokenAuthorized(req, process.env);

  if (!authorized && adapter) {
    try {
      const session = await resolveServerBridgeStaffSession(adapter, req);
      const authz = authorizeBridgeOperation({
        principal: session?.principal,
        permission: 'merchant:manage_all',
      });
      authorized = Boolean(authz.allowed && session);
    } catch {
      // Do not crash with HTTP 500 if PostgreSQL is unreachable during operator session lookup
      authorized = false;
    }
  }

  if (!authorized) {
    return NextResponse.json(
      { error: 'Readiness probe authorization required.' },
      { status: 401, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  }

  const failOnSuspended = url.searchParams.get('failOnSuspended') === '1';
  const { httpStatus, payload } = await evaluateBridgeReadiness({
    adapter,
    env: process.env,
    failOnSuspended,
  });

  return NextResponse.json(payload, {
    status: httpStatus,
    headers: {
      'Cache-Control': 'no-store, max-age=0',
    },
  });
}
