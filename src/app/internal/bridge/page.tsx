import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import BridgeAuthActionButton from '@/components/bridge/BridgeAuthActionButton';
import OperatorConsoleClient from '@/components/bridge/OperatorConsoleClient';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  BRIDGE_LOCAL_STAFF_ACTOR_COOKIE,
  getBridgeActiveDbAdapter,
  getSignedInClerkEmailHint,
  isBridgeLocalTestAuthEnabled,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { resolveBridgeRuntimeEnvironment } from '@/lib/bridge/runtime-environment';
import { isBridgeStagingOrPreviewDeployment } from '@/lib/bridge/staging-guard';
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
    const signedInEmail = staffSession?.principal.email ?? (await getSignedInClerkEmailHint());
    const isStaging = isBridgeStagingOrPreviewDeployment(process.env);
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
          {signedInEmail && (
            <p className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-3 text-xs text-amber-200">
              Currently signed in as <strong className="break-all">{signedInEmail}</strong>. Sign
              out first to sign in with an authorized Operator account.
            </p>
          )}
          <div className="flex flex-wrap gap-3 pt-2">
            <BridgeAuthActionButton
              mode="switch_account"
              returnTo="/internal/bridge"
              label={signedInEmail ? 'Sign Out & Operator Sign In' : 'Operator Sign In'}
              busyLabel="Opening Sign-In..."
              hasActiveClerkSessionHint={Boolean(signedInEmail)}
              isLocalSyntheticSession={staffSession?.authMode === 'local_synthetic_fixture'}
              testId="operator-sign-in-button"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl bg-[#7BE0B8] px-4 py-2 text-sm font-extrabold text-[#0B2017] hover:bg-[#9BEAD0] disabled:opacity-60"
            />
            <Link
              href={isStaging ? '/merchant/redeem' : '/'}
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl border border-white/20 px-4 py-2 text-sm font-semibold text-white"
            >
              {isStaging ? 'Go to Counter Redemption' : 'Return Home'}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const runtimeEnvironment = resolveBridgeRuntimeEnvironment(process.env);

  return (
    <OperatorConsoleClient
      operator={{
        displayName: staffSession.principal.displayName,
        email: staffSession.principal.email,
      }}
      runtimeEnvironment={runtimeEnvironment}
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
