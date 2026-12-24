import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import OperatorConsoleClient from '@/components/bridge/OperatorConsoleClient';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  BRIDGE_LOCAL_STAFF_ACTOR_COOKIE,
  getBridgeActiveDbAdapter,
  isBridgeLocalTestAuthEnabled,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { LOCAL_TEST_STAFF_ACTORS } from '@/lib/bridge/local-seed';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Operator Management Console',
  robots: 'noindex, nofollow',
};

export default async function InternalBridgeOperatorPage() {
  const localTestAuthEnabled = isBridgeLocalTestAuthEnabled();
  const adapter = getBridgeActiveDbAdapter();
  const staffSession = adapter ? await resolveServerBridgeStaffSession(adapter) : null;
  const cookieStore = cookies();
  const currentLocalActorKey = localTestAuthEnabled
    ? cookieStore.get(BRIDGE_LOCAL_STAFF_ACTOR_COOKIE)?.value ?? null
    : null;

  const authz = authorizeBridgeOperation({
    principal: staffSession?.principal,
    permission: 'merchant:manage_all',
  });

  if (!staffSession || !authz.allowed) {
    return (
      <div className="min-h-screen bg-[#0C1411] text-[#EDF3EF] flex items-center justify-center p-6">
        <div
          data-testid="operator-console-access-denied"
          className="max-w-md w-full rounded-2xl border border-red-400/40 bg-[#13211B] p-7 space-y-4 shadow-xl"
        >
          <p className="text-xs font-bold uppercase tracking-wider text-red-300">
            BaraTrust Operator Access Required ({staffSession ? '403' : '401'})
          </p>
          <h1 className="text-2xl font-bold text-white">Protected Internal Bridge Console</h1>
          <p className="text-sm text-[#B8CBC1]">
            This console is reserved exclusively for verified BaraTrust Operators (Todd &amp; Noelah). Merchant accounts and unauthenticated visitors cannot access multi-merchant administration or internal economics.
          </p>
          <div className="flex flex-wrap gap-3 pt-2">
            <Link
              href="/sign-in"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl bg-[#7BE0B8] px-4 py-2 text-sm font-extrabold text-[#0B2017]"
            >
              Operator Sign In
            </Link>
            <Link
              href="/"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl border border-white/20 px-4 py-2 text-sm font-semibold text-white"
            >
              Return Home
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <OperatorConsoleClient
      operator={{
        displayName: staffSession.principal.displayName,
        email: staffSession.principal.email,
      }}
      localTestAuthEnabled={localTestAuthEnabled}
      currentLocalActorKey={currentLocalActorKey}
      localActorOptions={
        localTestAuthEnabled
          ? LOCAL_TEST_STAFF_ACTORS.filter((a) => a.isActive).map((a) => ({
              actorKey: a.actorKey,
              label: a.displayName,
            }))
          : []
      }
    />
  );
}
