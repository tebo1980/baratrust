'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  LANTERN_LANE_PUBLIC_DEMO,
} from '@/lib/bridge/public-demo-config';
import {
  loadPersistedPublicDemoTicket,
  markPersistedPublicDemoRedeemed,
  resolvePublicDemoRewardById,
} from '@/lib/bridge/public-demo-storage';
import { trackBridgeAnalyticsEvent } from '@/lib/analytics';

interface Props {
  demoReference: string;
  rewardIdHint?: string | null;
  codeHint?: string | null;
}

/**
 * Fictional public merchant verification experience (`/bridge/demo/verify/[demoReference]`).
 *
 * Strictly isolated from real merchant operations:
 * - Zero database writes, zero merchant authentication, zero real transactions
 * - Public demo codes (`BTDEMO-*`) are rejected by the real `/merchant/redeem` console
 * - Lets prospective business owners experience how an employee verifies & redeems a reward
 */
export default function PublicDemoVerifyClient({
  demoReference,
  rewardIdHint,
  codeHint,
}: Props) {
  const isValidDemoRef = /^BTDEMO-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/i.test(
    demoReference
  );

  const [rewardId, setRewardId] = useState<string>(
    rewardIdHint || LANTERN_LANE_PUBLIC_DEMO.rewards[0].id
  );
  const [displayCode, setDisplayCode] = useState<string>(codeHint || demoReference.toUpperCase());
  const [status, setStatus] = useState<'available' | 'redeemed'>('available');
  const [subtotalInput, setSubtotalInput] = useState('44.00');
  const [redeemedSubtotal, setRedeemedSubtotal] = useState<number | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const merchantViewTrackedRef = useRef(false);

  useEffect(() => {
    if (!merchantViewTrackedRef.current) {
      merchantViewTrackedRef.current = true;
      trackBridgeAnalyticsEvent('bridge_merchant_demo_viewed', 'bridge_demo_verify', {
        dedupeKey: `merchant_demo_view:${demoReference.toUpperCase()}`,
      });
    }

    const { ticket } = loadPersistedPublicDemoTicket();
    if (ticket && ticket.demoReference.toUpperCase() === demoReference.toUpperCase()) {
      setRewardId(ticket.rewardId);
      setDisplayCode(ticket.code);
      if (ticket.status === 'redeemed') {
        setStatus('redeemed');
        setRedeemedSubtotal(
          ticket.simulatedSubtotalCents !== null ? ticket.simulatedSubtotalCents / 100 : 44
        );
      }
    }
  }, [demoReference]);

  const reward = resolvePublicDemoRewardById(rewardId);

  const handleSimulateRedemption = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    const cleaned = subtotalInput.replace(/[$,\s]/g, '');
    const amount = Number.parseFloat(cleaned);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 5000) {
      setValidationError('Enter a sample purchase subtotal (for example, 44.00).');
      return;
    }
    if (amount < reward.minimumSpend) {
      setValidationError(
        `Sample purchase must be at least $${reward.minimumSpend.toFixed(2)} pre-discount for this fictional reward.`
      );
      return;
    }

    const cents = Math.round(amount * 100);
    markPersistedPublicDemoRedeemed(demoReference, cents);
    setRedeemedSubtotal(amount);
    setStatus('redeemed');
  };

  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-[#F7F5EE] text-slate-900">
      {/* Mandatory Fictional Disclosure Banner */}
      <div
        role="banner"
        className="border-b border-amber-400/50 bg-[#143B2E] px-4 py-3 text-white"
      >
        <div className="mx-auto flex max-w-xl flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
              Demonstration Only — No Real Reward or Transaction
            </p>
            <p className="text-base font-bold text-white">
              Simulated Cashier Verification ({LANTERN_LANE_PUBLIC_DEMO.businessName})
            </p>
          </div>
          <Link
            href="/bridge/demo"
            className="inline-flex min-h-[36px] items-center rounded-full border border-white/25 bg-white/10 px-3 py-1 text-xs font-bold text-white hover:bg-white/20"
          >
            &larr; Back to Customer Pass
          </Link>
        </div>
      </div>

      <main className="mx-auto max-w-xl px-4 pb-12 pt-5 sm:px-6">
        {!isValidDemoRef ? (
          <section className="rounded-3xl border-2 border-red-400 bg-white p-6 text-center shadow-sm">
            <h1 className="text-xl font-bold" style={{ color: '#991B1B' }}>
              Unrecognized Demonstration Reference
            </h1>
            <p className="mt-2 text-sm text-slate-600">
              Open the interactive Mystery Lantern demo to generate a fresh fictional QR ticket.
            </p>
            <Link
              href="/bridge/demo"
              className="mt-4 inline-flex min-h-[44px] items-center rounded-xl bg-[#143B2E] px-5 py-2.5 text-sm font-bold text-white"
            >
              Open Interactive Demo
            </Link>
          </section>
        ) : (
          <section
            data-testid="public-demo-verify-card"
            className={`rounded-3xl border-2 bg-white p-5 shadow-md sm:p-6 ${
              status === 'redeemed' ? 'border-emerald-500' : 'border-[#143B2E]'
            }`}
          >
            <div
              className={`flex items-start gap-3 rounded-2xl p-3.5 ${
                status === 'redeemed'
                  ? 'bg-emerald-50 text-emerald-950'
                  : 'bg-emerald-50 text-emerald-950'
              }`}
            >
              <span
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-base font-extrabold text-white"
                aria-hidden="true"
              >
                ✓
              </span>
              <div>
                <h1
                  className="text-base font-extrabold"
                  style={{ color: '#065F46' }}
                >
                  {status === 'redeemed'
                    ? 'Simulated Redemption Complete!'
                    : 'Fictional Reward Recognized — Valid (Demo)'}
                </h1>
                <p className="mt-0.5 text-xs text-emerald-900">
                  {status === 'redeemed'
                    ? 'In a live merchant campaign, this single-use pass is locked immediately so screenshots cannot be reused.'
                    : 'This is how a cashier sees a customer’s QR ticket in ~10 seconds on any phone or tablet.'}
                </p>
              </div>
            </div>

            <div className="mt-4">
              <p className="text-xs font-bold uppercase tracking-wider text-slate-500">
                {LANTERN_LANE_PUBLIC_DEMO.businessName} • {LANTERN_LANE_PUBLIC_DEMO.campaignName}
              </p>
              <h2 className="mt-1 font-serif text-2xl font-bold text-slate-900">{reward.title}</h2>
              <p className="mt-1 text-sm text-slate-600">{reward.subtitle}</p>

              <dl className="mt-3.5 grid grid-cols-2 gap-2.5 rounded-2xl bg-slate-50 p-3.5 text-xs">
                <div>
                  <dt className="font-bold uppercase text-slate-500">Demo Code</dt>
                  <dd className="mt-0.5 font-mono font-bold text-slate-900">{displayCode}</dd>
                </div>
                <div>
                  <dt className="font-bold uppercase text-slate-500">Min. Purchase</dt>
                  <dd className="mt-0.5 font-bold text-slate-900">
                    ${reward.minimumSpend.toFixed(2)} pre-discount
                  </dd>
                </div>
              </dl>
            </div>

            {status === 'available' ? (
              <form onSubmit={handleSimulateRedemption} className="mt-5 border-t border-slate-200 pt-4">
                <label
                  htmlFor="demo-subtotal"
                  className="block text-sm font-bold text-slate-900"
                >
                  Enter Sample Pre-Discount Purchase Subtotal ($)
                </label>
                <div className="relative mt-1.5">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-bold text-slate-500"
                  >
                    $
                  </span>
                  <input
                    id="demo-subtotal"
                    data-testid="public-demo-subtotal-input"
                    type="text"
                    inputMode="decimal"
                    value={subtotalInput}
                    onChange={(e) => setSubtotalInput(e.target.value)}
                    className="min-h-[50px] w-full rounded-xl border-2 border-slate-300 bg-white pl-9 pr-4 text-xl font-extrabold text-slate-900 focus:border-[#143B2E] focus:outline-none"
                  />
                </div>

                {validationError && (
                  <p className="mt-2 rounded-xl bg-red-50 px-3 py-2 text-xs font-semibold text-red-900">
                    {validationError}
                  </p>
                )}

                <button
                  type="submit"
                  data-testid="public-demo-simulate-redeem-btn"
                  className="mt-4 min-h-[50px] w-full rounded-xl bg-[#143B2E] px-5 py-3 text-base font-extrabold text-white shadow-sm hover:bg-[#1B4D3C]"
                >
                  Simulate Merchant Redemption (Demo)
                </button>
              </form>
            ) : (
              <div
                data-testid="public-demo-redeemed-summary"
                className="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-950"
              >
                <p className="font-bold">
                  Simulated Transaction Recorded: ${(redeemedSubtotal ?? 44).toFixed(2)} qualifying
                  pre-discount purchase (Fictional Only).
                </p>
                <p className="mt-1 leading-relaxed text-emerald-900">
                  Return to your customer pass tab to see its status updated to{' '}
                  <strong>Simulated Redeemed</strong>. In a real merchant campaign, this status
                  synchronizes across devices via BaraTrust’s server database.
                </p>
                <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                  <Link
                    href="/bridge/demo"
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1B4D3C]"
                  >
                    Return to Customer Pass
                  </Link>
                  <Link
                    href="/contact?interest=bridge"
                    onClick={() =>
                      trackBridgeAnalyticsEvent('bridge_interest_cta_clicked', 'bridge_demo_verify', {
                        dedupeKey: `merchant_demo_interest:${demoReference.toUpperCase()}`,
                      })
                    }
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-[#143B2E] bg-white px-4 py-2 text-xs font-bold text-[#143B2E] hover:bg-emerald-50"
                  >
                    Register Your Interest
                  </Link>
                </div>
                <p className="mt-3 text-center">
                  <Link
                    href="/bridge"
                    className="font-semibold text-[#143B2E] underline underline-offset-4 hover:text-emerald-800"
                  >
                    Learn About BaraTrust Bridge
                  </Link>
                </p>
              </div>
            )}

            <p className="mt-5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-[11px] leading-relaxed text-amber-950">
              <strong>Demonstration Only — No Real Reward or Transaction.</strong> This public
              preview is completely isolated from real merchant accounts, financial ledgers, and
              production reward systems.
            </p>
          </section>
        )}
      </main>
    </div>
  );
}
