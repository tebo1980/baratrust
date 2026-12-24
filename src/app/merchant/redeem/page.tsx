import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import MerchantRedeemClient from '@/components/bridge/MerchantRedeemClient';
import {
  BRIDGE_LOCAL_STAFF_ACTOR_COOKIE,
  BRIDGE_LOCAL_TEST_CLOCK_COOKIE,
  getBridgeActiveDbAdapter,
  isBridgeLocalTestAuthEnabled,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { LOCAL_TEST_STAFF_ACTORS } from '@/lib/bridge/local-seed';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Merchant Reward Redemption',
  robots: 'noindex, nofollow',
};

export default async function MerchantRedeemPage() {
  const localTestAuthEnabled = isBridgeLocalTestAuthEnabled();
  const adapter = getBridgeActiveDbAdapter();
  const staffSession = adapter ? await resolveServerBridgeStaffSession(adapter) : null;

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
    ? 'BaraTrust Admin'
    : activeMembership?.role === 'merchant_owner'
      ? 'Merchant Owner'
      : 'Merchant Employee';

  return (
    <MerchantRedeemClient
      staff={
        staffSession
          ? {
              displayName: staffSession.principal.displayName,
              email: staffSession.principal.email,
              merchantName: staffSession.activeMerchantName,
              locationName: staffSession.activeLocationName,
              roleLabel,
              authMode: staffSession.authMode,
            }
          : null
      }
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
