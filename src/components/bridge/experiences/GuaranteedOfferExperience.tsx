'use client';

import React from 'react';
import { formatCentsUsd } from '@/lib/bridge/campaign-config';
import type { BridgeExperienceTemplateProps } from './types';

/**
 * Simplified Guaranteed Digital Offer template (preferred first merchant pilot format).
 *
 * Displays the offer and key eligibility clearly with ONE primary claim action and
 * immediately displays the resulting Digital Reward Ticket upon claiming.
 */
export function GuaranteedOfferExperience({
  config,
  phase,
  onActivateInstant,
}: BridgeExperienceTemplateProps) {
  const primaryOffer = config.campaign.rewards[0];
  const isBusy = phase === 'activating';

  return (
    <div
      className="rounded-3xl border p-6 shadow-sm sm:p-7"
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
          Guaranteed Offer • No Guessing
        </span>
      </div>

      {/* Merchant-branded offer card */}
      <div
        className="mt-4 rounded-2xl border-2 border-dashed p-5 text-center"
        style={{
          borderColor: 'var(--bridge-accent)',
          backgroundColor: 'var(--bridge-surface)',
        }}
      >
        <div
          className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl font-serif text-lg font-bold shadow-xs"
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
        <p className="mt-3 text-xs font-semibold opacity-80">
          {primaryOffer && primaryOffer.minSpendCents > 0
            ? `Min. ${formatCentsUsd(primaryOffer.minSpendCents)} pre-discount • `
            : ''}
          {config.campaign.windowSummaryLabel}
        </p>
      </div>

      {/* Single primary claim action */}
      <div className="mt-5">
        <button
          type="button"
          onClick={onActivateInstant}
          disabled={isBusy}
          data-testid="bridge-claim-offer-btn"
          className="min-h-[50px] w-full rounded-xl px-5 py-3 text-base font-bold text-white shadow-sm transition hover:opacity-95 disabled:opacity-60"
          style={{ backgroundColor: 'var(--bridge-primary)' }}
        >
          {isBusy ? 'Preparing Your Pass…' : config.campaign.ctaLabel}
        </button>
      </div>
    </div>
  );
}
