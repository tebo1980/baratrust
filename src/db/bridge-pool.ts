import { Pool, type PoolClient } from '@neondatabase/serverless';

/**
 * Minimal SQL query runner contract shared between:
 * - Production Neon pooled WebSocket connections (`@neondatabase/serverless` `PoolClient`)
 * - Local disposable PostgreSQL test engines (`@electric-sql/pglite` or `pg`)
 *
 * Existing `src/db/index.ts` (`drizzle-orm/neon-http`) remains 100% untouched for
 * unrelated website/acquisition routes. Bridge uses interactive transactions ONLY
 * where multi-step atomicity is required (inventory reservation + reward issuance,
 * single-use redemption + transaction ledger + audit trail, and void/refund reversals).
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

let cachedNeonPool: Pool | null = null;

/**
 * Lazily creates a pooled `@neondatabase/serverless` adapter for interactive
 * PostgreSQL transactions (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * Never opens a connection during build time or unit tests.
 */
export function createNeonBridgeTransactionAdapter(connectionString?: string): BridgeTransactionAdapter {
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

      if (!cachedNeonPool || connectionString) {
        const pool = new Pool({ connectionString: url, max: 5 });
        if (!connectionString) {
          cachedNeonPool = pool;
        }
        return runOnPoolClient(pool, fn, Boolean(connectionString));
      }

      return runOnPoolClient(cachedNeonPool, fn, false);
    },
  };
}

async function runOnPoolClient<T>(
  pool: Pool,
  fn: (tx: BridgeSqlRunner) => Promise<T>,
  closePoolAfter: boolean
): Promise<T> {
  const client: PoolClient = await pool.connect();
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
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original transaction failure
    }
    throw error;
  } finally {
    client.release();
    if (closePoolAfter) {
      await pool.end();
    }
  }
}
