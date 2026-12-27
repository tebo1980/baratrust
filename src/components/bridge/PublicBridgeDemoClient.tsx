'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  computeDemoWednesdayExpiryLabel,
  generatePublicDemoCode,
  LANTERN_LANE_PUBLIC_DEMO,
  PUBLIC_DEMO_DISCLOSURE,
  selectWeightedPublicDemoReward,
  type PublicDemoReward,
} from '@/lib/bridge/public-demo-config';
import {
  clearPersistedPublicDemoTicket,
  evaluatePublicDemoCooldown,
  generatePublicDemoReference,
  loadPersistedPublicDemoTicket,
  resolvePublicDemoRewardById,
  savePersistedPublicDemoTicket,
  type PersistedPublicDemoTicket,
  type PublicDemoSimulatedLoyalty,
} from '@/lib/bridge/public-demo-storage';
import { copyTextToClipboard } from '@/lib/bridge/client-safety';
import { formatCountdownMmSs } from '@/lib/bridge/cooldown';
import { buildPublicDemoVerifyUrl, generateLocalQrDataUrl } from '@/lib/bridge/qr';
import {
  playLanternAwakenChime,
  playRewardRevealChime,
} from '@/lib/bridge/sound-engine';
import {
  LanternArtwork,
  LanternLaneMark,
  type LanternRevealPhase,
} from '@/components/bridge/LanternArtwork';
import { trackBridgeAnalyticsEvent } from '@/lib/analytics';
import '@/app/bridge/bridge.css';

const ILLUMINATION_DURATION_MS = 1450;

interface ActivePublicDemoResult {
  demoReference: string;
  reward: PublicDemoReward;
  code: string;
  expiryLabel: string;
  issuedAtIso: string;
  expiresAtIso: string;
  status: 'issued' | 'redeemed';
  redeemedAtIso: string | null;
  loyaltyChoice: PublicDemoSimulatedLoyalty;
  loyaltyAlias: string | null;
}

/**
 * Self-contained public customer demonstration for BaraTrust Bridge (`/bridge/demo`).
 *
 * Phase 3C enhancements (isolated development worktree):
 * - Persists fictional demo reward + 5-minute cooldown in local browser storage so
 *   reopening/refreshing restores the same reward, QR code, status & countdown.
 * - Renders a real locally generated Demonstration QR code pointing to
 *   `/bridge/demo/verify/[demoReference]` plus a single-device "See the Merchant Experience" button.
 * - Preserves exact post-reveal order:
 *   1. Fictional Reward Ticket -> 2. Consultation CTA -> 3. Optional Simulated Loyalty -> 4. Disclosures.
 * - Strictly public-only: zero merchant administration, zero database writes, zero PII inputs.
 */
