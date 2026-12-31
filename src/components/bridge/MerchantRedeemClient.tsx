'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import BridgeAuthActionButton from '@/components/bridge/BridgeAuthActionButton';
import QrCameraScanner from '@/components/bridge/QrCameraScanner';
import { formatCentsUsd } from '@/lib/bridge/campaign-config';
import { buildManualCodePlaceholder } from '@/lib/bridge/runtime-environment';
import type {
  MerchantRewardLookupResult,
  RecentMerchantRedemptionItem,
} from '@/lib/bridge/transactions';

type ActiveTab = 'scan' | 'manual' | 'recent';

interface ConfirmedReceipt {
  redemptionId: string;
  transactionId: string;
  subtotalCents: number;
  discountCents: number;
  netPaidCents: number;
  physicalCogsCents: number;
  rewardTitle: string;
  issuedSnapshotTitle?: string | null;
  manualCode: string;
  redeemedAtIso: string;
  idempotentReplay: boolean;
}

interface StaffProfile {
  displayName: string;
  email: string;
  merchantName: string | null;
  locationName: string | null;
  sampleCodePrefix?: string | null;
  roleLabel: string;
  authMode: 'clerk' | 'local_synthetic_fixture';
}

interface LocalSandboxActorOption {
  actorKey: string;
  label: string;
}

interface OperatorMerchantOption {
  id: string;
  name: string;
  locationId: string | null;
  locationName: string | null;
  sampleCodePrefix?: string | null;
}

