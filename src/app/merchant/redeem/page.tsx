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

  let operatorMerchantOptions: Array<{
    id: string;
    name: string;
    locationId: string | null;
    locationName: string | null;
  }> = [];

  let effectiveTargetMerchantId = requestedMerchantId;
  let resolvedMerchantName = staffSession?.activeMerchantName ?? null;
  let resolvedLocationName = staffSession?.activeLocationName ?? null;

  if (adapter && staffSession?.principal.isBaratrustAdmin) {
    const merchantsRes = await withBridgeTransaction(adapter, async (tx) =>
      tx.query<{
        id: string;
        merchant_name: string;
        location_id: string | null;
        location_name: string | null;
      }>(
        `SELECT m.id,
                m.business_name AS merchant_name,
                (SELECT l.id FROM bridge_locations l WHERE l.merchant_id = m.id AND l.is_active = true ORDER BY l.created_at ASC LIMIT 1) AS location_id,
                (SELECT l.name FROM bridge_locations l WHERE l.merchant_id = m.id AND l.is_active = true ORDER BY l.created_at ASC LIMIT 1) AS location_name
         FROM bridge_merchants m
         WHERE m.status = 'active'
         ORDER BY m.created_at ASC`
      )
    );
    operatorMerchantOptions = merchantsRes.rows.map((r) => ({
      id: r.id,
      name: r.merchant_name,
      locationId: r.location_id,
      locationName: r.location_name,
    }));

    const matched =
      (requestedMerchantId
        ? operatorMerchantOptions.find((m) => m.id === requestedMerchantId)
        : null) ??
      operatorMerchantOptions[0] ??
      null;
    if (matched) {
      effectiveTargetMerchantId = matched.id;
      resolvedMerchantName = matched.name;
      resolvedLocationName = matched.locationName;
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
      targetMerchantId={effectiveTargetMerchantId}
      operatorMerchantOptions={operatorMerchantOptions}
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
