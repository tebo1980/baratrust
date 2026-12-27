import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  attachSafePoolErrorHandler,
  closeAllBridgePools,
  getCachedBridgePoolCounts,
  sanitizePoolErrorForLog,
  withBridgeTransaction,
  type BridgeSqlRunner,
  type BridgeTransactionAdapter,
} from '../src/db/bridge-pool';
import {
  getMerchantLocalCalendarParts,
  resolveLocalDateBoundaryToUtcIso,
} from '../src/lib/bridge/calendar';
import { isWithinLocalBusinessWindow } from '../src/lib/bridge/campaign-config';
import {
  parseJsonRequestBody,
  sanitizeBridgeApiError,
  validateOptionalUuid,
  validateRequiredUuid,
} from '../src/lib/bridge/api-validation';
import { createSignedGuestSessionToken } from '../src/lib/bridge/codes';
import { issueServerReward } from '../src/lib/bridge/transactions';

function createPgliteAdapter(db: PGlite): BridgeTransactionAdapter {
  return {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      return db.transaction(async (pgTx) => {
        const runner: BridgeSqlRunner = {
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await pgTx.query<R>(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        };
        return fn(runner);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// SEC-AUDIT-01: Database Connection Pool Reliability & Safe Diagnostics
// ---------------------------------------------------------------------------
test('SEC-AUDIT-01: Safe pool error handler prevents unhandled crash and redacts credentials/URLs', () => {
  const fakePool = new EventEmitter();
  const capturedLogs: string[] = [];

  attachSafePoolErrorHandler(fakePool, 'neon', (line) => capturedLogs.push(line));

  const errWithSecrets = Object.assign(
    new Error(
      'Connection terminated unexpectedly for postgresql://neondb_owner:npg_SuperSecret99@ep-cold-smoke-1234.us-east-2.aws.neon.tech/neondb?sslmode=require from 10.24.55.12:5432 password=topsecret'
    ),
    { code: '57P01' }
  );

  assert.doesNotThrow(() => {
    fakePool.emit('error', errWithSecrets);
  }, 'Idle pool error must be handled safely without crashing process');

  assert.equal(capturedLogs.length, 1);
  assert.match(capturedLogs[0], /\[BridgePool:neon\] Idle connection error \(code=57P01\)/);
  assert.ok(!capturedLogs[0].includes('npg_SuperSecret99'), 'Password must never appear in logs');
  assert.ok(!capturedLogs[0].includes('neondb_owner'), 'DB username must never appear in logs');
  assert.ok(!capturedLogs[0].includes('neon.tech'), 'DB hostname must never appear in logs');
  assert.ok(!capturedLogs[0].includes('10.24.55.12'), 'IP address must never appear in logs');
  assert.ok(!capturedLogs[0].includes('topsecret'), 'Inline password param must never appear in logs');
  assert.ok(capturedLogs[0].includes('[REDACTED_URL]'));

  const direct = sanitizePoolErrorForLog(
    new Error('wss://user:pass@db.example.com/v2 socket closed')
  );
  assert.ok(!direct.summary.includes('pass'));
  assert.ok(direct.summary.includes('[REDACTED_URL]'));
});

test('SEC-AUDIT-01: Pool teardown helpers drain cleanly and obsolete closePoolAfter parameter is removed', async () => {
  await closeAllBridgePools();
  const counts = getCachedBridgePoolCounts();
  assert.deepEqual(counts, { localPg: 0, neon: 0 });

  const poolSrc = fs.readFileSync(path.join(process.cwd(), 'src/db/bridge-pool.ts'), 'utf8');
  assert.ok(!poolSrc.includes('closePoolAfter'), 'Obsolete closePoolAfter parameter must be removed');
  assert.ok(poolSrc.includes("attachSafePoolErrorHandler(pool, 'neon')"));
  assert.ok(poolSrc.includes("attachSafePoolErrorHandler(pool, 'local_pg')"));
  assert.ok(poolSrc.includes('client.release(destroyClient)'));
});

test('SEC-AUDIT-01: Subsequent transaction recovers cleanly after a connection-terminating failure', async () => {
  let attempt = 0;
  const recoveringAdapter: BridgeTransactionAdapter = {
    async executeInTransaction<T>(fn: (tx: BridgeSqlRunner) => Promise<T>): Promise<T> {
      attempt += 1;
      if (attempt === 1) {
        throw Object.assign(new Error('terminating connection due to administrator command'), {
          code: '57P01',
        });
      }
      return fn({
        query: async <R extends Record<string, unknown>>() => ({
          rows: [{ ok: 1 } as unknown as R],
          rowCount: 1,
        }),
      });
    },
  };

  await assert.rejects(
    () => withBridgeTransaction(recoveringAdapter, async () => 'unreachable'),
    /terminating connection/
  );
  const recovered = await withBridgeTransaction(recoveringAdapter, async (tx) => {
    const r = await tx.query<{ ok: number }>('SELECT 1 AS ok');
    return r.rows[0].ok;
  });
  assert.equal(recovered, 1);
});

// ---------------------------------------------------------------------------
// SEC-AUDIT-02: Campaign Timezone Correctness (Jan, Jul, Spring Forward, Fall Back, Non-Eastern)
// ---------------------------------------------------------------------------
test('SEC-AUDIT-02: resolveLocalDateBoundaryToUtcIso handles Jan, Jul, Spring Forward, Fall Back & non-Eastern zones', () => {
  const louisville = 'America/Kentucky/Louisville';

  // 1. January (EST = UTC-5)
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-01-15', 'start_of_day', louisville),
    '2026-01-15T05:00:00.000Z'
  );
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-01-15', 'end_of_day', louisville),
    '2026-01-16T04:59:59.000Z'
  );

  // 2. July (EDT = UTC-4)
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-07-15', 'start_of_day', louisville),
    '2026-07-15T04:00:00.000Z'
  );
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-07-15', 'end_of_day', louisville),
    '2026-07-16T03:59:59.000Z'
  );

  // 3. Spring Forward 2026-03-08 (23-hour day: starts EST UTC-5, ends EDT UTC-4)
  const sfStart = resolveLocalDateBoundaryToUtcIso('2026-03-08', 'start_of_day', louisville);
  const sfEnd = resolveLocalDateBoundaryToUtcIso('2026-03-08', 'end_of_day', louisville);
  assert.equal(sfStart, '2026-03-08T05:00:00.000Z');
  assert.equal(sfEnd, '2026-03-09T03:59:59.000Z');
  assert.equal(
    (Date.parse(sfEnd) - Date.parse(sfStart) + 1000) / 3600000,
    23,
    'Spring-forward day must span exactly 23 hours'
  );

  // 4. Fall Back 2026-11-01 (25-hour day: starts EDT UTC-4, ends EST UTC-5)
  const fbStart = resolveLocalDateBoundaryToUtcIso('2026-11-01', 'start_of_day', louisville);
  const fbEnd = resolveLocalDateBoundaryToUtcIso('2026-11-01', 'end_of_day', louisville);
  assert.equal(fbStart, '2026-11-01T04:00:00.000Z');
  assert.equal(fbEnd, '2026-11-02T04:59:59.000Z');
  assert.equal(
    (Date.parse(fbEnd) - Date.parse(fbStart) + 1000) / 3600000,
    25,
    'Fall-back day must span exactly 25 hours'
  );

  // 5. Non-Eastern locations: America/Chicago (CT), America/Los_Angeles (PT), America/Phoenix (no DST)
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-01-15', 'start_of_day', 'America/Chicago'),
    '2026-01-15T06:00:00.000Z'
  );
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-07-15', 'start_of_day', 'America/Chicago'),
    '2026-07-15T05:00:00.000Z'
  );
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-01-15', 'start_of_day', 'America/Los_Angeles'),
    '2026-01-15T08:00:00.000Z'
  );
  assert.equal(
    resolveLocalDateBoundaryToUtcIso('2026-07-15', 'start_of_day', 'America/Phoenix'),
    '2026-07-15T07:00:00.000Z'
  );

  // Verify calendar parts & eligibility windows stay aligned on every resolved boundary
  const chicagoJanStart = new Date('2026-01-15T06:00:00.000Z');
  assert.equal(getMerchantLocalCalendarParts(chicagoJanStart, 'America/Chicago').dateIso, '2026-01-15');
  assert.equal(getMerchantLocalCalendarParts(chicagoJanStart, 'America/Chicago').hour, 0);
  // 2026-01-15 is Thursday (weekday 4); 11:00 AM CST = 17:00 UTC
  assert.equal(
    isWithinLocalBusinessWindow({
      now: new Date('2026-01-15T17:00:00.000Z'),
      businessTimezone: 'America/Chicago',
      eligibleWeekdays: [4],
      windowStartMinute: 660,
      windowEndMinute: 1200,
    }).eligible,
    true
  );
  assert.equal(
    isWithinLocalBusinessWindow({
      now: new Date('2026-01-15T16:59:00.000Z'),
      businessTimezone: 'America/Chicago',
      eligibleWeekdays: [4],
      windowStartMinute: 660,
      windowEndMinute: 1200,
    }).eligible,
    false
  );

  // Reject invalid dates & invalid timezones cleanly
  assert.throws(() => resolveLocalDateBoundaryToUtcIso('2026-02-30', 'start_of_day', louisville));
  assert.throws(() => resolveLocalDateBoundaryToUtcIso('2026-06-01', 'start_of_day', 'Mars/Olympus'));

  // Confirm OperatorConsoleClient no longer hardcodes -04:00
  const opClientSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/components/bridge/OperatorConsoleClient.tsx'),
    'utf8'
  );
  assert.ok(!opClientSrc.includes('T00:00:00-04:00'), 'Hardcoded -04:00 start offset must be removed');
  assert.ok(!opClientSrc.includes('T23:59:59-04:00'), 'Hardcoded -04:00 end offset must be removed');
  assert.ok(opClientSrc.includes('resolveLocalDateBoundaryToUtcIso('));
});