interface Props {
  staff: StaffProfile | null;
  targetMerchantId?: string | null;
  operatorMerchantOptions?: readonly OperatorMerchantOption[];
  signedInUnmappedEmail?: string | null;
  localTestAuthEnabled: boolean;
  localActorOptions?: readonly LocalSandboxActorOption[];
  currentLocalActorKey?: string | null;
  currentSimulatedClockIso?: string | null;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `redeem-${crypto.randomUUID()}`;
  }
  return `redeem-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function parseDollarsToCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned || !/^\d+(\.\d{0,2})?$/.test(cleaned)) {
    return null;
  }
  const num = Number.parseFloat(cleaned);
  if (!Number.isFinite(num) || num < 0 || num > 100_000) return null;
  return Math.round(num * 100);
}

const SANDBOX_CLOCK_PRESETS = [
  { label: 'Live System Clock', iso: '' },
  { label: 'Tue 1:00 PM ET (Fairway Pines Eligible)', iso: '2026-06-16T17:00:00.000Z' },
  { label: 'Wed 1:00 PM ET (Riverbend Goods Eligible)', iso: '2026-06-17T17:00:00.000Z' },
  { label: 'Wed 6:30 PM ET (Lantern Lane Eligible)', iso: '2026-06-17T22:30:00.000Z' },
  { label: 'Sun 9:00 AM ET (Outside Window — Amber)', iso: '2026-06-14T13:00:00.000Z' },
] as const;

export default function MerchantRedeemClient({
  staff,
  targetMerchantId = null,
  operatorMerchantOptions = [],
  signedInUnmappedEmail = null,
  localTestAuthEnabled,
  localActorOptions = [],
  currentLocalActorKey = null,
  currentSimulatedClockIso = null,
}: Props) {
  const [selectedMerchantId, setSelectedMerchantId] = useState<string | null>(
    targetMerchantId ?? operatorMerchantOptions[0]?.id ?? null
  );
  const [activeTab, setActiveTab] = useState<ActiveTab>('scan');
  const [manualInput, setManualInput] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<MerchantRewardLookupResult | null>(null);

  // Checkout state (10-15 second flow)
  const [subtotalInput, setSubtotalInput] = useState('');
  const [partySize, setPartySize] = useState<number>(1);
  const [customerType, setCustomerType] = useState<'unknown' | 'new' | 'returning'>('unknown');
  const [posReference, setPosReference] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateIdempotencyKey());
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [uncertainNetworkError, setUncertainNetworkError] = useState(false);
  const [receipt, setReceipt] = useState<ConfirmedReceipt | null>(null);

  // Recent redemptions state
  const [recentItems, setRecentItems] = useState<RecentMerchantRedemptionItem[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [recentError, setRecentError] = useState<string | null>(null);

  const subtotalInputRef = useRef<HTMLInputElement | null>(null);
  const merchantScopeVersionRef = useRef(0);
  const lookupSeqRef = useRef(0);

  const selectedOperatorMerchant = operatorMerchantOptions.find(
    (m) => m.id === selectedMerchantId
  );

  const fetchRecent = useCallback(async () => {
    if (!staff) return;
    const scopeVersion = merchantScopeVersionRef.current;
    setLoadingRecent(true);
    setRecentError(null);
    try {
      const qs = selectedMerchantId
        ? `?merchantId=${encodeURIComponent(selectedMerchantId)}`
        : '';
      const res = await fetch(`/api/bridge/merchant/recent${qs}`, { cache: 'no-store' });
      const data = await res.json();
      if (scopeVersion !== merchantScopeVersionRef.current) return;
      if (!res.ok) {
        setRecentItems([]);
        setRecentError(data.error || 'Unable to load recent redemptions.');
        return;
      }
      setRecentItems(data.items ?? []);
    } catch {
      if (scopeVersion !== merchantScopeVersionRef.current) return;
      setRecentItems([]);
      setRecentError('Connection error while loading recent redemptions.');
    } finally {
      if (scopeVersion === merchantScopeVersionRef.current) {
        setLoadingRecent(false);
      }
    }
  }, [selectedMerchantId, staff]);

  useEffect(() => {
    if (activeTab === 'recent' && staff) {
      fetchRecent();
    }
  }, [activeTab, fetchRecent, staff]);

  const performLookup = useCallback(async (rawCodeOrQr: string) => {
    const trimmed = rawCodeOrQr.trim();
    if (!trimmed) return;

    const scopeVersion = merchantScopeVersionRef.current;
    const lookupSeq = ++lookupSeqRef.current;
    setLookingUp(true);
    setLookupError(null);
    setConfirmError(null);
    setUncertainNetworkError(false);
    setReceipt(null);
    setSubtotalInput('');
    setPartySize(1);
    setCustomerType('unknown');
    setPosReference('');
    setIdempotencyKey(generateIdempotencyKey());

    try {
      const res = await fetch('/api/bridge/merchant/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: trimmed,
          ...(selectedMerchantId ? { merchantId: selectedMerchantId } : {}),
        }),
      });
      const data = await res.json();
      if (scopeVersion !== merchantScopeVersionRef.current || lookupSeq !== lookupSeqRef.current) return;
      if (!res.ok) {
        setLookupResult(null);
        setLookupError(data.error || 'Unable to verify reward code.');
        return;
      }

      const result = data.lookup as MerchantRewardLookupResult;
      setLookupResult(result);

      if (result.canRedeem) {
        window.setTimeout(() => {
          subtotalInputRef.current?.focus();
        }, 60);
      }
    } catch {
      if (scopeVersion !== merchantScopeVersionRef.current || lookupSeq !== lookupSeqRef.current) return;
      setLookupResult(null);
      setLookupError(
        'Connection interrupted while verifying reward. Offline redemption is not enabled — check internet connection and retry.'
      );
    } finally {
      if (scopeVersion === merchantScopeVersionRef.current && lookupSeq === lookupSeqRef.current) {
        setLookingUp(false);
      }
    }
  }, [selectedMerchantId]);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (lookingUp) return;
    performLookup(manualInput);
  };

  const handleConfirmRedemption = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lookupResult?.canRedeem || !lookupResult.reward || confirming) return;

    const subtotalCents = parseDollarsToCents(subtotalInput);
    if (subtotalCents === null) {
      setConfirmError('Enter a valid pre-discount purchase subtotal (e.g., 50.00).');
      return;
    }

    if (subtotalCents < lookupResult.reward.minSpendCents) {
      setConfirmError(
        `Subtotal must be at least ${formatCentsUsd(lookupResult.reward.minSpendCents)} pre-discount to qualify for this reward.`
      );
      return;
    }

    const rewardDiscountCents = lookupResult.reward.isPriceDiscount
      ? lookupResult.reward.discountCents
      : 0;
    if (rewardDiscountCents > subtotalCents) {
      setConfirmError(
        `Pre-discount subtotal must be at least ${formatCentsUsd(rewardDiscountCents)} so the promotional discount does not exceed the purchase total.`
      );
      return;
    }

    const scopeVersion = merchantScopeVersionRef.current;
    setConfirming(true);
    setConfirmError(null);
    setUncertainNetworkError(false);

    try {
      const res = await fetch('/api/bridge/merchant/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          issuedRewardId: lookupResult.reward.issuedRewardId,
          campaignId: lookupResult.reward.campaignId,
          locationId: lookupResult.reward.locationId,
          ...(selectedMerchantId ? { merchantId: selectedMerchantId } : {}),
          subtotalCents,
          idempotencyKey,
          partySize,
          customerType,
          posReference: posReference.trim() || null,
        }),
      });

      const data = await res.json();
      if (scopeVersion !== merchantScopeVersionRef.current) return;
      if (!res.ok || !data.ok) {
        setConfirmError(data.error || 'Redemption could not be completed.');
        return;
      }

      setReceipt(data.receipt as ConfirmedReceipt);
      setLookupResult(null);
      setManualInput('');
    } catch {
      if (scopeVersion !== merchantScopeVersionRef.current) return;
      // Never falsely indicate success on connection failure — keep same idempotencyKey for safe retry!
      setUncertainNetworkError(true);
      setConfirmError(
        'Connection interrupted before confirmation returned. Tap "Retry Confirmation" safely (protected against duplicate charges) or check Recent Redemptions.'
      );
    } finally {
      if (scopeVersion === merchantScopeVersionRef.current) {
        setConfirming(false);
      }
    }
  };

  const handleNextCustomer = () => {
    lookupSeqRef.current += 1;
    setLookingUp(false);
    setReceipt(null);
    setLookupResult(null);
    setLookupError(null);
    setConfirmError(null);
    setUncertainNetworkError(false);
    setManualInput('');
    setSubtotalInput('');
    setPartySize(1);
    setCustomerType('unknown');
    setPosReference('');
    setIdempotencyKey(generateIdempotencyKey());
  };

  const handleOperatorMerchantSwitch = (nextMerchantId: string | null) => {
    merchantScopeVersionRef.current += 1;
    setSelectedMerchantId(nextMerchantId);
    setLookingUp(false);
    setConfirming(false);
    setLoadingRecent(false);
    setRecentItems([]);
    setRecentError(null);
    handleNextCustomer();
  };

  const handleSandboxActorSwitch = (actorKey: string) => {
    document.cookie = `bt_local_staff_actor=${encodeURIComponent(actorKey)}; path=/; max-age=86400; SameSite=Lax`;
    window.location.reload();
  };

  const handleSandboxClockSwitch = (iso: string) => {
    if (!iso) {
      document.cookie = 'bt_bridge_test_now=; path=/; max-age=0; SameSite=Lax';
    } else {
      document.cookie = `bt_bridge_test_now=${encodeURIComponent(iso)}; path=/; max-age=86400; SameSite=Lax`;
    }
    window.location.reload();
  };

  const parsedSubtotalCents = parseDollarsToCents(subtotalInput);
  const derivedDiscountCents =
    lookupResult?.reward?.isPriceDiscount ? lookupResult.reward.discountCents : 0;
  const previewNetPaidCents =
    parsedSubtotalCents !== null ? Math.max(0, parsedSubtotalCents - derivedDiscountCents) : null;
  const activeManualCodeHint = buildManualCodePlaceholder(
    selectedOperatorMerchant?.sampleCodePrefix ?? staff?.sampleCodePrefix ?? null
  );

  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-[#F7F5EE] text-slate-900">
      {/* Compact Cashier Top Banner — wraps gracefully on narrow phones so full merchant & location names remain legible */}
      <div
        role="banner"
        className="border-b border-[#143B2E]/15 bg-[#143B2E] px-4 py-3 text-white shadow-xs"
      >
        <div className="mx-auto flex max-w-xl flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-200">
              BaraTrust Bridge • Cashier Verification
            </p>
            <p
              data-testid="cashier-header-merchant-name"
              className="break-words text-base font-bold leading-snug text-white"
            >
              {selectedOperatorMerchant?.name || staff?.merchantName || 'Merchant Redemption Console'}
            </p>
            {staff && (
              <p
                data-testid="cashier-header-location-staff"
                className="break-words text-xs leading-snug text-emerald-100/90"
              >
                {selectedOperatorMerchant?.locationName
                  ? `${selectedOperatorMerchant.locationName} • `
                  : staff.locationName
                    ? `${staff.locationName} • `
                    : ''}
                {staff.displayName} ({staff.roleLabel})
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="rounded-full border border-emerald-300/35 bg-emerald-400/15 px-2.5 py-1 text-[11px] font-bold text-emerald-100">
              Live Verify
            </span>
            {staff && (
              <BridgeAuthActionButton
                mode="sign_out"
                returnTo="/merchant/redeem"
                label="Sign Out"
                busyLabel="Signing Out..."
                isLocalSyntheticSession={staff.authMode === 'local_synthetic_fixture'}
                testId="bridge-sign-out-button"
                className="min-h-[40px] rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-bold text-white hover:bg-white/20 disabled:opacity-60"
              />
            )}
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-xl px-4 pb-12 pt-4 sm:px-6">
        {!staff ? (
          <section
            data-testid="bridge-merchant-auth-required"
            className="rounded-3xl border border-slate-200 bg-white p-6 text-center shadow-sm"
          >
            <h1
              className="font-serif text-2xl font-bold"
              style={{ color: '#143B2E' }}
            >
              Staff Sign-In Required
            </h1>
            {signedInUnmappedEmail ? (
              <div
                data-testid="bridge-unmapped-account-notice"
                className="mt-3 rounded-2xl border border-amber-300 bg-amber-50 p-3.5 text-left text-xs text-amber-950"
              >
                <p className="font-bold">Different Account Currently Signed In</p>
                <p className="mt-1 leading-relaxed">
                  This browser is currently signed in as{' '}
                  <strong className="break-all">{signedInUnmappedEmail}</strong>, which is not
                  assigned to a merchant cashier role. Tap below to sign out of that account and
                  sign in with your authorized Cashier credentials.
                </p>
              </div>
            ) : (
              <p className="mt-2 text-sm text-slate-600">
                Sign in with your authorized merchant staff account to verify and redeem customer
                rewards.
              </p>
            )}
            <BridgeAuthActionButton
              mode="switch_account"
              returnTo="/merchant/redeem"
              label={
                signedInUnmappedEmail
                  ? 'Sign Out & Sign In to Cashier Console'
                  : 'Sign In to Cashier Console'
              }
              busyLabel="Signing Out & Opening Sign-In..."
              hasActiveClerkSessionHint={Boolean(signedInUnmappedEmail)}
              testId="cashier-sign-in-button"
              className="mt-5 inline-flex min-h-[46px] items-center justify-center rounded-xl bg-[#143B2E] px-5 py-2.5 text-sm font-bold text-white hover:bg-[#1B4D3C] disabled:opacity-60"
            />

            {localTestAuthEnabled && localActorOptions.length > 0 && (
              <div className="mt-6 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-left">
                <p className="text-xs font-bold uppercase tracking-wider text-amber-950">
                  Local Development Test Sign-In (Non-Production Only)
                </p>
                <p className="mt-1 text-xs text-amber-900">
                  Select a synthetic merchant staff account to test local checkout verification:
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {localActorOptions.map((opt) => (
                    <button
                      key={opt.actorKey}
                      type="button"
                      onClick={() => handleSandboxActorSwitch(opt.actorKey)}
                      data-testid={`sandbox-actor-${opt.actorKey}`}
                      className="min-h-[38px] rounded-xl border border-amber-400 bg-white px-3 py-1.5 text-xs font-bold text-amber-950 hover:bg-amber-100"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>
        ) : (
          <>
            {/* Operator Merchant Scope Picker (visible exclusively to verified BaraTrust Operators, DEF-002) */}
            {operatorMerchantOptions.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-950">
                <label
                  htmlFor="operator-redeem-merchant-select"
                  className="font-bold text-emerald-900"
                >
                  Operator Merchant Scope:
                </label>
                <select
                  id="operator-redeem-merchant-select"
                  data-testid="operator-redeem-merchant-select"
                  value={selectedMerchantId || ''}
                  onChange={(e) => {
                    handleOperatorMerchantSwitch(e.target.value || null);
                  }}
                  className="min-h-[38px] rounded-lg border border-emerald-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-900"
                >
                  {operatorMerchantOptions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Three Primary Cashier Actions (div[role=tablist] avoids global marketing <nav> fixed-top CSS) */}
            <div
              role="tablist"
              aria-label="Merchant redemption actions"
              className="grid grid-cols-3 gap-2 rounded-2xl border border-slate-200 bg-white p-1.5 shadow-xs"
            >
              {(
                [
                  { id: 'scan', label: '1. Scan Reward' },
                  { id: 'manual', label: '2. Enter Code' },
                  { id: 'recent', label: '3. Recent' },
                ] as const
              ).map((tab) => {
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setActiveTab(tab.id)}
                    data-testid={`merchant-tab-${tab.id}`}
                    className={`min-h-[44px] rounded-xl px-2 py-2 text-xs font-bold transition sm:text-sm ${
                      isActive
                        ? 'bg-[#143B2E] text-white shadow-xs'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Confirmed Receipt Screen */}
            {receipt && (
              <section
                aria-label="Redemption confirmed"
                data-testid="bridge-redemption-receipt"
                className="mt-4 rounded-3xl border-2 border-emerald-500 bg-white p-5 shadow-md sm:p-6"
              >
                <div className="flex items-center gap-3">
                  <span
                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-emerald-100 text-xl font-extrabold text-emerald-800"
                    aria-hidden="true"
                  >
                    ✓
                  </span>
                  <div>
                    <h1
                      className="text-xl font-extrabold"
                      style={{ color: '#065F46' }}
                    >
                      Redemption Confirmed
                    </h1>
                    <p className="text-xs font-semibold text-slate-600">
                      {receipt.rewardTitle} • Code <span className="font-mono">{receipt.manualCode}</span>
                    </p>
                    {receipt.issuedSnapshotTitle && (
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        Original pass wording: {receipt.issuedSnapshotTitle}
                      </p>
                    )}
                  </div>
                </div>

                <dl className="mt-4 grid grid-cols-2 gap-3 rounded-2xl bg-emerald-50/70 p-4 text-xs">
                  <div>
                    <dt className="font-bold uppercase text-slate-500">Pre-Discount Subtotal</dt>
                    <dd className="mt-0.5 text-base font-extrabold text-slate-900">
                      {formatCentsUsd(receipt.subtotalCents)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-bold uppercase text-slate-500">Customer Discount</dt>
                    <dd className="mt-0.5 text-base font-extrabold text-slate-900">
                      {receipt.discountCents > 0
                        ? `-${formatCentsUsd(receipt.discountCents)}`
                        : '$0.00'}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-bold uppercase text-slate-500">Net Customer Payment</dt>
                    <dd className="mt-0.5 text-base font-extrabold text-emerald-800">
                      {formatCentsUsd(receipt.netPaidCents)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-bold uppercase text-slate-500">Physical Fulfillment Cost</dt>
                    <dd className="mt-0.5 text-base font-extrabold text-slate-900">
                      {formatCentsUsd(receipt.physicalCogsCents)}
                    </dd>
                  </div>
                </dl>

                {receipt.idempotentReplay && (
                  <p className="mt-2.5 text-xs font-semibold text-amber-800">
                    Recovered original confirmed transaction safely (duplicate charge prevented).
                  </p>
                )}

                <button
                  type="button"
                  onClick={handleNextCustomer}
                  data-testid="bridge-next-customer-btn"
                  className="mt-5 min-h-[50px] w-full rounded-xl bg-[#143B2E] px-5 py-3 text-base font-bold text-white shadow-sm hover:bg-[#1B4D3C]"
                >
                  Next Customer →
                </button>
              </section>
            )}

            {/* Verification & Checkout Workspace */}
            {!receipt && activeTab !== 'recent' && (
              <div className="mt-4 space-y-4">
                {activeTab === 'scan' && !lookupResult && (
                  <QrCameraScanner
                    onDecoded={(payload) => performLookup(payload)}
                    onSwitchToManual={() => setActiveTab('manual')}
                  />
                )}

                {activeTab === 'manual' && (
                  <form
                    onSubmit={handleManualSubmit}
                    className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5"
                  >
                    <label
                      htmlFor="bridge-manual-code-input"
                      className="block text-sm font-bold text-slate-900"
                    >
                      Enter Customer Reward Code
                    </label>
                    <p
                      data-testid="merchant-manual-code-hint"
                      className="mt-0.5 text-xs text-slate-600"
                    >
                      Type the code shown below the customer’s QR ticket (e.g.,{' '}
                      <span className="font-mono font-semibold">{activeManualCodeHint.example}</span>
                      ). Looking up a code does NOT redeem it.
                    </p>
                    <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                      <input
                        id="bridge-manual-code-input"
                        data-testid="merchant-manual-code-input"
                        type="text"
                        value={manualInput}
                        onChange={(e) => setManualInput(e.target.value)}
                        placeholder={activeManualCodeHint.placeholder}
                        autoCapitalize="characters"
                        autoCorrect="off"
                        spellCheck={false}
                        className="min-h-[48px] flex-1 rounded-xl border border-slate-300 bg-slate-50 px-4 py-2.5 font-mono text-base font-bold uppercase tracking-wider text-slate-900 focus:border-[#143B2E] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#143B2E]/20"
                      />
                      <button
                        type="submit"
                        disabled={lookingUp || !manualInput.trim()}
                        data-testid="merchant-verify-code-btn"
                        className="min-h-[48px] rounded-xl bg-[#143B2E] px-5 py-2.5 text-sm font-bold text-white shadow-xs transition hover:bg-[#1B4D3C] disabled:opacity-50"
                      >
                        {lookingUp ? 'Verifying…' : 'Verify Code'}
                      </button>
                    </div>
                  </form>
                )}

                {lookingUp && (
                  <div
                    role="status"
                    data-testid="merchant-lookup-pending"
                    className="flex flex-col items-center justify-center gap-2.5 rounded-2xl border border-slate-200 bg-white p-5 text-center text-sm font-bold text-[#143B2E] sm:flex-row sm:justify-between"
                  >
                    <span>Verifying reward with server…</span>
                    <button
                      type="button"
                      data-testid="merchant-cancel-lookup-btn"
                      onClick={handleNextCustomer}
                      className="min-h-[38px] rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {lookupError && (
                  <div
                    role="alert"
                    data-testid="merchant-lookup-error"
                    className="rounded-2xl border-2 border-red-300 bg-red-50 p-4 text-sm font-semibold text-red-900"
                  >
                    {lookupError}
                  </div>
                )}

                {/* Authoritative GREEN / AMBER / RED Verification Card */}
                {lookupResult && (
                  <section
                    aria-label="Reward verification status"
                    data-testid="merchant-lookup-result"
                    data-status-tone={lookupResult.tone}
                    data-status-code={lookupResult.statusCode}
                    className={`rounded-3xl border-2 bg-white p-5 shadow-md ${
                      lookupResult.tone === 'green'
                        ? 'border-emerald-500'
                        : lookupResult.tone === 'amber'
                          ? 'border-amber-400'
                          : 'border-red-500'
                    }`}
                  >
                    {/* Accessible Status Header (Icon + Color + Explicit Text) */}
                    <div
                      className={`flex items-start gap-3 rounded-2xl p-3.5 ${
                        lookupResult.tone === 'green'
                          ? 'bg-emerald-50 text-emerald-950'
                          : lookupResult.tone === 'amber'
                            ? 'bg-amber-50 text-amber-950'
                            : 'bg-red-50 text-red-950'
                      }`}
                    >
                      <span
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-base font-extrabold ${
                          lookupResult.tone === 'green'
                            ? 'bg-emerald-600 text-white'
                            : lookupResult.tone === 'amber'
                              ? 'bg-amber-500 text-slate-950'
                              : 'bg-red-600 text-white'
                        }`}
                        aria-hidden="true"
                      >
                        {lookupResult.tone === 'green'
                          ? '✓'
                          : lookupResult.tone === 'amber'
                            ? '!'
                            : '✕'}
                      </span>
                      <div>
                        <p className="text-sm font-extrabold">{lookupResult.headline}</p>
                        <p className="mt-0.5 text-xs leading-relaxed opacity-90">
                          {lookupResult.detail}
                        </p>
                      </div>
                    </div>

                    {/* Reward Details (when found) */}
                    {lookupResult.reward && (
                      <div className="mt-4">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h2 className="font-serif text-xl font-bold text-slate-900">
                            {lookupResult.reward.title}
                          </h2>
                          <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-mono text-xs font-bold text-slate-800">
                            {lookupResult.reward.manualCode}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-slate-600">
                          {lookupResult.reward.merchantName} • {lookupResult.reward.campaignName}
                        </p>
                        {lookupResult.reward.issuedSnapshotTitle && (
                          <p
                            data-testid="merchant-lookup-snapshot-note"
                            className="mt-1 text-[11px] text-slate-500"
                          >
                            Original issued pass wording: {lookupResult.reward.issuedSnapshotTitle}
                          </p>
                        )}

                        <dl className="mt-3 grid grid-cols-2 gap-2.5 rounded-2xl bg-slate-50 p-3 text-xs">
                          <div>
                            <dt className="font-bold uppercase text-slate-500">Min. Purchase</dt>
                            <dd className="mt-0.5 font-bold text-slate-900">
                              {formatCentsUsd(lookupResult.reward.minSpendCents)} pre-discount
                            </dd>
                          </div>
                          <div>
                            <dt className="font-bold uppercase text-slate-500">
                              {lookupResult.reward.isPriceDiscount
                                ? 'Bill Discount'
                                : 'Fulfillment Cost'}
                            </dt>
                            <dd className="mt-0.5 font-bold text-slate-900">
                              {lookupResult.reward.isPriceDiscount
                                ? `${formatCentsUsd(lookupResult.reward.discountCents)} off bill`
                                : `${formatCentsUsd(lookupResult.reward.physicalCogsCents)} item COGS`}
                            </dd>
                          </div>
                        </dl>

                        {lookupResult.reward.priorRedemptionSummary && (
                          <p className="mt-2.5 rounded-xl bg-red-50 px-3 py-2 text-xs font-medium text-red-900">
                            Previously redeemed by{' '}
                            <strong>{lookupResult.reward.priorRedemptionSummary.redeemedByName}</strong>{' '}
                            on{' '}
                            {new Date(
                              lookupResult.reward.priorRedemptionSummary.redeemedAtIso
                            ).toLocaleString()}{' '}
                            (Subtotal:{' '}
                            {formatCentsUsd(lookupResult.reward.priorRedemptionSummary.subtotalCents)}
                            ).
                          </p>
                        )}
                      </div>
                    )}

                    {/* Fast 10–15 Second Checkout Form (ONLY when GREEN & eligible!) */}
                    {lookupResult.canRedeem && lookupResult.reward ? (
                      <form onSubmit={handleConfirmRedemption} className="mt-4 border-t border-slate-200 pt-4">
                        <label
                          htmlFor="bridge-subtotal-input"
                          className="block text-sm font-bold text-slate-900"
                        >
                          Qualifying Pre-Discount Purchase Subtotal ($)
                        </label>
                        <div className="relative mt-1.5">
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-bold text-slate-500"
                          >
                            $
                          </span>
                          <input
                            ref={subtotalInputRef}
                            id="bridge-subtotal-input"
                            data-testid="merchant-subtotal-input"
                            type="text"
                            inputMode="decimal"
                            required
                            value={subtotalInput}
                            onChange={(e) => {
                              setSubtotalInput(e.target.value);
                              setConfirmError(null);
                            }}
                            placeholder={(lookupResult.reward.minSpendCents / 100).toFixed(2)}
                            className="min-h-[52px] w-full rounded-xl border-2 border-slate-300 bg-white pl-9 pr-4 text-xl font-extrabold text-slate-900 focus:border-[#143B2E] focus:outline-none focus:ring-2 focus:ring-[#143B2E]/20"
                          />
                        </div>

                        {/* Live Server-Rule Preview (No Untrusted Discount/COGS Inputs!) */}
                        {parsedSubtotalCents !== null && (
                          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50 px-3.5 py-2.5 text-xs">
                            <span className="font-semibold text-emerald-950">
                              Discount: {formatCentsUsd(derivedDiscountCents)} • Net Paid:{' '}
                              <strong>
                                {previewNetPaidCents !== null
                                  ? formatCentsUsd(previewNetPaidCents)
                                  : '$0.00'}
                              </strong>
                            </span>
                            {!lookupResult.reward.isPriceDiscount && (
                              <span className="font-medium text-emerald-900">
                                Physical COGS: {formatCentsUsd(lookupResult.reward.physicalCogsCents)}
                              </span>
                            )}
                          </div>
                        )}

                        {/* Optional Analytics Fields (Collapsed by Default so Cashiers Never Slow Down) */}
                        <details className="mt-3 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
                          <summary className="cursor-pointer font-bold text-slate-700">
                            Optional Checkout Details (Party Size, New/Returning, POS Ref)
                          </summary>
                          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                            <div>
                              <label className="block font-semibold text-slate-600" htmlFor="party-size">
                                Party Size
                              </label>
                              <input
                                id="party-size"
                                type="number"
                                min={1}
                                max={50}
                                value={partySize}
                                onChange={(e) => {
                                  const parsed = Number.parseInt(e.target.value, 10);
                                  setPartySize(
                                    Number.isFinite(parsed) ? Math.min(50, Math.max(1, parsed)) : 1
                                  );
                                }}
                                className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm font-semibold text-slate-900"
                              />
                            </div>
                            <div>
                              <label className="block font-semibold text-slate-600" htmlFor="customer-type">
                                Customer
                              </label>
                              <select
                                id="customer-type"
                                value={customerType}
                                onChange={(e) =>
                                  setCustomerType(e.target.value as 'unknown' | 'new' | 'returning')
                                }
                                className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-2 text-sm font-semibold text-slate-900"
                              >
                                <option value="unknown">Unknown</option>
                                <option value="new">New</option>
                                <option value="returning">Returning</option>
                              </select>
                            </div>
                            <div>
                              <label className="block font-semibold text-slate-600" htmlFor="pos-ref">
                                POS Receipt #
                              </label>
                              <input
                                id="pos-ref"
                                type="text"
                                maxLength={80}
                                value={posReference}
                                onChange={(e) => setPosReference(e.target.value)}
                                placeholder="Optional"
                                className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900"
                              />
                            </div>
                          </div>
                        </details>

                        {confirmError && (
                          <div
                            role="alert"
                            data-testid="merchant-confirm-error"
                            className="mt-3 rounded-xl border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs font-semibold text-red-900"
                          >
                            {confirmError}
                          </div>
                        )}

                        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                          <button
                            type="submit"
                            disabled={confirming || !subtotalInput.trim()}
                            data-testid="merchant-confirm-redemption-btn"
                            className="min-h-[52px] flex-1 rounded-xl bg-emerald-700 px-5 py-3 text-base font-extrabold text-white shadow-sm transition hover:bg-emerald-800 disabled:opacity-50"
                          >
                            {confirming
                              ? 'Confirming…'
                              : uncertainNetworkError
                                ? 'Retry Confirmation'
                                : 'Confirm Redemption'}
                          </button>
                          <button
                            type="button"
                            onClick={handleNextCustomer}
                            disabled={confirming}
                            className="min-h-[48px] rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : (
                      <div className="mt-4">
                        <button
                          type="button"
                          onClick={handleNextCustomer}
                          className="min-h-[46px] w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-bold text-white hover:bg-slate-800"
                        >
                          Scan or Verify Next Code
                        </button>
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}

            {/* Tab 3: Recent Redemptions */}
            {!receipt && activeTab === 'recent' && (
              <section
                aria-label="Recent redemptions"
                data-testid="merchant-recent-list"
                className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-base font-bold text-slate-900">Recent Redemptions</h2>
                  <button
                    type="button"
                    onClick={fetchRecent}
                    disabled={loadingRecent}
                    className="min-h-[36px] rounded-lg border border-slate-300 px-3 py-1 text-xs font-bold text-slate-700 hover:bg-slate-50"
                  >
                    {loadingRecent ? 'Refreshing…' : 'Refresh'}
                  </button>
                </div>

                {recentError && (
                  <p className="mt-3 rounded-xl bg-red-50 p-3 text-xs font-semibold text-red-900">
                    {recentError}
                  </p>
                )}

                {!loadingRecent && recentItems.length === 0 && !recentError ? (
                  <p className="mt-4 text-center text-sm text-slate-500">
                    No redemptions recorded yet for this location.
                  </p>
                ) : (
                  <ul className="mt-3 divide-y divide-slate-200">
                    {recentItems.map((item) => {
                      const isVoided = item.transactionStatus === 'voided';
                      const isRefunded = item.transactionStatus === 'refunded';
                      const isReversed = isVoided || isRefunded;
                      return (
                        <li key={item.redemptionId} className="py-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-bold text-slate-900">{item.rewardTitle}</span>
                              {item.issuedSnapshotTitle && (
                                <span
                                  data-testid="recent-tx-snapshot-note"
                                  className="block text-[10px] font-normal text-slate-500"
                                >
                                  Original pass wording: {item.issuedSnapshotTitle}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span
                                data-testid={`recent-tx-status-${item.transactionStatus}`}
                                className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide ${
                                  isVoided
                                    ? 'bg-amber-100 text-amber-900'
                                    : isRefunded
                                      ? 'bg-red-100 text-red-900'
                                      : 'bg-emerald-100 text-emerald-900'
                                }`}
                              >
                                {isVoided ? 'Voided' : isRefunded ? 'Refunded' : 'Completed'}
                              </span>
                              <span className="rounded bg-slate-100 px-2 py-0.5 font-mono font-bold text-slate-700">
                                {item.manualCode}
                              </span>
                            </div>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-slate-600">
                            <span className={isReversed ? 'line-through opacity-75' : ''}>
                              Subtotal {formatCentsUsd(item.subtotalCents)} • Net{' '}
                              <strong>{formatCentsUsd(item.netPaidCents)}</strong> •{' '}
                              {item.redeemedByName}
                            </span>
                            <span>{new Date(item.redeemedAtIso).toLocaleTimeString()}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {/* Non-Production Local Sandbox Controls (Hidden Completely in Production) */}
            {localTestAuthEnabled && (
              <details className="mt-6 rounded-2xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950">
                <summary className="cursor-pointer font-bold">
                  Local Development Test Controls (Staff Fixture &amp; Simulated Clock)
                </summary>
                <div className="mt-3 space-y-3">
                  <div>
                    <p className="font-semibold">Switch Synthetic Staff Account:</p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {localActorOptions.map((opt) => (
                        <button
                          key={opt.actorKey}
                          type="button"
                          onClick={() => handleSandboxActorSwitch(opt.actorKey)}
                          className={`min-h-[36px] rounded-lg border px-2.5 py-1.5 text-[11px] font-bold ${
                            currentLocalActorKey === opt.actorKey
                              ? 'border-[#143B2E] bg-[#143B2E] text-white'
                              : 'border-amber-400 bg-white text-amber-950 hover:bg-amber-100'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <p className="font-semibold">Simulated Local Business Clock:</p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {SANDBOX_CLOCK_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => handleSandboxClockSwitch(preset.iso)}
                          className={`min-h-[36px] rounded-lg border px-2.5 py-1.5 text-[11px] font-bold ${
                            (currentSimulatedClockIso ?? '') === preset.iso
                              ? 'border-[#143B2E] bg-[#143B2E] text-white'
                              : 'border-amber-400 bg-white text-amber-950 hover:bg-amber-100'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </details>
            )}
          </>
        )}
      </main>
    </div>
  );
}
