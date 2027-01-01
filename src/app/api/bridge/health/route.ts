import { NextResponse } from 'next/server';
import { evaluateBridgeLiveness } from '@/lib/bridge/health-probes';

export const dynamic = 'force-dynamic';

/**
 * Lightweight Bridge Application Liveness Endpoint (`GET /api/bridge/health`).
 *
 * Strictly executes ZERO PostgreSQL queries so routine 5-minute external HTTP uptime
 * checks NEVER wake Neon Serverless compute or defeat Neon auto-suspend.
 *
 * For restricted database & operational-suspension readiness verification, use
 * `GET /api/bridge/health/ready` (requires Operator auth or `x-bridge-readiness-token`).
 */
export async function GET() {
  const { httpStatus, payload } = evaluateBridgeLiveness(process.env);
  return NextResponse.json(payload, {
    status: httpStatus,
    headers: {
      'Cache-Control': 'no-store, max-age=0',
    },
  });
}
