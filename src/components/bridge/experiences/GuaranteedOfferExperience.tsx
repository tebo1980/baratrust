'use client';

import React from 'react';
import type { BridgeExperienceTemplateProps } from './types';

/**
 * Minimal Guaranteed Offer presentation template (preferred first merchant pilot format).
 *
 * Driven 100% by merchant CSS custom properties (`--bridge-primary`, `--bridge-accent`,
 * `--bridge-surface`, `--bridge-ink`) — zero chance/randomization mechanics.
 */
export function GuaranteedOfferExperience({
  config,
  phase,
  onActivateAnimated,
  onActivateInstant,
}: BridgeExperienceTemplateProps) {
  const primaryOffer = config.campaign.rewards[0];
  const isBusy = phase === 'activating';

  return (
    <div
      className="rounded-3xl border p-6 shadow-sm sm:p-8"
      style={{
        backgroundColor: '#FFFFFF',
        borderColor: 'rgba(15, 23, 42, 0.14)',
        color: 'var(--bridge-ink)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="inline-flex items-center rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wider"
          style={{
            backgroundColor: 'var(--bridge-primary)',
            color: '#FFFFFF',
          }}
        >
          {primaryOffer?.badgeLabel ?? 'Guaranteed Offer'}
        </span>
        <span className="text-xs font-semibold opacity-75">
          No Randomization • Guaranteed Pass
        </span>
      </div>

      {/* Merchant-branded graphic pass preview */}
      <div
        className="mt-5 rounded-2xl border-2 border-dashed p-5 text-center"
        style={{
          borderColor: 'var(--bridge-accent)',
          backgroundColor: 'var(--bridge-surface)',
        }}
      >
        <div
          className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl font-serif text-xl font-bold shadow-xs"
          style={{
            backgroundColor: 'var(--bridge-primary)',
            color: '#FFFFFF',
          }}
          aria-hidden="true"
        >
          {config.merchant.logoText}
        </div>
        <p
          className="mt-3 font-serif text-xl font-bold sm:text-2xl"
          style={{ color: 'var(--bridge-primary)' }}
        >
          {primaryOffer?.title}
        </p>
        <p className="mx-auto mt-1.5 max-w-md text-sm opacity-85">
          {primaryOffer?.subtitle}
        </p>
        <p className="mt-3 text-xs font-semibold opacity-75">
          {config.campaign.windowSummaryLabel} • {config.location.name} ({config.location.cityState})
        </p>
      </div>

      <div className="mt-6 flex flex-col gap-2.5">
        <button
          type="button"
          onClick={onActivateAnimated}
          disabled={isBusy}
          className="min-h-[48px] w-full rounded-xl px-5 py-3 text-base font-bold text-white shadow-sm transition hover:opacity-95 disabled:opacity-60"
          style={{ backgroundColor: 'var(--bridge-primary)' }}
        >
          {isBusy ? 'Preparing Your Preview Pass…' : config.campaign.ctaLabel}
        </button>

        <button
          type="button"
          onClick={onActivateInstant}
          disabled={isBusy}
          className="min-h-[44px] w-full rounded-xl border px-4 py-2.5 text-sm font-semibold transition hover:bg-black/5 disabled:opacity-60"
          style={{
            borderColor: 'rgba(15, 23, 42, 0.2)',
            color: 'var(--bridge-ink)',
          }}
        >
          Instant Unlock (No Animation)
        </button>
      </div>
    </div>
  );
}