export default function PublicBridgeDemoClient() {
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  const [isReplayMode, setIsReplayMode] = useState(false);
  const [result, setResult] = useState<ActivePublicDemoResult | null>(null);
  const [restoredFromStorage, setRestoredFromStorage] = useState(false);
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const [demoQrDataUrl, setDemoQrDataUrl] = useState<string | null>(null);
  const [remainingCooldownSec, setRemainingCooldownSec] = useState<number>(0);
  const [selectedPreset, setSelectedPreset] = useState<string>(
    LANTERN_LANE_PUBLIC_DEMO.simulatedLoyalty.guestPresets[0]
  );
  const [copiedCode, setCopiedCode] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const timerRef = useRef<number | null>(null);
  const rewardHeadingRef = useRef<HTMLHeadingElement>(null);
  const demoCompletedForRevealRef = useRef(false);
  const interestCtaTrackedRef = useRef(false);
  const demoLaunchTrackedRef = useRef(false);
  const launchCycleRef = useRef(1);

  const hydrateFromStorage = useCallback(() => {
    const { ticket, storageAvailable } = loadPersistedPublicDemoTicket();
    setStorageUnavailable(!storageAvailable);
    if (!ticket) return;

    const reward = resolvePublicDemoRewardById(ticket.rewardId);
    setResult({
      demoReference: ticket.demoReference,
      reward,
      code: ticket.code,
      expiryLabel: ticket.expiryLabel,
      issuedAtIso: ticket.issuedAtIso,
      expiresAtIso: ticket.expiresAtIso,
      status: ticket.status,
      redeemedAtIso: ticket.redeemedAtIso,
      loyaltyChoice: ticket.loyaltyChoice,
      loyaltyAlias: ticket.loyaltyAlias,
    });
    setRestoredFromStorage(true);
    const evalRes = evaluatePublicDemoCooldown(ticket);
    setRemainingCooldownSec(evalRes.remainingCooldownSeconds);
  }, []);

  useEffect(() => {
    hydrateFromStorage();

    if (!demoLaunchTrackedRef.current) {
      demoLaunchTrackedRef.current = true;
      trackBridgeAnalyticsEvent('bridge_demo_started', 'bridge_demo', {
        dedupeKey: 'bridge_demo_launch_1',
      });
    }

    // Sync simulated redemption status if user opens `/bridge/demo/verify/...` in another tab
    const onStorage = () => hydrateFromStorage();
    const onFocus = () => hydrateFromStorage();
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocus);
    };
  }, [hydrateFromStorage]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  // Generate local scannable Demonstration QR whenever result changes
  useEffect(() => {
    if (!result) {
      setDemoQrDataUrl(null);
      return;
    }
    let cancelled = false;
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://www.baratrust.com';
    const baseUrl = buildPublicDemoVerifyUrl(origin, result.demoReference);
    const qrTarget = `${baseUrl}?r=${encodeURIComponent(result.reward.id)}&c=${encodeURIComponent(result.code)}`;

    generateLocalQrDataUrl(qrTarget, { width: 280 })
      .then((url: string) => {
        if (!cancelled) setDemoQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setDemoQrDataUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [result]);

  // Live 1-second countdown for the 5-minute public demonstration cooldown
  useEffect(() => {
    if (!result) {
      setRemainingCooldownSec(0);
      return;
    }
    const tick = () => {
      const persisted: PersistedPublicDemoTicket = {
        demoReference: result.demoReference,
        rewardId: result.reward.id,
        code: result.code,
        expiryLabel: result.expiryLabel,
        issuedAtIso: result.issuedAtIso,
        expiresAtIso: result.expiresAtIso,
        status: result.status,
        redeemedAtIso: result.redeemedAtIso,
        simulatedSubtotalCents: null,
        loyaltyChoice: result.loyaltyChoice,
        loyaltyAlias: result.loyaltyAlias,
      };
      const evalRes = evaluatePublicDemoCooldown(persisted);
      setRemainingCooldownSec(evalRes.remainingCooldownSeconds);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [result]);

  const focusRewardHeading = useCallback(() => {
    window.setTimeout(() => {
      rewardHeadingRef.current?.focus({ preventScroll: false });
    }, 80);
  }, []);

  const revealFictionalReward = useCallback(
    (excludeId?: string) => {
      const reward = selectWeightedPublicDemoReward(Math.random, excludeId);
      const code = generatePublicDemoCode();
      const demoReference = generatePublicDemoReference();
      const expiryLabel = computeDemoWednesdayExpiryLabel();
      const now = new Date();
      const issuedAtIso = now.toISOString();
      const expiresAtIso = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

      demoCompletedForRevealRef.current = false;
      interestCtaTrackedRef.current = false;
      setRestoredFromStorage(false);

      const nextResult: ActivePublicDemoResult = {
        demoReference,
        reward,
        code,
        expiryLabel,
        issuedAtIso,
        expiresAtIso,
        status: 'issued',
        redeemedAtIso: null,
        loyaltyChoice: 'pending',
        loyaltyAlias: null,
      };

      const saved = savePersistedPublicDemoTicket({
        demoReference,
        rewardId: reward.id,
        code,
        expiryLabel,
        issuedAtIso,
        expiresAtIso,
        status: 'issued',
        redeemedAtIso: null,
        simulatedSubtotalCents: null,
        loyaltyChoice: 'pending',
        loyaltyAlias: null,
      });
      if (!saved) {
        setStorageUnavailable(true);
      }

      setResult(nextResult);
      setCopiedCode(false);
      playRewardRevealChime(soundEnabled);
      trackBridgeAnalyticsEvent('bridge_reward_revealed', 'bridge_demo', {
        dedupeKey: `reveal:${demoReference}`,
      });
      setLiveAnnouncement(
        `Fictional demonstration reward revealed: ${reward.title}. Demo code ${code}. Fictional demonstration, no cash value.`
      );
      focusRewardHeading();
    },
    [focusRewardHeading, soundEnabled]
  );

  const handleAnimatedReveal = useCallback(() => {
    if (isAnimating || result) return;
    setIsReplayMode(false);
    trackBridgeAnalyticsEvent('bridge_demo_started', 'bridge_demo', {
      dedupeKey: `bridge_demo_launch_${launchCycleRef.current}`,
    });

    if (prefersReducedMotion) {
      revealFictionalReward();
      return;
    }

    setIsAnimating(true);
    setLiveAnnouncement('Illuminating the Wednesday Mystery Lantern…');
    playLanternAwakenChime(soundEnabled);

    timerRef.current = window.setTimeout(() => {
      setIsAnimating(false);
      revealFictionalReward();
    }, ILLUMINATION_DURATION_MS);
  }, [isAnimating, prefersReducedMotion, result, revealFictionalReward, soundEnabled]);

  const handleInstantReveal = useCallback(() => {
    if (isAnimating || result) return;
    setIsReplayMode(false);
    trackBridgeAnalyticsEvent('bridge_demo_started', 'bridge_demo', {
      dedupeKey: `bridge_demo_launch_${launchCycleRef.current}`,
    });
    revealFictionalReward();
  }, [isAnimating, result, revealFictionalReward]);

  const handleReplayGlow = useCallback(() => {
    if (isAnimating || !result) return;
    setIsReplayMode(true);

    if (prefersReducedMotion) {
      playRewardRevealChime(soundEnabled);
      setLiveAnnouncement('Lantern preview replayed in reduced-motion mode. Demo reward unchanged.');
      return;
    }

    setIsAnimating(true);
    setLiveAnnouncement('Replaying Mystery Lantern glow.');
    playLanternAwakenChime(soundEnabled);

    timerRef.current = window.setTimeout(() => {
      setIsAnimating(false);
      playRewardRevealChime(soundEnabled);
      setLiveAnnouncement('Lantern glow replay complete. Your original demo reward is unchanged.');
    }, ILLUMINATION_DURATION_MS);
  }, [isAnimating, prefersReducedMotion, result, soundEnabled]);

  const handleTryAgain = useCallback(() => {
    if (remainingCooldownSec > 0) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    clearPersistedPublicDemoTicket();
    demoCompletedForRevealRef.current = false;
    interestCtaTrackedRef.current = false;
    launchCycleRef.current += 1;
    setIsAnimating(false);
    setIsReplayMode(false);
    setRestoredFromStorage(false);
    setCopiedCode(false);
    setResult(null);
    setLiveAnnouncement('Demo ready to reveal another fictional Wednesday treat.');
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: prefersReducedMotion ? 'auto' : 'smooth' });
    }
  }, [prefersReducedMotion, remainingCooldownSec]);

  const handleCopyCode = async () => {
    if (!result) return;
    const copyRes = await copyTextToClipboard(
      typeof navigator !== 'undefined' ? navigator.clipboard : null,
      result.code
    );
    if (copyRes === 'copied') {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2400);
    } else {
      setCopiedCode(false);
    }
  };

  const markDemoCompletedOnce = useCallback(() => {
    if (demoCompletedForRevealRef.current) return;
    demoCompletedForRevealRef.current = true;
    trackBridgeAnalyticsEvent('bridge_demo_completed', 'bridge_demo');
  }, []);

  const handleSimulatedLoyaltyChoice = (choice: PublicDemoSimulatedLoyalty, alias?: string) => {
    setResult((prev) => {
      if (!prev) return prev;
      const updated = {
        ...prev,
        loyaltyChoice: choice,
        loyaltyAlias: alias ?? null,
      };
      savePersistedPublicDemoTicket({
        demoReference: updated.demoReference,
        rewardId: updated.reward.id,
        code: updated.code,
        expiryLabel: updated.expiryLabel,
        issuedAtIso: updated.issuedAtIso,
        expiresAtIso: updated.expiresAtIso,
        status: updated.status,
        redeemedAtIso: updated.redeemedAtIso,
        simulatedSubtotalCents: null,
        loyaltyChoice: updated.loyaltyChoice,
        loyaltyAlias: updated.loyaltyAlias,
      });
      return updated;
    });
    markDemoCompletedOnce();
  };

  const handleConsultationCtaClick = () => {
    markDemoCompletedOnce();
    if (!interestCtaTrackedRef.current) {
      interestCtaTrackedRef.current = true;
      trackBridgeAnalyticsEvent('bridge_interest_cta_clicked', 'bridge_demo', {
        dedupeKey: `bridge_demo_interest:${result?.demoReference ?? 'active'}`,
      });
    }
  };

  const visualPhase: LanternRevealPhase = isAnimating
    ? 'illuminating'
    : result
      ? 'revealed'
      : 'idle';

  const showCompactHeader = Boolean(result && !isAnimating);
  const merchantVerifyHref = result
    ? `/bridge/demo/verify/${encodeURIComponent(result.demoReference)}?r=${encodeURIComponent(result.reward.id)}&c=${encodeURIComponent(result.code)}`
    : '/bridge/demo';

  return (
    <div
      className="min-h-screen flex flex-col text-[#F8F4EC]"
      style={{
        backgroundColor: '#121824',
        fontFamily: 'var(--font-dm-sans), Inter, system-ui, sans-serif',
      }}
    >
      {/* Top Return & Disclosure Bar (Public-only — zero admin navigation) */}
      <div className="sticky top-0 z-30 border-b border-amber-300/20 bg-[#0D131D]/95 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 sm:px-6">
          <Link
            href="/bridge"
            className="inline-flex min-h-[38px] items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-semibold text-slate-100 transition hover:border-amber-300/50 hover:text-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
          >
            <span aria-hidden="true">&larr;</span>
            <span>Back to BaraTrust Bridge</span>
          </Link>

          <p
            role="note"
            className="inline-flex items-center gap-2 rounded-full border border-amber-300/30 bg-amber-400/10 px-3 py-1 text-xs font-medium text-amber-100"
          >
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-amber-300" />
            <span>{PUBLIC_DEMO_DISCLOSURE}</span>
          </p>
        </div>
      </div>

      {/* Main Warm Twilight Stage */}
      <main className="relative flex-1 overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(circle at 50% 16%, rgba(245, 158, 11, 0.16) 0%, rgba(30, 40, 58, 0.45) 45%, rgba(18, 24, 36, 0.98) 100%)',
          }}
        />

        {/* Screen-reader live region */}
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {liveAnnouncement}
        </div>

        <div className="relative z-10 mx-auto flex w-full max-w-lg flex-col px-4 pb-14 pt-5 sm:px-6 sm:pt-7">
          {/* Fictional Merchant Brand Identity Header */}
          <header className="text-center">
            <div className="inline-flex items-center gap-2.5 rounded-2xl border border-white/15 bg-[#1B2435]/90 px-3.5 py-2 shadow-sm">
              <LanternLaneMark className="h-9 w-9 shrink-0" />
              <div className="text-left">
                <p className="text-sm font-bold leading-tight tracking-tight text-white">
                  {LANTERN_LANE_PUBLIC_DEMO.businessName}
                </p>
                <p className="text-xs leading-tight text-amber-200/90">
                  {LANTERN_LANE_PUBLIC_DEMO.businessTagline}
                </p>
              </div>
            </div>

            {!showCompactHeader && (
              <div className="mt-3.5">
                <span className="inline-flex items-center rounded-full border border-amber-300/30 bg-amber-400/10 px-3 py-0.5 text-xs font-medium text-amber-200">
                  {LANTERN_LANE_PUBLIC_DEMO.redemptionWindowLabel}
                </span>
                <h1 className="mt-2 font-serif text-3xl font-bold leading-tight tracking-tight text-white sm:text-4xl">
                  {LANTERN_LANE_PUBLIC_DEMO.campaignName}
                </h1>
                <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed text-slate-200">
                  {LANTERN_LANE_PUBLIC_DEMO.campaignSubtitle}
                </p>
              </div>
            )}
          </header>

          {/* Compact Celebratory Header After Reveal OR Full Interactive Lantern Stage */}
          {showCompactHeader ? (
            <section
              aria-label="Mystery Lantern revealed summary"
              className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-300/30 bg-[#1B2435]/90 px-4 py-3 shadow-md"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-amber-400/15 ring-1 ring-amber-300/40">
                  <LanternLaneMark className="h-9 w-9" />
                </div>
                <div>
                  <p className="font-serif text-base font-bold leading-tight text-white">
                    {LANTERN_LANE_PUBLIC_DEMO.campaignName}
                  </p>
                  <p className="mt-0.5 text-xs text-amber-200/90">
                    {isReplayMode
                      ? 'Lantern glow replayed • Demo reward unchanged'
                      : restoredFromStorage
                        ? 'Your reward is still here!'
                        : 'Lantern illuminated • Fictional reward revealed'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSoundEnabled((prev) => !prev)}
                  aria-pressed={soundEnabled}
                  aria-label={`Soft Chime Audio: ${soundEnabled ? 'On' : 'Off'}`}
                  className={`inline-flex min-h-[38px] items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 ${
                    soundEnabled
                      ? 'border-amber-300/60 bg-amber-400/15 text-amber-100'
                      : 'border-white/15 bg-white/5 text-slate-200 hover:border-white/30'
                  }`}
                >
                  <span aria-hidden="true">{soundEnabled ? '♪' : '✕'}</span>
                  <span>Audio</span>
                </button>

                <button
                  type="button"
                  onClick={handleReplayGlow}
                  className="min-h-[38px] rounded-xl border border-amber-300/40 bg-amber-400/15 px-3 py-1.5 text-xs font-semibold text-amber-100 transition hover:bg-amber-400/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                >
                  Replay Glow
                </button>
              </div>
            </section>
          ) : (
            <section
              aria-label="Interactive Mystery Lantern reveal"
              className="mt-4 rounded-3xl border border-amber-300/25 bg-[#1B2435]/85 px-4 pb-5 pt-3.5 shadow-[0_22px_50px_rgba(0,0,0,0.45)] sm:px-6"
            >
              {/* Utility Row: Reduced Motion indicator + Optional Audio (Off by default) */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {prefersReducedMotion ? (
                  <span className="inline-flex items-center rounded-full border border-teal-300/35 bg-teal-400/10 px-2.5 py-1 text-xs font-medium text-teal-200">
                    Reduced Motion Active
                  </span>
                ) : (
                  <span className="text-xs font-medium text-slate-300">
                    Fictional Wednesday dine-in demo
                  </span>
                )}

                <button
                  type="button"
                  onClick={() => setSoundEnabled((prev) => !prev)}
                  aria-pressed={soundEnabled}
                  className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 ${
                    soundEnabled
                      ? 'border-amber-300/60 bg-amber-400/15 text-amber-100'
                      : 'border-white/15 bg-white/5 text-slate-200 hover:border-white/30 hover:text-white'
                  }`}
                >
                  <span aria-hidden="true">{soundEnabled ? '♪' : '✕'}</span>
                  <span>Audio: {soundEnabled ? 'On' : 'Off'}</span>
                </button>
              </div>

              {/* Interactive Lantern Button */}
              <div className="mt-2 flex flex-col items-center">
                <button
                  type="button"
                  onClick={visualPhase === 'idle' ? handleAnimatedReveal : undefined}
                  disabled={visualPhase !== 'idle'}
                  aria-label={
                    visualPhase === 'idle'
                      ? 'Illuminate the Wednesday Mystery lantern to reveal a fictional demonstration reward'
                      : 'Mystery Lantern illuminating'
                  }
                  className={`group relative flex flex-col items-center rounded-3xl px-4 py-1.5 transition-all duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#121824] ${
                    visualPhase === 'idle'
                      ? 'cursor-pointer hover:scale-[1.02] active:scale-[0.99]'
                      : 'cursor-default'
                  }`}
                >
                  <LanternArtwork
                    phase={visualPhase}
                    reducedMotion={prefersReducedMotion}
                    idPrefix="public-demo-lantern"
                  />
                  <span
                    className={`mt-1 inline-flex items-center gap-2 rounded-full border px-3.5 py-1 text-xs font-medium tracking-wide transition-all duration-300 ${
                      isAnimating
                        ? 'border-amber-300/50 bg-amber-400/15 text-amber-100'
                        : 'border-amber-300/30 bg-white/5 text-amber-100/90 group-hover:border-amber-300/60 group-hover:bg-amber-400/10'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-2 w-2 rounded-full ${
                        isAnimating ? 'bg-amber-300 animate-pulse' : 'bg-amber-400'
                      }`}
                    />
                    {isAnimating
                      ? isReplayMode
                        ? 'Replaying lantern glow…'
                        : 'Illuminating your Wednesday treat…'
                      : 'Tap the lantern or button below'}
                  </span>
                </button>
              </div>

              {/* Pre-Reveal Actions */}
              {!result && (
                <div className="mt-3.5 space-y-2.5">
                  <button
                    type="button"
                    onClick={handleAnimatedReveal}
                    disabled={isAnimating}
                    className="min-h-[48px] w-full rounded-2xl bg-gradient-to-b from-amber-400 to-amber-500 px-5 py-3 text-base font-bold text-slate-950 shadow-[0_10px_24px_rgba(245,158,11,0.3)] transition hover:from-amber-300 hover:to-amber-400 active:scale-[0.99] disabled:cursor-wait disabled:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200 focus-visible:ring-offset-2 focus-visible:ring-offset-[#1B2435]"
                  >
                    {isAnimating ? 'Illuminating the Lantern…' : 'Reveal My Mystery'}
                  </button>

                  <button
                    type="button"
                    onClick={handleInstantReveal}
                    disabled={isAnimating}
                    className="min-h-[44px] w-full rounded-2xl border border-white/20 bg-white/5 px-4 py-2 text-sm font-medium text-slate-100 transition hover:border-amber-300/45 hover:bg-white/10 hover:text-white disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                  >
                    Instant Reveal (No Animation)
                  </button>

                  <p className="pt-0.5 text-center text-xs leading-relaxed text-slate-300">
                    {LANTERN_LANE_PUBLIC_DEMO.shortRuleSummary}
                  </p>
                </div>
              )}
            </section>
          )}

          {/* POST-REVEAL FLOW:
              1. Fictional Reward Ticket (with scannable Demo QR + single-device Merchant Preview)
              2. BaraTrust Consultation Invitation
              3. Optional Simulated Loyalty Experience
              4. Demonstration Disclosures */}
          {result && !isAnimating && (
            <div className="mt-4 space-y-5 bridge-fade-up">
              {/* 1. Fictional Reward Reveal & Parchment Reward Ticket */}
              <section
                data-demo-section="reward-ticket"
                aria-label="Fictional demonstration reward ticket"
                className="relative overflow-hidden rounded-3xl border border-amber-300/45 bg-[#FFFBF2] text-[#1D2433] shadow-[0_22px_50px_rgba(0,0,0,0.45)]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 bg-[#1E283A] px-5 py-2.5 text-xs font-semibold tracking-wide text-amber-200">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="h-2 w-2 rounded-full bg-amber-400" />
                    Fictional Demonstration Reward
                  </span>
                  <span
                    data-testid="public-demo-ticket-status"
                    className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                      result.status === 'redeemed'
                        ? 'bg-red-500/20 text-red-200'
                        : 'bg-emerald-500/20 text-emerald-200'
                    }`}
                  >
                    {result.status === 'redeemed' ? 'Simulated Redeemed' : 'Available (Demo)'}
                  </span>
                </div>

                {/* Friendly Cooldown & Persistence Banner */}
                <div
                  data-testid="public-demo-cooldown-banner"
                  className="border-b border-amber-900/10 bg-amber-50/90 px-5 py-2.5 text-xs text-slate-800"
                >
                  {result.status === 'redeemed' ? (
                    <p className="font-semibold text-red-900">
                      Your fictional demo reward has been marked redeemed in this browser.
                    </p>
                  ) : restoredFromStorage ? (
                    <p className="font-semibold text-slate-900">
                      Your reward is still here! Refreshing or reopening keeps the same pass.
                    </p>
                  ) : null}

                  {remainingCooldownSec > 0 ? (
                    <p className="mt-0.5 text-slate-700">
                      You can claim another fictional demo reward in{' '}
                      <span className="font-mono font-bold text-slate-950">
                        {formatCountdownMmSs(remainingCooldownSec)}
                      </span>{' '}
                      (5-minute demo cooldown).
                    </p>
                  ) : (
                    <p className="mt-0.5 text-emerald-900 font-medium">
                      5-minute demo cooldown complete — you may keep this ticket or try another demo reveal below.
                    </p>
                  )}

                  {storageUnavailable && (
                    <p className="mt-1 text-[11px] text-amber-900">
                      Private browsing or disabled browser storage detected: local persistence across tabs is limited in this browser.
                    </p>
                  )}
                </div>

                <div className="p-5 sm:p-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-900">
                      {result.reward.badgeLabel}
                    </span>
                    <span className="text-xs font-medium text-slate-600">
                      Est. value ${result.reward.retailValue.toFixed(2)} (Demo)
                    </span>
                  </div>

                  <h2
                    ref={rewardHeadingRef}
                    tabIndex={-1}
                    className="mt-2.5 scroll-mt-24 font-serif text-2xl font-bold leading-snug text-slate-900 focus:outline-none sm:text-[1.65rem]"
                  >
                    {result.reward.title}
                  </h2>

                  <p className="mt-2 text-sm leading-relaxed text-slate-700">
                    {result.reward.subtitle}
                  </p>

                  {/* Real Locally Generated Scannable Demonstration QR Code */}
                  <div className="mt-4 flex flex-col items-center rounded-2xl border border-amber-900/15 bg-white p-4">
                    {demoQrDataUrl ? (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={demoQrDataUrl}
                        alt={`Demonstration QR code for ${result.reward.title}. Demo code ${result.code}`}
                        data-testid="public-demo-qr"
                        width={208}
                        height={208}
                        className={`block h-[200px] w-[200px] ${result.status === 'redeemed' ? 'opacity-45' : ''}`}
                      />
                    ) : (
                      <div className="flex h-[200px] w-[200px] items-center justify-center rounded-xl bg-slate-100 text-xs text-slate-500">
                        Generating Demo QR…
                      </div>
                    )}
                    <p className="mt-2 text-center text-xs font-medium text-slate-600">
                      Scan with a second phone or tap below to preview merchant verification
                    </p>
                    <Link
                      href={merchantVerifyHref}
                      data-testid="see-merchant-experience-btn"
                      className="mt-2.5 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#143B2E] px-4 py-2.5 text-center text-sm font-bold text-white shadow-xs transition hover:bg-[#1B4D3C]"
                    >
                      See the Merchant Experience →
                    </Link>
                  </div>

                  {/* Perforated Ticket Divider */}
                  <div className="relative my-4 flex items-center" aria-hidden="true">
                    <div className="-ml-8 h-6 w-6 rounded-full bg-[#121824]" />
                    <div className="flex-1 border-t-2 border-dashed border-amber-900/20" />
                    <div className="-mr-8 h-6 w-6 rounded-full bg-[#121824]" />
                  </div>

                  {/* Fictional Demo Code Box */}
                  <div className="rounded-2xl border border-amber-900/15 bg-amber-50/80 p-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-amber-900/80">
                          Sample Code (Demo Only)
                        </p>
                        <p
                          data-testid="public-demo-code"
                          className="mt-1 font-mono text-xl font-bold tracking-wider text-slate-900 sm:text-2xl"
                        >
                          {result.code}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleCopyCode}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-amber-800/25 bg-white px-4 py-2.5 text-sm font-semibold text-slate-900 shadow-sm transition hover:bg-amber-100/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600"
                      >
                        {copiedCode ? 'Code Copied' : 'Copy Code'}
                      </button>
                    </div>
                  </div>

                  <dl className="mt-4 grid grid-cols-1 gap-2.5 rounded-2xl border border-slate-200 bg-white/90 p-3.5 text-sm sm:grid-cols-2">
                    <div>
                      <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                        Minimum Purchase
                      </dt>
                      <dd className="mt-0.5 font-semibold text-slate-900">
                        ${result.reward.minimumSpend} dine-in food purchase
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                        Eligible Day &amp; Hours
                      </dt>
                      <dd className="mt-0.5 font-semibold text-slate-900">
                        {LANTERN_LANE_PUBLIC_DEMO.redemptionWindowLabel}
                      </dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                        Modeled Expiration
                      </dt>
                      <dd className="mt-0.5 font-medium text-slate-800">
                        {result.expiryLabel} (Demo only — not redeemable)
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-4">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Sample Redemption Details
                    </h3>
                    <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-slate-700">
                      {result.reward.conditions.map((condition) => (
                        <li key={condition} className="flex items-start gap-2">
                          <span
                            aria-hidden="true"
                            className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-teal-600"
                          />
                          <span>{condition}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </section>

              {/* 2. BARATRUST CONSULTATION INVITATION (DIRECTLY AFTER REWARD TICKET) */}
              <section
                data-demo-section="consultation-cta"
                aria-label="Bring BaraTrust Bridge to your business"
                className="rounded-3xl border border-emerald-300/45 bg-[#10251C] p-5 text-[#EEF4EF] shadow-[0_22px_50px_rgba(0,0,0,0.48)] sm:p-6"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="grid h-8 w-8 place-items-center rounded-lg bg-[#0B120E] font-bold text-[#7BE0B8]"
                    >
                      B
                    </span>
                    <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#7BE0B8]">
                      BaraTrust Bridge
                    </span>
                  </div>
                  <span className="rounded-full border border-emerald-300/30 bg-emerald-400/10 px-2.5 py-0.5 text-[11px] font-semibold text-[#A7F3D0]">
                    Planned from $499 · Coming soon
                  </span>
                </div>

                <h2 className="mt-3 font-serif text-2xl font-bold leading-snug text-white">
                  Imagine this experience with your business.
                </h2>
                <p className="mt-2 text-sm leading-relaxed text-[#D7E1DC]">
                  Your branding. Your customers. Your goals. Merchant campaigns are coming soon — planned campaign pricing starts at $499 with no Business Pulse subscription required.
                </p>

                <div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
                  <Link
                    href="/contact?interest=bridge"
                    onClick={handleConsultationCtaClick}
                    className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-full bg-[#7BE0B8] px-5 py-3 text-center text-sm font-extrabold text-[#10251A] transition hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7BE0B8] focus-visible:ring-offset-2 focus-visible:ring-offset-[#10251C]"
                  >
                    Register Your Interest
                  </Link>
                  <Link
                    href="/bridge"
                    onClick={markDemoCompletedOnce}
                    className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-full border border-white/25 bg-white/5 px-5 py-3 text-center text-sm font-bold text-white transition hover:border-[#7BE0B8]/60 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7BE0B8]"
                  >
                    Learn About BaraTrust Bridge
                  </Link>
                </div>

                <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                  <span className="text-xs text-[#BFD3C9]">
                    No Business Pulse subscription required.
                  </span>
                  <button
                    type="button"
                    onClick={handleTryAgain}
                    disabled={remainingCooldownSec > 0}
                    className="inline-flex min-h-[36px] items-center justify-center rounded-full px-3 text-xs font-semibold text-[#7BE0B8] underline underline-offset-4 transition hover:text-white disabled:cursor-not-allowed disabled:opacity-60 disabled:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7BE0B8]"
                  >
                    {remainingCooldownSec > 0
                      ? `Try the Demo Again (${formatCountdownMmSs(remainingCooldownSec)})`
                      : 'Try the Demo Again'}
                  </button>
                </div>
              </section>

              {/* 3. OPTIONAL SIMULATED LOYALTY EXPERIENCE (ZERO PII / ZERO INPUT FIELDS) */}
              <section
                data-demo-section="simulated-loyalty"
                aria-label="Optional fictional loyalty preview"
                className="rounded-3xl border border-amber-300/25 bg-[#1B2435]/90 p-5 shadow-lg sm:p-6"
              >
                {result.loyaltyChoice === 'enrolled' ? (
                  <div>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-teal-400/15 px-3 py-1 text-xs font-semibold text-teal-200">
                      <span aria-hidden="true" className="h-2 w-2 rounded-full bg-teal-300" />
                      Simulated Membership Preview Complete
                    </span>
                    <h3 className="mt-2.5 font-serif text-lg font-semibold text-white">
                      Simulated enrollment previewed for {result.loyaltyAlias}
                    </h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-200">
                      In a live merchant campaign, optional loyalty enrollment can connect cleanly after a reward reveal. This public demo requests no personal details and saves nothing to any membership list.
                    </p>
                  </div>
                ) : result.loyaltyChoice === 'existing_member' ? (
                  <div>
                    <span className="inline-flex items-center rounded-full bg-amber-400/15 px-3 py-1 text-xs font-semibold text-amber-200">
                      Existing Member Preview (Simulated)
                    </span>
                    <p className="mt-2 text-sm leading-relaxed text-slate-200">
                      Simulated existing-member recognition previewed in browser memory only. Your sample demo code{' '}
                      <span className="font-mono font-semibold text-amber-200">{result.code}</span>{' '}
                      stays active.
                    </p>
                  </div>
                ) : result.loyaltyChoice === 'declined' ? (
                  <div>
                    <p className="text-sm font-semibold text-amber-100">
                      No problem — declining never affects the customer’s reward.
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-slate-300">
                      Your sample demo code{' '}
                      <span className="font-mono font-semibold text-amber-200">{result.code}</span>{' '}
                      remains unchanged.
                    </p>
                  </div>
                ) : (
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center rounded-full border border-teal-300/30 bg-teal-400/10 px-3 py-1 text-xs font-semibold text-teal-200">
                        Optional Simulated Step • {LANTERN_LANE_PUBLIC_DEMO.simulatedLoyalty.programName}
                      </span>
                      <span className="text-xs text-slate-400">Fictional preview · No form fields</span>
                    </div>
                    <h3 className="mt-3 font-serif text-lg font-semibold text-white">
                      {LANTERN_LANE_PUBLIC_DEMO.simulatedLoyalty.headline}
                    </h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-200">
                      {LANTERN_LANE_PUBLIC_DEMO.simulatedLoyalty.copy}
                    </p>

                    <div className="mt-3.5">
                      <p className="text-xs font-semibold text-amber-100/90">
                        Choose a fictional demo guest profile (no personal details entered):
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {LANTERN_LANE_PUBLIC_DEMO.simulatedLoyalty.guestPresets.map((preset) => {
                          const isSelected = selectedPreset === preset;
                          return (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setSelectedPreset(preset)}
                              className={`min-h-[38px] rounded-xl border px-3 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 ${
                                isSelected
                                  ? 'border-amber-300 bg-amber-400/20 text-amber-100'
                                  : 'border-white/15 bg-white/5 text-slate-200 hover:border-white/30 hover:text-white'
                              }`}
                            >
                              {preset}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="mt-4 flex flex-col gap-2.5 sm:flex-row">
                      <button
                        type="button"
                        onClick={() => handleSimulatedLoyaltyChoice('enrolled', selectedPreset)}
                        className="min-h-[46px] flex-1 rounded-xl bg-teal-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-teal-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-200"
                      >
                        Simulate Joining (Fictional Preview)
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSimulatedLoyaltyChoice('declined')}
                        className="min-h-[46px] flex-1 rounded-xl border border-white/25 bg-transparent px-4 py-2.5 text-sm font-medium text-slate-100 transition hover:border-white/40 hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                      >
                        No thanks, keep my reward
                      </button>
                    </div>

                    <div className="mt-2.5 text-center">
                      <button
                        type="button"
                        onClick={() => handleSimulatedLoyaltyChoice('existing_member', selectedPreset)}
                        className="text-xs font-medium text-amber-200 underline decoration-amber-300/50 underline-offset-4 transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                      >
                        Simulate existing member check-in
                      </button>
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* 4. Clear Public Demonstration Disclosures */}
          <footer
            data-demo-section="disclosures"
            className="mt-7 rounded-2xl border border-white/10 bg-black/30 p-4 text-xs leading-relaxed text-slate-300"
          >
            <p className="text-sm font-semibold text-slate-100">
              Public Demonstration Disclosures
            </p>
            <ul className="mt-2 space-y-1.5">
              <li>
                • <strong className="text-slate-100">Fictional Showcase:</strong>{' '}
                {LANTERN_LANE_PUBLIC_DEMO.businessName}, all Wednesday Mystery rewards, sample codes, and simulated membership interactions are fictional with no cash value and no real prizes.
              </li>
              <li>• {LANTERN_LANE_PUBLIC_DEMO.privacyNotice}</li>
              <li>• {LANTERN_LANE_PUBLIC_DEMO.legalDisclaimer}</li>
            </ul>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
              <Link
                href="/bridge"
                className="font-semibold text-amber-200 underline underline-offset-4 hover:text-white"
              >
                &larr; Return to BaraTrust Bridge
              </Link>
              <div className="flex items-center gap-4">
                <Link href="/terms#privacy" className="text-slate-300 underline underline-offset-4 hover:text-white">
                  Privacy &amp; Terms
                </Link>
                <Link href="/" className="text-slate-300 hover:text-white">
                  BaraTrust Home
                </Link>
              </div>
            </div>
          </footer>
        </div>
      </main>
    </div>
  );
}
