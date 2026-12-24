import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import MerchantRedeemClient from '@/components/bridge/MerchantRedeemClient';
import { withBridgeTransaction } from '@/db/bridge-pool';
import {
  BRIDGE_LOCAL_STAFF_ACTOR_COOKIE,
  BRIDGE_LOCAL_TEST_CLOCK_COOKIE,
  getBridgeActiveDbAdapter,
  getSignedInClerkEmailHint,
  isBridgeLocalTestAuthEnabled,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { LOCAL_TEST_STAFF_ACTORS } from '@/lib/bridge/local-seed';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Merchant Reward Redemption',
  robots: 'noindex, nofollow',
};

export default async function MerchantRedeemPage({
  searchParams,
}: {
  searchParams?: { merchantId?: string };
}) {
  const localTestAuthEnabled = isBridgeLocalTestAuthEnabled();
  const adapter = getBridgeActiveDbAdapter();
  const staffSession = adapter ? await resolveServerBridgeStaffSession(adapter) : null;
  const signedInUnmappedEmail = !staffSession ? await getSignedInClerkEmailHint() : null;

  const requestedMerchantId =
    staffSession?.principal.isBaratrustAdmin &&
    searchParams?.merchantId &&
    /^[0-9a-f-]{36}$/i.test(searchParams.merchantId)
      ? searchParams.merchantId
      : null;

  let resolvedMerchantName = staffSession?.activeMerchantName ?? null;
  let resolvedLocationName = staffSession?.activeLocationName ?? null;
  if (adapter && requestedMerchantId) {
    const scopeRes = await withBridgeTransaction(adapter, async (tx) =>
      tx.query<{ merchant_name: string; location_name: string | null }>(
        `SELECT m.business_name AS merchant_name,
                (SELECT l.name FROM bridge_locations l WHERE l.merchant_id = m.id ORDER BY l.created_at ASC LIMIT 1) AS location_name
         FROM bridge_merchants m
         WHERE m.id = $1
         LIMIT 1`,
        [requestedMerchantId]
      )
    );
    if (scopeRes.rows[0]) {
      resolvedMerchantName = scopeRes.rows[0].merchant_name;
      resolvedLocationName = scopeRes.rows[0].location_name;
    }
  }

  const cookieStore = cookies();
  const currentLocalActorKey = localTestAuthEnabled
    ? cookieStore.get(BRIDGE_LOCAL_STAFF_ACTOR_COOKIE)?.value ?? null
    : null;
  const currentSimulatedClockIso = localTestAuthEnabled
    ? cookieStore.get(BRIDGE_LOCAL_TEST_CLOCK_COOKIE)?.value
      ? decodeURIComponent(cookieStore.get(BRIDGE_LOCAL_TEST_CLOCK_COOKIE)!.value)
      : null
    : null;

  const activeMembership = staffSession?.principal.memberships.find(
    (m) => m.isActive && m.revokedAt === null
  );

  const roleLabel = staffSession?.principal.isBaratrustAdmin
    ? 'BaraTrust Operator'
    : activeMembership?.role === 'merchant_owner'
      ? 'Merchant Owner'
      : activeMembership?.role === 'merchant_manager'
        ? 'Merchant Manager'
        : 'Counter Staff';

  return (
    <MerchantRedeemClient
      staff={
        staffSession
          ? {
              displayName: staffSession.principal.displayName,
              email: staffSession.principal.email,
              merchantName: resolvedMerchantName,
              locationName: resolvedLocationName,
              roleLabel,
              authMode: staffSession.authMode,
            }
          : null
      }
      targetMerchantId={requestedMerchantId}
      signedInUnmappedEmail={signedInUnmappedEmail}
      localTestAuthEnabled={localTestAuthEnabled}
      localActorOptions={
        localTestAuthEnabled
          ? LOCAL_TEST_STAFF_ACTORS.filter((a) => a.isActive && a.merchantId).map((a) => ({
              actorKey: a.actorKey,
              label: a.displayName,
            }))
          : []
      }
      currentLocalActorKey={currentLocalActorKey}
      currentSimulatedClockIso={currentSimulatedClockIso}
    />
  );
}