test('SEC-AUDIT-02 (DB behavioral): Non-Eastern campaign schedule starts/ends at exact local midnight in America/Chicago', async () => {
  const db = new PGlite();
  try {
    const root = process.cwd();
    for (const mig of [
      'drizzle/0004_bridge_production_foundation.sql',
      'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
      'drizzle/0006_bridge_phase3d_operations_bi.sql',
    ]) {
      await db.exec(fs.readFileSync(path.join(root, mig), 'utf8'));
    }
    const adapter = createPgliteAdapter(db);
    const tz = 'America/Chicago';
    const startsAtIso = resolveLocalDateBoundaryToUtcIso('2026-01-15', 'start_of_day', tz);
    const endsAtIso = resolveLocalDateBoundaryToUtcIso('2026-01-15', 'end_of_day', tz);

    const m = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_merchants (slug, business_name, status) VALUES ('chi-cafe', 'Chicago Cafe', 'active') RETURNING id`
      )
    ).rows[0];
    const l = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_locations (merchant_id, name, business_timezone, is_active) VALUES ($1, 'Loop', $2, true) RETURNING id`,
        [m.id, tz]
      )
    ).rows[0];
    const c = (
      await db.query<{ id: string }>(
        `INSERT INTO bridge_campaigns (merchant_id, location_id, slug, name, experience_template, status, business_timezone, starts_at, ends_at, max_promotional_exposure_cents)
         VALUES ($1, $2, 'winter-day', 'Winter Day', 'guaranteed-offer', 'active', $3, $4::timestamptz, $5::timestamptz, 25000) RETURNING id`,
        [m.id, l.id, tz, startsAtIso, endsAtIso]
      )
    ).rows[0];
    await db.query(
      `INSERT INTO bridge_campaign_configs (campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute, headline, subheadline, cta_label, participation_policy, cooldown_seconds, allow_multiple_outstanding)
       VALUES ($1, $2, '[0,1,2,3,4,5,6]'::jsonb, 0, 1439, 'Hi', 'Sub', 'Claim', 'rolling_24h', 86400, false)`,
      [c.id, m.id]
    );
    await db.query(
      `INSERT INTO bridge_reward_definitions (campaign_id, merchant_id, code_prefix, title, is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents, max_inventory)
       VALUES ($1, $2, 'CHI', '$5 Off', true, 500, 500, 0, 2000, 10)`,
      [c.id, m.id]
    );

    // 11:59:59.999 PM CST Jan 14 = 2026-01-15T05:59:59.999Z -> BEFORE campaign start
    const before = await issueServerReward(adapter, {
      merchantSlug: 'chi-cafe',
      campaignSlug: 'winter-day',
      sessionTokenHash: createSignedGuestSessionToken({ now: new Date('2026-01-15T05:59:59.999Z') }).sessionTokenHash,
      now: new Date('2026-01-15T05:59:59.999Z'),
    });
    assert.equal(before.ok, false);
    if (!before.ok) assert.equal(before.reason, 'campaign_not_in_date_range');

    // 12:00:00.000 AM CST Jan 15 = 2026-01-15T06:00:00.000Z -> ACTIVE
    const atStart = await issueServerReward(adapter, {
      merchantSlug: 'chi-cafe',
      campaignSlug: 'winter-day',
      sessionTokenHash: createSignedGuestSessionToken({ now: new Date('2026-01-15T06:00:00.000Z') }).sessionTokenHash,
      now: new Date('2026-01-15T06:00:00.000Z'),
    });
    assert.equal(atStart.ok, true);
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------
// SEC-AUDIT-03: API UUID Pre-Validation & Error Sanitization
// ---------------------------------------------------------------------------
test('SEC-AUDIT-03: UUID validators, JSON parser, and sanitizeBridgeApiError strip PG/schema/stack leaks', async () => {
  assert.equal(validateRequiredUuid('not-a-uuid', 'campaignId').ok, false);
  assert.equal(validateRequiredUuid('', 'campaignId').ok, false);
  assert.equal(validateRequiredUuid('11111111-1111-4111-8111-111111111101', 'campaignId').ok, true);
  assert.equal(validateOptionalUuid(null, 'locationId').ok, true);
  assert.equal(validateOptionalUuid('bad-uuid', 'locationId').ok, false);

  const badJsonReq = new Request('http://127.0.0.1/test', {
    method: 'POST',
    body: '{broken-json',
    headers: { 'content-type': 'application/json' },
  });
  const parsedBad = await parseJsonRequestBody(badJsonReq);
  assert.equal(parsedBad.ok, false);
  if (!parsedBad.ok) assert.equal(parsedBad.error, 'Invalid JSON request body.');

  const serverLogs: string[] = [];
  const logFn = (line: string) => serverLogs.push(line);

  // Raw PostgreSQL 22P02 UUID error
  const pgUuidErr = Object.assign(
    new Error('invalid input syntax for type uuid: "bad-id" in relation "bridge_campaigns"'),
    { code: '22P02' }
  );
  const safeUuid = sanitizeBridgeApiError(pgUuidErr, 'Update failed.', 'TEST_ROUTE', logFn);
  assert.equal(safeUuid.status, 400);
  assert.ok(!safeUuid.error.includes('bridge_campaigns'));
  assert.ok(!safeUuid.error.includes('invalid input syntax'));
  assert.equal(safeUuid.error, 'Invalid identifier or input format.');

  // Raw PostgreSQL 23503 FK constraint error
  const pgFkErr = Object.assign(
    new Error('insert or update on table "bridge_staff_memberships" violates foreign key constraint "bridge_staff_memberships_loc_fk"'),
    { code: '23503' }
  );
  const safeFk = sanitizeBridgeApiError(pgFkErr, 'Staff update failed.', 'TEST_ROUTE', logFn);
  assert.equal(safeFk.status, 400);
  assert.ok(!safeFk.error.includes('bridge_staff_memberships'));
  assert.ok(!safeFk.error.includes('violates foreign key'));

  // Raw PostgreSQL 23505 duplicate key error
  const pgDupErr = Object.assign(
    new Error('duplicate key value violates unique constraint "bridge_merchants_slug_unique"'),
    { code: '23505' }
  );
  const safeDup = sanitizeBridgeApiError(pgDupErr, 'Merchant failed.', 'TEST_ROUTE', logFn);
  assert.equal(safeDup.status, 409);
  assert.ok(!safeDup.error.includes('bridge_merchants_slug_unique'));

  // Raw connection string / stack leak in generic Error
  const stackErr = new Error(
    'Failed connecting to postgresql://admin:pw@host.neon.tech/db\n    at Pool.connect (node:internal/net:10:5)'
  );
  const safeStack = sanitizeBridgeApiError(stackErr, 'Request failed.', 'TEST_ROUTE', logFn);
  assert.equal(safeStack.status, 500);
  assert.equal(safeStack.error, 'Request failed.');
  assert.ok(!safeStack.error.includes('postgresql://'));
  assert.ok(!safeStack.error.includes('node:internal'));

  // Explicit safe domain error message is preserved cleanly
  const domainErr = new Error('Selected location does not belong to this merchant.');
  const safeDomain = sanitizeBridgeApiError(domainErr, 'Staff update failed.', 'TEST_ROUTE', logFn);
  assert.equal(safeDomain.status, 400);
  assert.equal(safeDomain.error, 'Selected location does not belong to this merchant.');

  // Server diagnostics logged sqlstate without exposing credentials/SQL
  assert.ok(serverLogs.some((l) => l.includes('sqlstate=22P02')));
  assert.ok(serverLogs.every((l) => !l.includes('postgresql://') && !l.includes('bridge_campaigns')));
});
