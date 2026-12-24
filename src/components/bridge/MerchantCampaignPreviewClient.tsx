'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  formatCentsUsd,
  type BridgeMerchantCampaignConfig,
} from '@/lib/bridge/campaign-config';
import { BridgeExperienceRenderer } from '@/components/bridge/experiences/registry';
import type { BridgeExperiencePhase } from '@/components/bridge/experiences/types';
import {
  playLanternAwakenChime,
  playRewardRevealChime,
} from '@/lib/bridge/sound-engine';

interface Props {
  config: BridgeMerchantCampaignConfig;
  availableSyntheticMerchants: ReadonlyArray<{
    merchantSlug: string;
    campaignSlug: string;
    businessName: string;
    template: string;
  }>;
}

/**
 * Configuration-driven synthetic merchant campaign preview shell (`/play/[merchant]`).
 *
 * Strictly local preview only:
 * - Zero database writes
 * - Zero real code issuance (preview codes clearly marked `-PREVIEW`)
 * - Zero external analytics calls
 * - Visually driven 100% by merchant configuration CSS variables
 */
export default function MerchantCampaignPreviewClient({
  config,
  availableSyntheticMerchants,
}: Props) {
  const [phase, setPhase] = useState<BridgeExperiencePhase>('idle');
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [previewRewardIndex, setPreviewRewardIndex] = useState<number>(0);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
  }, []);

  const isDarkSurface = config.campaign.experienceTemplate === 'mystery-lantern';
  const activeReward = config.campaign.rewards[previewRewardIndex] ?? config.campaign.rewards[0];
  const samplePreviewCode = `${activeReward.codePrefix}-PREV-0001-DEMO`;

  const triggerReveal = (instant: boolean) => {
    setPreviewRewardIndex(0);
    if (instant || reducedMotion) {
      setPhase('revealed');
      playRewardRevealChime(audioEnabled);
      return;
    }
    setPhase('activating');
    playLanternAwakenChime(audioEnabled);
    window.setTimeout(() => {
      setPhase('revealed');
      playRewardRevealChime(audioEnabled);
    }, 850);
  };

  return (
    <div
      className="min-h-screen w-full overflow-x-hidden"
      style={
        {
          '--bridge-primary': config.merchant.colors.primary,
          '--bridge-accent': config.merchant.colors.accent,
          '--bridge-surface': config.merchant.colors.surface,
          '--bridge-ink': config.merchant.colors.ink,
          backgroundColor: isDarkSurface ? '#0B1120' : config.merchant.colors.surface,
          color: config.merchant.colors.ink,
        } as React.CSSProperties
      }
    >
      {/* Mandatory Non-Redeemable Fictional Preview Bar */}
      <div
        role="banner"
        className="border-b px-4 py-2.5"
        style={{
          backgroundColor: isDarkSurface ? '#060A14' : '#FFFFFF',
          borderColor: isDarkSurface ? 'rgba(248,250,252,0.12)' : 'rgba(15,23,42,0.12)',
          color: isDarkSurface ? '#F8FAFC' : config.merchant.colors.ink,
        }}
      >
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex rounded-full px-2.5 py-0.5 font-bold"
              style={{
                backgroundColor: 'var(--bridge-accent)',
                color: '#111827',
              }}
            >
              Fictional Local Preview • Non-Redeemable • No Cash Value
            </span>
            <span className="font-medium opacity-80">
              Template: <code>{config.campaign.experienceTemplate}</code>
            </span>
          </div>

          <nav aria-label="Switch synthetic merchant previews" className="flex flex-wrap gap-1.5">
            {availableSyntheticMerchants.map((m) => {
              const current = m.merchantSlug === config.merchant.slug;
              return (
                <Link
                  key={m.merchantSlug}
                  href={`/play/${m.merchantSlug}/${m.campaignSlug}`}
                  className="rounded-lg border px-2.5 py-1 text-xs font-semibold transition"
                  style={{
                    backgroundColor: current ? 'var(--bridge-primary)' : isDarkSurface ? 'rgba(255,255,255,0.06)' : '#FFFFFF',
                    color: current ? '#FFFFFF' : isDarkSurface ? '#F8FAFC' : config.merchant.colors.ink,
                    borderColor: current
                      ? 'var(--bridge-primary)'
                      : isDarkSurface
                        ? 'rgba(248,250,252,0.22)'
                        : 'rgba(15,23,42,0.22)',
                  }}
                >
                  {m.businessName.split(' ')[0]}
                </Link>
              );
            })}
          </nav>
        </div>
      </div>

      <main className="mx-auto max-w-xl px-4 py-6 sm:px-6 sm:py-10">
        {/* Merchant Identity Header */}
        <div className="text-center">
          <div
            className="mx-auto inline-flex items-center gap-3 rounded-2xl border px-4 py-2"
            style={{
              backgroundColor: isDarkSurface ? 'rgba(255,255,255,0.06)' : '#FFFFFF',
              borderColor: isDarkSurface ? 'rgba(248,250,252,0.16)' : 'rgba(15,23,42,0.12)',
            }}
          >
            <span
              className="flex h-9 w-9 items-center justify-center rounded-xl font-serif text-sm font-bold text-white"
              style={{ backgroundColor: 'var(--bridge-primary)' }}
              aria-hidden="true"
            >
              {config.merchant.logoText}
            </span>
            <div className="text-left">
              <p className="text-sm font-bold leading-tight">{config.merchant.businessName}</p>
              <p className="text-xs opacity-75">{config.merchant.tagline}</p>
            </div>
          </div>

          <div className="mt-4">
            <span
              className="inline-flex rounded-full px-3 py-1 text-xs font-semibold"
              style={{
                backgroundColor: isDarkSurface ? 'rgba(245,158,11,0.18)' : 'rgba(15,23,42,0.08)',
                color: isDarkSurface ? '#FCD34D' : 'var(--bridge-primary)',
              }}
            >
              {config.campaign.windowSummaryLabel}
            </span>
          </div>

          <h1
            className="mt-3 font-serif text-3xl font-bold tracking-tight sm:text-4xl"
            style={{ color: isDarkSurface ? '#FFFFFF' : config.merchant.colors.primary }}
          >
            {config.campaign.headline}
          </h1>
          <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed opacity-85">
            {config.campaign.subheadline}
          </p>
        </div>

        {/* Pluggable Experience OR Preview Reward Pass */}
        <div className="mt-6">
          {phase !== 'revealed' ? (
            <BridgeExperienceRenderer
              config={config}
              phase={phase}
              reducedMotion={reducedMotion}
              audioEnabled={audioEnabled}
              onToggleAudio={() => setAudioEnabled((prev) => !prev)}
              onActivateAnimated={() => triggerReveal(false)}
              onActivateInstant={() => triggerReveal(true)}
            />
          ) : (
            <section
              aria-label="Fictional preview reward pass"
              className="rounded-3xl border bg-white p-6 text-slate-900 shadow-lg sm:p-7"
              style={{ borderColor: 'var(--bridge-accent)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <span
                  className="inline-flex rounded-full px-3 py-1 text-xs font-bold text-white"
                  style={{ backgroundColor: 'var(--bridge-primary)' }}
                >
                  Fictional Preview Pass
                </span>
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-950">
                  Non-Redeemable • No Cash Value
                </span>
              </div>

              <h2
                className="mt-4 font-serif text-2xl font-bold"
                style={{ color: 'var(--bridge-primary)' }}
              >
                {activeReward.title}
              </h2>
              <p className="mt-1.5 text-sm text-slate-600">{activeReward.subtitle}</p>

              <div className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-4 text-center">
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  Sample Preview Identifier (Not Redeemable)
                </p>
                <p className="mt-1 font-mono text-xl font-bold tracking-wider text-slate-900">
                  {samplePreviewCode}
                </p>
              </div>

              <dl className="mt-4 grid grid-cols-1 gap-3 rounded-xl bg-slate-50 p-3.5 text-xs sm:grid-cols-2">
                <div>
                  <dt className="font-bold uppercase text-slate-500">Minimum Purchase</dt>
                  <dd className="mt-0.5 font-semibold text-slate-900">
                    {formatCentsUsd(activeReward.minSpendCents)} pre-discount
                  </dd>
                </div>
                <div>
                  <dt className="font-bold uppercase text-slate-500">Eligible Window</dt>
                  <dd className="mt-0.5 font-semibold text-slate-900">
                    {config.campaign.windowSummaryLabel}
                  </dd>
                </div>
                <div>
                  <dt className="font-bold uppercase text-slate-500">Location &amp; Timezone</dt>
                  <dd className="mt-0.5 font-semibold text-slate-900">
                    {config.location.name} ({config.location.businessTimezone})
                  </dd>
                </div>
                <div>
                  <dt className="font-bold uppercase text-slate-500">Inventory Cap</dt>
                  <dd className="mt-0.5 font-semibold text-slate-900">
                    {activeReward.maxInventory} max passes
                  </dd>
                </div>
              </dl>

              <ul className="mt-4 space-y-1 text-xs text-slate-600">
                {activeReward.terms.map((t) => (
                  <li key={t}>• {t}</li>
                ))}
              </ul>

              <div className="mt-5 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setPhase('idle')}
                  className="min-h-[42px] rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-800 hover:bg-slate-50"
                >
                  Reset Preview
                </button>
                <Link
                  href="/bridge"
                  className="inline-flex min-h-[42px] items-center rounded-xl px-4 py-2 text-xs font-bold text-white"
                  style={{ backgroundColor: 'var(--bridge-primary)' }}
                >
                  Learn About BaraTrust Bridge →
                </Link>
              </div>
            </section>
          )}
        </div>

        {/* Footer Disclosure */}
        <footer className="mt-6 rounded-2xl border p-4 text-xs leading-relaxed opacity-80" style={{ borderColor: isDarkSurface ? 'rgba(248,250,252,0.14)' : 'rgba(15,23,42,0.12)' }}>
          <strong>Phase 3B Synthetic Multi-Merchant Preview:</strong> {config.merchant.businessName}{' '}
          ({config.merchant.industryLabel}) is a fictional local demonstration merchant rendered
          from configuration only. No real rewards, database writes, or customer data collection
          occur on this preview route.
        </footer>
      </main>
    </div>
  );
}
