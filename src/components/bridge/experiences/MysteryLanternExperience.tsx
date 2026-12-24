'use client';

import React from 'react';
import { LanternArtwork } from '@/components/bridge/LanternArtwork';
import type { BridgeExperienceTemplateProps } from './types';

/**
 * Reusable Mystery Lantern template adapter.
 * Reuses the approved `LanternArtwork` visual component verbatim without modifying it.
 */
export function MysteryLanternExperience({
  config,
  phase,
  reducedMotion,
  audioEnabled,
  onToggleAudio,
  onActivateAnimated,
  onActivateInstant,
}: BridgeExperienceTemplateProps) {
  const isBusy = phase === 'activating';
  const lanternPhase = phase === 'activating' ? 'illuminating' : phase === 'revealed' ? 'revealed' : 'idle';

  return (
    <div
      className="rounded-3xl border p-6 shadow-md sm:p-8"
      style={{
        backgroundColor: 'var(--bridge-surface)',
        borderColor: 'rgba(245, 158, 11, 0.28)',
        color: 'var(--bridge-ink)',
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold opacity-85">
          {config.campaign.windowSummaryLabel}
        </span>
        <button
          type="button"
          onClick={onToggleAudio}
          aria-pressed={audioEnabled}
          className="min-h-[36px] rounded-full border px-3 py-1 text-xs font-semibold transition"
          style={{
            borderColor: 'rgba(248, 250, 252, 0.25)',
            color: 'var(--bridge-ink)',
          }}
        >
          {audioEnabled ? 'Audio: On' : 'Audio: Off'}
        </button>
      </div>

      <div className="my-4 flex flex-col items-center justify-center">
        <button
          type="button"
          onClick={onActivateAnimated}
          disabled={isBusy}
          aria-label={config.campaign.ctaLabel}
          className="group relative flex items-center justify-center rounded-full p-2 focus:outline-none focus:ring-2 focus:ring-amber-400"
        >
          <LanternArtwork
            phase={lanternPhase}
            reducedMotion={reducedMotion}
          />
        </button>
        <p className="mt-2 text-xs font-medium opacity-80">
          {isBusy ? 'Illuminating evening lantern…' : 'Tap the lantern or button below'}
        </p>
      </div>

      <div className="mt-4 flex flex-col gap-2.5">
        <button
          type="button"
          onClick={onActivateAnimated}
          disabled={isBusy}
          className="min-h-[48px] w-full rounded-xl px-5 py-3 text-base font-bold text-slate-950 shadow-sm transition hover:opacity-95 disabled:opacity-60"
          style={{ backgroundColor: 'var(--bridge-accent)' }}
        >
          {isBusy ? 'Illuminating…' : config.campaign.ctaLabel}
        </button>

        <button
          type="button"
          onClick={onActivateInstant}
          disabled={isBusy}
          className="min-h-[44px] w-full rounded-xl border px-4 py-2.5 text-sm font-semibold transition hover:bg-white/5 disabled:opacity-60"
          style={{
            borderColor: 'rgba(248, 250, 252, 0.25)',
            color: 'var(--bridge-ink)',
          }}
        >
          Instant Reveal (No Animation)
        </button>
      </div>
    </div>
  );
}
