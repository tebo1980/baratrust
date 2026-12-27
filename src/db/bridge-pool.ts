import { Pool as NeonPool, type PoolClient as NeonPoolClient } from '@neondatabase/serverless';
import { Pool as PgPool, type PoolClient as PgPoolClient } from 'pg';
import {
  evaluateBridgeStagingSafety,
  isBridgeStagingOrPreviewDeployment,
  resolveBridgeStagingDatabaseUrl,
  verifyStagingDatabaseIdentity,
} from '@/lib/bridge/staging-guard';

/**
 * Minimal SQL query runner contract shared across:
 * - Production Neon pooled WebSocket connections (`@neondatabase/serverless` `Pool`)
 * - Local disposable multi-connection TCP PostgreSQL (`pg.Pool`)
 * - Local in-process PostgreSQL (`@electric-sql/pglite`)
 *
 * Existing `src/db/index.ts` (`drizzle-orm/neon-http`) remains 100% untouched.
 */
export interface BridgeSqlRunner {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
}

export interface BridgeTransactionAdapter {
  executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T>;
}

const RETRYABLE_PG_CODES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
]);

function extractPgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = (error as { code?: unknown }).code;
  return typeof candidate === 'string' ? candidate : null;
}

/**
 * Executes an atomic Bridge database transaction with bounded retry on
 * PostgreSQL serialization failures (40001) or deadlocks (40P01).
 *
 * Never retries application-level constraint violations (23505 unique,
 * 23503 foreign key, 23514 check constraint) — those fail deterministically.
 */
export async function withBridgeTransaction<T>(
  adapter: BridgeTransactionAdapter,
  fn: (tx: BridgeSqlRunner) => Promise<T>,
  options?: { maxAttempts?: number; retryDelayMs?: number }
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(options?.maxAttempts ?? 3, 5));
  const retryDelayMs = options?.retryDelayMs ?? 15;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await adapter.executeInTransaction(fn);
    } catch (error) {
      lastError = error;
      const pgCode = extractPgErrorCode(error);
      if (pgCode && RETRYABLE_PG_CODES.has(pgCode) && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        continue;
      }
      throw error;
    }
  }

  throw lastError;
}

const cachedNeonPools = new Map<string, NeonPool>();
const cachedLocalPgPools = new Map<string, PgPool>();

