import { cookies } from 'next/headers';
import {
  resolveBridgePrincipalFromClerk,
  type BridgeAuthPrincipal,
  type BridgeStaffMembershipRecord,
} from '@/lib/bridge/auth';
import { isBridgeProductionRuntime } from '@/lib/bridge/production-guard';
import { evaluateProductionStaffConsoleAccess } from '@/lib/bridge/production-access';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import {
  evaluateBridgeStagingSafety,
  isBridgeStagingOrPreviewDeployment,
} from '@/lib/bridge/staging-guard';
import {
  isLocalPostgresUrl,
  resolveBridgeTransactionAdapter,
  withBridgeTransaction,
  type BridgeTransactionAdapter,
} from '@/db/bridge-pool';
import { LOCAL_TEST_STAFF_ACTORS } from '@/lib/bridge/local-seed';

export const BRIDGE_LOCAL_STAFF_ACTOR_COOKIE = 'bt_local_staff_actor';
export const BRIDGE_LOCAL_TEST_CLOCK_COOKIE = 'bt_bridge_test_now';

/**
 * Strictly fail-closed check for local test authentication fixtures.
 * NEVER enabled in production runtimes (`VERCEL_ENV === 'production'` or `BRIDGE_RUNTIME_ENV === 'production'`).
 */
export function isBridgeLocalTestAuthEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (isBridgeProductionRuntime(env) || isBridgeStagingOrPreviewDeployment(env)) {
    return false;
  }
  return env.BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true';
}

/**
 * Returns true ONLY when a disposable local PostgreSQL URL is explicitly configured.
 * Guarantees Phase 3C local testing NEVER accidentally writes to production Neon.
 */
export function isBridgeLocalDbConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  const localUrl = env.BRIDGE_LOCAL_DATABASE_URL?.trim();
  return Boolean(localUrl && isLocalPostgresUrl(localUrl));
}

/**
 * Returns true ONLY when running in a valid, fail-closed staging deployment where
 * all 10 staging safety invariants pass.
 */
export function isBridgeStagingServerBacked(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    isBridgeStagingOrPreviewDeployment(env) &&
    evaluateBridgeStagingSafety(env).safeToServeStaging
  );
}

/**
 * True when customer `/play/*` pages and APIs are backed by an active PostgreSQL database
 * (either valid isolated staging, disposable local DB, or explicitly enabled production DB).
 */
export function isBridgeServerBackedDbAvailable(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    isBridgeStagingServerBacked(env) ||
    isBridgeLocalDbConfigured(env) ||
    env.BRIDGE_PRODUCTION_DB_ENABLED === 'true'
  );
}

/**
 * True when `/play/*` customer campaign routes may serve requests.
 * Remains strictly fail-closed (false) on production unless `BRIDGE_PRODUCTION_DB_ENABLED === 'true'`,
 * and strictly fail-closed on staging if any of the 10 staging isolation guards fails.
 */
export function isBridgeCustomerCampaignAccessEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (isBridgeStagingOrPreviewDeployment(env)) {
    return evaluateBridgeStagingSafety(env).safeToServeStaging;
  }
  return (
    isBridgeSyntheticPreviewsEnabled(env) ||
    env.BRIDGE_PRODUCTION_DB_ENABLED === 'true'
  );
}

export function getBridgeActiveDbAdapter(): BridgeTransactionAdapter | null {
  if (isBridgeStagingOrPreviewDeployment()) {
    const stagingAudit = evaluateBridgeStagingSafety();
    if (!stagingAudit.safeToServeStaging) {
      console.error(
        `[Bridge staging fail-closed] Blocking staging issues: ${stagingAudit.blockingIssues.join(' | ')}`
      );
      return null;
    }
    return resolveBridgeTransactionAdapter();
  }
  if (!isBridgeLocalDbConfigured() && process.env.BRIDGE_PRODUCTION_DB_ENABLED !== 'true') {
    return null;
  }
  return resolveBridgeTransactionAdapter();
}

/**
 * Resolves the authoritative server clock.
 * In normal operation this is strictly `new Date()`.
 * Only when `BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true'` in non-production environments
 * may automated QA or local sandbox testing pass an ISO timestamp via header
 * `x-bridge-test-now` or cookie `bt_bridge_test_now` to test cooldowns, windows & DST.
 */
