import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { isBridgeStagingOrPreviewDeployment } from '@/lib/bridge/staging-guard';

const isBuildPhase =
  process.env.NEXT_PHASE === 'phase-production-build' ||
  process.env.npm_lifecycle_event === 'build';

const isIsolatedBridgeStaging = !isBuildPhase && isBridgeStagingOrPreviewDeployment(process.env);

const dbUrl = isBuildPhase
  ? process.env.DATABASE_URL ||
    process.env.POSTGRES_DATABASE_URL_UNPOOLED ||
    process.env.POSTGRES_DATABASE_URL ||
    'postgres://dummy:dummy@localhost:5432/dummy'
  : isIsolatedBridgeStaging
    ? 'postgres://staging-blocked:staging-blocked@127.0.0.1:1/staging_non_bridge_blocked'
    : process.env.DATABASE_URL ||
      process.env.POSTGRES_DATABASE_URL_UNPOOLED ||
      process.env.POSTGRES_DATABASE_URL;

if (!dbUrl) {
  throw new Error('DATABASE_URL or POSTGRES_DATABASE_URL_UNPOOLED must be set in your .env.local');
}

const realDb = drizzle(neon(dbUrl));

/**
 * Non-Bridge application Drizzle client.
 *
 * Staging Safety Guard (Phase 3E.2):
 * On any Bridge staging or preview deployment, this non-Bridge client fails CLOSED
 * on any runtime query so non-Bridge routes or background jobs can NEVER touch
 * inherited production `DATABASE_URL` / `POSTGRES_*` credentials.
 */
export const db: typeof realDb = isIsolatedBridgeStaging
  ? (new Proxy({} as typeof realDb, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(
          'Non-Bridge database client is disabled on isolated Bridge staging/preview deployments to prevent any access to inherited production database variables.'
        );
      },
    }) as typeof realDb)
  : realDb;