const CONNECTION_FATAL_PG_CODES = new Set([
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

function isConnectionFatalError(error: unknown): boolean {
  const code = extractPgErrorCode(error);
  if (code && CONNECTION_FATAL_PG_CODES.has(code)) return true;
  if (error instanceof Error) {
    return /terminat|connection closed|socket|ECONNRESET|EPIPE|ETIMEDOUT|Connection terminated/i.test(
      error.message
    );
  }
  return false;
}

/**
 * Redacts connection strings, credentials, hostnames, and query parameters from
 * pool error messages before emitting server-side diagnostic logs.
 */
export function sanitizePoolErrorForLog(error: unknown): {
  code: string | null;
  summary: string;
} {
  const code = extractPgErrorCode(error);
  const raw = error instanceof Error ? error.message : String(error ?? 'Unknown pool error');
  const redacted = raw
    .replace(/\b(?:postgres(?:ql)?|wss?|https?):\/\/[^\s"'`]+/gi, '[REDACTED_URL]')
    .replace(/\b(?:password|passwd|pwd|secret|token|apikey)=[^\s&;"']+/gi, '[REDACTED_PARAM]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[REDACTED_HOST]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

  return {
    code,
    summary: redacted || 'Pool connection error',
  };
}

/**
 * Attaches a non-fatal `'error'` listener to a PostgreSQL/Neon pool so idle backend
 * disconnects (e.g. Neon Serverless auto-suspend) never crash the Node process with
 * an unhandled EventEmitter error, while keeping logs free of credentials or URLs.
 */
export function attachSafePoolErrorHandler(
  pool: { on: (event: 'error', listener: (err: unknown) => void) => unknown },
  poolLabel: 'local_pg' | 'neon',
  logger: (line: string) => void = (line) => console.error(line)
): void {
  pool.on('error', (err: unknown) => {
    const safe = sanitizePoolErrorForLog(err);
    logger(
      `[BridgePool:${poolLabel}] Idle connection error (code=${safe.code ?? 'none'}): ${safe.summary}`
    );
  });
}

export function getCachedBridgePoolCounts(): { localPg: number; neon: number } {
  return {
    localPg: cachedLocalPgPools.size,
    neon: cachedNeonPools.size,
  };
}

export function isLocalPostgresUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

/**
 * Creates a real multi-connection TCP PostgreSQL transaction adapter using `pg.Pool`.
 * Used for local disposable PostgreSQL development & concurrency verification.
 */
export function createPgBridgeTransactionAdapter(
  connectionString: string,
  options?: { max?: number; isolationLevel?: 'READ COMMITTED' | 'SERIALIZABLE' }
): BridgeTransactionAdapter {
  let pool = cachedLocalPgPools.get(connectionString);
  if (!pool) {
    pool = new PgPool({
      connectionString,
      max: options?.max ?? 20,
      idleTimeoutMillis: 15_000,
    });
    attachSafePoolErrorHandler(pool, 'local_pg');
    cachedLocalPgPools.set(connectionString, pool);
  }

  const activePool = pool;
  const beginSql =
    options?.isolationLevel === 'SERIALIZABLE'
      ? 'BEGIN ISOLATION LEVEL SERIALIZABLE'
      : 'BEGIN';

  return {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      const client: PgPoolClient = await activePool.connect();
      let destroyClient = false;
      const onClientError = (err: unknown) => {
        destroyClient = true;
        const safe = sanitizePoolErrorForLog(err);
        console.error(
          `[BridgePool:local_pg] Active connection interrupted (code=${safe.code ?? 'none'}): ${safe.summary}`
        );
      };
      client.on('error', onClientError);
      try {
        await client.query(beginSql);
        const result = await fn({
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await client.query(sql, params);
            return { rows: res.rows as R[], rowCount: res.rowCount };
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        if (isConnectionFatalError(error)) {
          destroyClient = true;
        }
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
        throw error;
      } finally {
        client.removeListener('error', onClientError);
        client.release(destroyClient);
      }
    },
  };
}

export async function closeAllLocalBridgePgPools(): Promise<void> {
  const pools = Array.from(cachedLocalPgPools.values());
  cachedLocalPgPools.clear();
  await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
}

export async function closeAllBridgeNeonPools(): Promise<void> {
  const pools = Array.from(cachedNeonPools.values());
  cachedNeonPools.clear();
  await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
}

export async function closeAllBridgePools(): Promise<void> {
  await Promise.all([closeAllLocalBridgePgPools(), closeAllBridgeNeonPools()]);
}

/**
 * Lazily creates a pooled `@neondatabase/serverless` adapter for interactive
 * PostgreSQL transactions (`BEGIN` / `COMMIT` / `ROLLBACK`).
 */
export function createNeonBridgeTransactionAdapter(
  connectionString?: string
): BridgeTransactionAdapter {
  return {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      const url =
        connectionString ||
        process.env.DATABASE_URL ||
        process.env.POSTGRES_DATABASE_URL_UNPOOLED ||
        process.env.POSTGRES_DATABASE_URL;

      if (!url) {
        throw new Error('Bridge transaction pool requires DATABASE_URL or POSTGRES_DATABASE_URL.');
      }

      let pool = cachedNeonPools.get(url);
      if (!pool) {
        pool = new NeonPool({
          connectionString: url,
          max: 5,
          idleTimeoutMillis: 15_000,
        });
        attachSafePoolErrorHandler(pool, 'neon');
        cachedNeonPools.set(url, pool);
      }

      return runOnNeonPoolClient(pool, fn);
    },
  };
}

/**
 * Resolves the appropriate Bridge transaction adapter strictly from `BRIDGE_LOCAL_DATABASE_URL`
 * (for isolated local disposable Postgres) or `DATABASE_URL` (auto-selecting `pg.Pool` for
 * localhost URLs and Neon Pool otherwise).
 *
 * Safety guard: In non-production local Bridge API runs, `BRIDGE_LOCAL_DATABASE_URL`
 * takes priority so accidental fallback to a production Neon URL never occurs.
 */
const verifiedStagingDbTargets = new Set<string>();

function wrapStagingIdentityGuardedAdapter(
  inner: BridgeTransactionAdapter,
  targetUrl: string,
  expectedIdentity: string
): BridgeTransactionAdapter {
  const cacheKey = `${targetUrl}::${expectedIdentity}`;
  return {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      return inner.executeInTransaction(async (tx) => {
        if (!verifiedStagingDbTargets.has(cacheKey)) {
          const check = await verifyStagingDatabaseIdentity(tx.query, expectedIdentity, 'runtime');
          if (!check.ok) {
            throw new Error(
              `Bridge staging database identity verification failed: ${check.reason ?? 'unverified target database'}`
            );
          }
          verifiedStagingDbTargets.add(cacheKey);
        }
        return fn(tx);
      });
    },
  };
}

export function clearVerifiedStagingDbIdentityCache(): void {
  verifiedStagingDbTargets.clear();
}

export function resolveBridgeTransactionAdapter(): BridgeTransactionAdapter {
  // Staging / Preview mode: strictly isolated — fails CLOSED even if BRIDGE_RUNTIME_ENV is missing/wrong,
  // NEVER falls back to production DATABASE_URL or POSTGRES_*, and independently verifies DB identity!
  if (isBridgeStagingOrPreviewDeployment()) {
    const audit = evaluateBridgeStagingSafety();
    if (!audit.safeToServeStaging) {
      throw new Error(
        `Bridge staging safety guard blocked database access: ${audit.blockingIssues.join(' | ')}`
      );
    }
    const stagingDb = resolveBridgeStagingDatabaseUrl();
    if (!stagingDb.ok) {
      throw new Error(stagingDb.reason);
    }
    const expectedIdentity = (process.env.BRIDGE_EXPECTED_STAGING_DB_IDENTITY ?? '').trim();
    const baseAdapter = isLocalPostgresUrl(stagingDb.url)
      ? createPgBridgeTransactionAdapter(stagingDb.url)
      : createNeonBridgeTransactionAdapter(stagingDb.url);
    return wrapStagingIdentityGuardedAdapter(baseAdapter, stagingDb.url, expectedIdentity);
  }

  const localUrl = process.env.BRIDGE_LOCAL_DATABASE_URL?.trim();
  if (localUrl) {
    if (!isLocalPostgresUrl(localUrl)) {
      throw new Error('BRIDGE_LOCAL_DATABASE_URL must strictly point to localhost / 127.0.0.1.');
    }
    return createPgBridgeTransactionAdapter(localUrl);
  }

  const dbUrl =
    process.env.BRIDGE_DATABASE_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_DATABASE_URL_UNPOOLED ||
    process.env.POSTGRES_DATABASE_URL;

  if (!dbUrl) {
    throw new Error('No Bridge database URL configured.');
  }

  if (isLocalPostgresUrl(dbUrl)) {
    return createPgBridgeTransactionAdapter(dbUrl);
  }

  return createNeonBridgeTransactionAdapter(dbUrl);
}

async function runOnNeonPoolClient<T>(
  pool: NeonPool,
  fn: (tx: BridgeSqlRunner) => Promise<T>
): Promise<T> {
  const client: NeonPoolClient = await pool.connect();
  let destroyClient = false;
  const onClientError = (err: unknown) => {
    destroyClient = true;
    const safe = sanitizePoolErrorForLog(err);
    console.error(
      `[BridgePool:neon] Active connection interrupted (code=${safe.code ?? 'none'}): ${safe.summary}`
    );
  };
  client.on('error', onClientError);
  try {
    await client.query('BEGIN');
    const result = await fn({
      query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const res = await client.query(sql, params);
        return { rows: res.rows as R[], rowCount: res.rowCount };
      },
    });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (isConnectionFatalError(error)) {
      destroyClient = true;
    }
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
    }
    throw error;
  } finally {
    client.removeListener('error', onClientError);
    client.release(destroyClient);
  }
}
