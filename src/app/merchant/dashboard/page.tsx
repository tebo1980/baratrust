import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import BridgeAuthActionButton from '@/components/bridge/BridgeAuthActionButton';
import MerchantDashboardClient from '@/components/bridge/MerchantDashboardClient';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  BRIDGE_LOCAL_STAFF_ACTOR_COOKIE,
  getBridgeActiveDbAdapter,
  getSignedInClerkEmailHint,
  isBridgeLocalTestAuthEnabled,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { resolveBridgeRuntimeEnvironment } from '@/lib/bridge/runtime-environment';
import { LOCAL_TEST_STAFF_ACTORS } from '@/lib/bridge/local-seed';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Merchant Performance Dashboard',
  robots: 'noindex, nofollow',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function MerchantDashboardPage({
  searchParams,
}: {
  searchParams?: { merchantId?: string; campaignId?: string };
}) {
  const localTestAuthEnabled = isBridgeLocalTestAuthEnabled();
  const adapter = getBridgeActiveDbAdapter();
  const staffSession = adapter ? await resolveServerBridgeStaffSession(adapter) : null;
  const cookieStore = cookies();
  const currentLocalActorKey = localTestAuthEnabled
    ? cookieStore.get(BRIDGE_LOCAL_STAFF_ACTOR_COOKIE)?.value ?? null
    : null;

  const validatedMerchantParam =
    searchParams?.merchantId && UUID_REGEX.test(searchParams.merchantId.trim())
      ? searchParams.merchantId.trim()
      : null;
  const validatedCampaignParam =
    searchParams?.campaignId && UUID_REGEX.test(searchParams.campaignId.trim())
      ? searchParams.campaignId.trim()
      : '';

  const canSelectRequestedMerchant = Boolean(
    validatedMerchantParam &&
      (staffSession?.principal.isBaratrustAdmin ||
        staffSession?.principal.memberships.some(
          (m) => m.isActive && m.revokedAt === null && m.merchantId === validatedMerchantParam
        ))
  );

  const targetMerchantId =
    (canSelectRequestedMerchant ? validatedMerchantParam : null) ||
    staffSession?.activeMerchantId ||
    undefined;

  const authz = authorizeBridgeOperation({
    principal: staffSession?.principal,
    permission: 'report:view_financials',
    targetMerchantId,
    targetLocationId:
      targetMerchantId === staffSession?.activeMerchantId
        ? (staffSession?.activeLocationId ?? undefined)
        : undefined,
  });

  if (!staffSession) {
    const signedInUnmappedEmail = await getSignedInClerkEmailHint();
    return (
      <div className="min-h-screen bg-[#F5F2EB] text-[#10251C] flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-[#D4DDD7] bg-white p-7 shadow-sm space-y-4">
          <p className="text-xs font-bold uppercase tracking-wider text-[#1F7F60]">
            BaraTrust Bridge · Protected Merchant Area
          </p>
          <h1 className="text-2xl font-bold" style={{ color: '#10251C' }}>Sign in to view your campaign dashboard</h1>
          {signedInUnmappedEmail ? (
            <p className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
              Currently signed in as <strong className="break-all">{signedInUnmappedEmail}</strong>,
              which is not assigned to a merchant owner, manager, or operator account.
            </p>
          ) : (
            <p className="text-sm text-slate-600">
              Financial performance, inventory exposure, and human-reviewed reports require an authorized Merchant Owner, Merchant Manager, or BaraTrust Operator account.
            </p>
          )}
          {localTestAuthEnabled && (
            <LocalActorQuickPicker
              actors={LOCAL_TEST_STAFF_ACTORS.filter((a) => a.isActive).map((a) => ({
                actorKey: a.actorKey,
                label: a.displayName,
              }))}
            />
          )}
          <div className="flex flex-wrap gap-3 pt-2">
            <BridgeAuthActionButton
              mode="switch_account"
              returnTo="/merchant/dashboard"
              label={signedInUnmappedEmail ? 'Sign Out & Switch Account' : 'Sign In'}
              busyLabel="Opening Sign-In..."
              hasActiveClerkSessionHint={Boolean(signedInUnmappedEmail)}
              testId="dashboard-sign-in-button"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl bg-[#143B2E] px-4 py-2 text-sm font-bold text-white hover:bg-[#1B4D3C] disabled:opacity-60"
            />
            <Link
              href="/merchant/redeem"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800"
            >
              Go to Counter Redemption
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!authz.allowed) {
    return (
      <div className="min-h-screen bg-[#F5F2EB] text-[#10251C] flex items-center justify-center p-6">
        <div
          data-testid="merchant-dashboard-access-denied"
          className="max-w-md w-full rounded-2xl border border-red-300 bg-white p-7 shadow-sm space-y-4"
        >
          <p className="text-xs font-bold uppercase tracking-wider text-red-700">
            Access Restricted (403)
          </p>
          <h1 className="text-2xl font-bold" style={{ color: '#10251C' }}>Financial dashboard not available for this role</h1>
          <p className="text-sm text-slate-600">
            Signed in as <strong>{staffSession.principal.displayName}</strong>. Counter staff accounts are scoped strictly to reward validation and checkout redemption — financial reporting and campaign administration are restricted to Merchant Owners, Managers, and BaraTrust Operators.
          </p>
          <div className="flex flex-wrap gap-3 pt-2">
            <Link
              href="/merchant/redeem"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl bg-[#143B2E] px-4 py-2 text-sm font-bold text-white"
            >
              Return to Counter Redemption
            </Link>
            <BridgeAuthActionButton
              mode="switch_account"
              returnTo="/merchant/dashboard"
              label="Sign Out & Switch Account"
              busyLabel="Signing Out..."
              hasActiveClerkSessionHint={staffSession.authMode === 'clerk'}
              isLocalSyntheticSession={staffSession.authMode === 'local_synthetic_fixture'}
              testId="dashboard-switch-account-button"
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-60"
            />
          </div>
        </div>
      </div>
    );
  }

  const merchantOptions: Array<{ id: string; name: string }> = [];
  if (adapter && staffSession.principal.isBaratrustAdmin) {
    const { withBridgeTransaction } = await import('@/db/bridge-pool');
    const rows = await withBridgeTransaction(adapter, async (tx) => {
      const r = await tx.query<{ id: string; business_name: string }>(
        `SELECT id, business_name FROM bridge_merchants ORDER BY created_at ASC`
      );
      return r.rows;
    });
    for (const r of rows) {
      merchantOptions.push({ id: r.id, name: r.business_name });
    }
  }

  const resolvedMerchantId =
    targetMerchantId || merchantOptions[0]?.id || '';
  const runtimeEnvironment = resolveBridgeRuntimeEnvironment(process.env);

  return (
    <MerchantDashboardClient
      initialMerchantId={resolvedMerchantId}
      initialCampaignId={validatedCampaignParam}
      viewer={{
        displayName: staffSession.principal.displayName,
        email: staffSession.principal.email,
        effectiveRole: authz.effectiveRole,
        isBaratrustAdmin: staffSession.principal.isBaratrustAdmin,
      }}
      merchantOptions={merchantOptions}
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

function LocalActorQuickPicker({
  actors,
}: {
  actors: Array<{ actorKey: string; label: string }>;
}) {
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
      <p className="font-bold">Local Synthetic Test Mode Active</p>
      <p className="mt-1">
        Set cookie <code>bt_local_staff_actor</code> or sign in via the local selector on{' '}
        <Link href="/merchant/redeem" className="underline font-semibold">
          /merchant/redeem
        </Link>{' '}
        ({actors.length} seeded test actors).
      </p>
    </div>
  );
}