export function resolveBridgeServerClock(req?: Request): Date {
  if (!isBridgeLocalTestAuthEnabled()) {
    return new Date();
  }

  const headerClock = req?.headers.get('x-bridge-test-now')?.trim();
  if (headerClock) {
    const parsed = new Date(headerClock);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  try {
    const cookieStore = cookies();
    const cookieClock = cookieStore.get(BRIDGE_LOCAL_TEST_CLOCK_COOKIE)?.value?.trim();
    if (cookieClock) {
      const parsed = new Date(decodeURIComponent(cookieClock));
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
  } catch {
    // cookies() unavailable outside request context
  }

  return new Date();
}

export interface ResolvedBridgeStaffSession {
  bridgeUserId: string;
  principal: BridgeAuthPrincipal;
  activeMerchantId: string | null;
  activeMerchantName: string | null;
  activeLocationId: string | null;
  activeLocationName: string | null;
  authMode: 'clerk' | 'local_synthetic_fixture';
}

async function loadBridgeUserAndMembershipsByClerkId(
  adapter: BridgeTransactionAdapter,
  clerkUserId: string
): Promise<{
  bridgeUserId: string;
  email: string;
  displayName: string;
  isBaratrustAdmin: boolean;
  memberships: Array<
    BridgeStaffMembershipRecord & {
      merchantName: string;
      merchantSlug: string;
      locationName: string | null;
    }
  >;
} | null> {
  return withBridgeTransaction(adapter, async (tx) => {
    const userRes = await tx.query<{
      id: string;
      email: string;
      display_name: string;
      is_baratrust_admin: boolean;
    }>(
      `SELECT id, email, display_name, is_baratrust_admin
         FROM bridge_users
        WHERE clerk_user_id = $1`,
      [clerkUserId]
    );
    const user = userRes.rows[0];
    if (!user) return null;

    const memRes = await tx.query<{
      id: string;
      merchant_id: string;
      location_id: string | null;
      user_id: string;
      role: 'merchant_owner' | 'merchant_manager' | 'merchant_employee';
      is_active: boolean;
      revoked_at: Date | string | null;
      merchant_name: string;
      merchant_slug: string;
      merchant_status: string;
      location_name: string | null;
    }>(
      `SELECT sm.id, sm.merchant_id, sm.location_id, sm.user_id, sm.role,
              sm.is_active, sm.revoked_at,
              m.business_name AS merchant_name,
              m.slug AS merchant_slug,
              m.status AS merchant_status,
              l.name AS location_name
         FROM bridge_staff_memberships sm
         JOIN bridge_merchants m ON m.id = sm.merchant_id
         LEFT JOIN bridge_locations l ON l.id = sm.location_id AND l.merchant_id = sm.merchant_id
        WHERE sm.user_id = $1
        ORDER BY sm.created_at ASC`,
      [user.id]
    );

    return {
      bridgeUserId: user.id,
      email: user.email,
      displayName: user.display_name,
      isBaratrustAdmin: Boolean(user.is_baratrust_admin),
      memberships: memRes.rows.map((r) => ({
        id: r.id,
        merchantId: r.merchant_id,
        locationId: r.location_id,
        userId: r.user_id,
        role: r.role,
        // Fail-closed: staff access is immediately revoked if membership is inactive/revoked OR merchant is offboarded/suspended
        isActive: Boolean(r.is_active) && r.revoked_at === null && r.merchant_status === 'active',
        revokedAt: r.revoked_at,
        merchantName: r.merchant_name,
        merchantSlug: r.merchant_slug,
        locationName: r.location_name,
      })),
    };
  });
}

/**
 * Resolves the authenticated merchant staff or BaraTrust admin session on the server.
 *
 * Priority:
 * 1. If `BRIDGE_LOCAL_TEST_AUTH_ENABLED === 'true'` (non-production ONLY) AND the caller
 *    passes `x-bridge-local-staff-actor` header or `bt_local_staff_actor` cookie matching a
 *    seeded synthetic actor, resolve against the disposable local PostgreSQL `bridge_users`
 *    and `bridge_staff_memberships` tables.
 * 2. Otherwise use Clerk's server-verified `currentUser()` and look up their DB memberships.
 */
export async function resolveServerBridgeStaffSession(
  adapter: BridgeTransactionAdapter,
  req?: Request
): Promise<ResolvedBridgeStaffSession | null> {
  if (isBridgeLocalTestAuthEnabled()) {
    let actorKey = req?.headers.get('x-bridge-local-staff-actor')?.trim() || '';
    if (!actorKey) {
      try {
        actorKey = cookies().get(BRIDGE_LOCAL_STAFF_ACTOR_COOKIE)?.value?.trim() || '';
      } catch {
        actorKey = '';
      }
    }

    if (actorKey) {
      const synthetic = LOCAL_TEST_STAFF_ACTORS.find((a) => a.actorKey === actorKey);
      if (!synthetic) return null;

      const dbRecord = await loadBridgeUserAndMembershipsByClerkId(adapter, synthetic.clerkUserId);
      if (!dbRecord) return null;

      const activeMembership = dbRecord.memberships.find((m) => m.isActive && m.revokedAt === null);

      return {
        bridgeUserId: dbRecord.bridgeUserId,
        principal: {
          clerkUserId: synthetic.clerkUserId,
          email: dbRecord.email,
          displayName: dbRecord.displayName,
          isBaratrustAdmin: dbRecord.isBaratrustAdmin,
          memberships: dbRecord.memberships,
        },
        activeMerchantId: activeMembership?.merchantId ?? null,
        activeMerchantName: activeMembership?.merchantName ?? null,
        activeLocationId: activeMembership?.locationId ?? null,
        activeLocationName: activeMembership?.locationName ?? null,
        authMode: 'local_synthetic_fixture',
      };
    }
  }

  // Standard Clerk server-side identity path
  try {
    const { currentUser } = await import('@clerk/nextjs/server');
    const clerkUser = await currentUser();
    if (!clerkUser) return null;

    const dbRecord = await loadBridgeUserAndMembershipsByClerkId(adapter, clerkUser.id);
    if (!dbRecord) return null;

    const principal = resolveBridgePrincipalFromClerk(clerkUser, dbRecord.memberships);
    if (!principal) return null;

    const effectivePrincipal: BridgeAuthPrincipal = {
      ...principal,
      isBaratrustAdmin: principal.isBaratrustAdmin || dbRecord.isBaratrustAdmin,
    };

    // Phase 4B.1 Default-Closed Production Access Enforcement:
    // Blocks commercial Bridge staff/operator sessions in production unless explicitly
    // enabled (`private_allowlist` or approved `public_campaigns`) and restricts staff
    // memberships strictly to individually authorized merchant slugs.
    const activeSlugs = dbRecord.memberships
      .filter((m) => m.isActive && m.revokedAt === null)
      .map((m) => m.merchantSlug);
    const prodGate = evaluateProductionStaffConsoleAccess({
      principal: effectivePrincipal,
      activeMerchantSlugs: activeSlugs,
    });
    if (!prodGate.allowed) {
      return null;
    }

    const scopedMemberships =
      prodGate.authorizedMerchantSlugs !== null
        ? dbRecord.memberships.filter((m) =>
            prodGate.authorizedMerchantSlugs!.includes(m.merchantSlug.toLowerCase())
          )
        : dbRecord.memberships;

    const activeMembership = scopedMemberships.find((m) => m.isActive && m.revokedAt === null);

    return {
      bridgeUserId: dbRecord.bridgeUserId,
      principal: {
        ...effectivePrincipal,
        memberships: scopedMemberships,
      },
      activeMerchantId: activeMembership?.merchantId ?? null,
      activeMerchantName: activeMembership?.merchantName ?? null,
      activeLocationId: activeMembership?.locationId ?? null,
      activeLocationName: activeMembership?.locationName ?? null,
      authMode: 'clerk',
    };
  } catch {
    return null;
  }
}

/**
 * Safely returns the currently signed-in Clerk user's primary email address (if any),
 * even when that Clerk account is NOT mapped in `bridge_users` / `bridge_staff_memberships`.
 * Used strictly for UX clarity and account-switch handling so an unmapped personal Clerk
 * session never loops silently between `/merchant/redeem` and `/sign-in`.
 */
export async function getSignedInClerkEmailHint(): Promise<string | null> {
  try {
    const { currentUser } = await import('@clerk/nextjs/server');
    const clerkUser = await currentUser();
    if (!clerkUser) return null;
    const primary = clerkUser.emailAddresses?.find(
      (e) => e.id === clerkUser.primaryEmailAddressId
    );
    return (
      primary?.emailAddress ??
      clerkUser.emailAddresses?.[0]?.emailAddress ??
      'your current account'
    );
  } catch {
    return null;
  }
}
