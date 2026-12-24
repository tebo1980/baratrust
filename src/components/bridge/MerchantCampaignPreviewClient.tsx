'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  type BridgeMerchantCampaignConfig,
} from '@/lib/bridge/campaign-config';
import { BridgeExperienceRenderer } from '@/components/bridge/experiences/registry';
import type { BridgeExperiencePhase } from '@/components/bridge/experiences/types';
import DigitalRewardTicket from '@/components/bridge/DigitalRewardTicket';
import {
  playLanternAwakenChime,
  playRewardRevealChime,
} from '@/lib/bridge/sound-engine';
import { generateLocalQrDataUrl, buildIndividualRewardQrPayload } from '@/lib/bridge/qr';
import type { CustomerIssuedRewardTicket } from '@/lib/bridge/transactions';
import type { EligibilityDecision } from '@/lib/bridge/cooldown';

interface EnrichedTicket extends CustomerIssuedRewardTicket {
  qrDataUrl: string;
}

interface SessionApiResponse {
  serverNowIso: string;
  inventoryExhausted: boolean;
  activeReward: EnrichedTicket | null;
  existingRewards: EnrichedTicket[];
  cooldown: EligibilityDecision;
}

interface ClaimApiResponse {
  ok: boolean;
  serverNowIso?: string;
  newlyIssued?: boolean;
  restoredReason?: EligibilityDecision['reason'] | null;
  reward?: EnrichedTicket;
  existingRewards?: EnrichedTicket[];
  cooldown?: EligibilityDecision;
  reason?: string;
  error?: string;
}

interface Props {
  config: BridgeMerchantCampaignConfig;
  serverBacked: boolean;
}

/**
 * Simplified, mobile-first customer campaign experience (`/play/[merchant]` & `/play/[merchant]/[campaign]`).
 *
 * Customer journey target:
 *   Open campaign -> Tap experience -> Receive Digital Reward Ticket + QR code immediately.
 *
 * Zero intermediate screens, zero merchant-picker chrome, zero mandatory loyalty/registration,
 * and zero second "Claim" click after completing the experience.
 */
export default function MerchantCampaignPreviewClient({
  config,
  serverBacked,
}: Props) {
  const [phase, setPhase] = useState<BridgeExperiencePhase>('idle');
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [initializing, setInitializing] = useState(serverBacked);
  const [activeTicket, setActiveTicket] = useState<EnrichedTicket | null>(null);
  const [allTickets, setAllTickets] = useState<EnrichedTicket[]>([]);
  const [cooldown, setCooldown] = useState<EligibilityDecision | null>(null);
  const [serverNowIso, setServerNowIso] = useState<string | null>(null);
  const [persistenceNotice, setPersistenceNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [inventoryExhausted, setInventoryExhausted] = useState(false);
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
  const [replayingAnimation, setReplayingAnimation] = useState(false);

  const claimInFlightRef = useRef(false);
  const isDarkSurface = config.campaign.experienceTemplate === 'mystery-lantern';

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
  }, []);

  const fetchServerSession = useCallback(
    async (silent = false) => {
      if (!serverBacked) return;
      if (!silent) setIsRefreshingStatus(true);
      try {
        const res = await fetch(
          `/api/bridge/play/${encodeURIComponent(config.merchant.slug)}/${encodeURIComponent(config.campaign.slug)}/session`,
          { method: 'GET', cache: 'no-store' }
        );
        if (!res.ok) return;
        const data = (await res.json()) as SessionApiResponse;
        setServerNowIso(data.serverNowIso);
        setInventoryExhausted(Boolean(data.inventoryExhausted));
        setCooldown(data.cooldown);
        setAllTickets(data.existingRewards ?? []);

        if (data.activeReward) {
          setActiveTicket(data.activeReward);
          setPhase('revealed');
          if (data.activeReward.effectiveStatus === 'redeemed') {
            setPersistenceNotice('Your reward has already been redeemed.');
          } else if (data.activeReward.effectiveStatus === 'expired') {
            setPersistenceNotice('This reward has expired.');
          } else if (data.activeReward.effectiveStatus === 'cancelled') {
            setPersistenceNotice('This reward has been cancelled.');
          } else if (data.activeReward.effectiveStatus === 'available') {
            setPersistenceNotice('Your reward is still here!');
          } else if (data.cooldown?.friendlyMessage) {
            setPersistenceNotice(data.cooldown.friendlyMessage);
          }
        }
      } catch {
        // Keep current visible ticket on transient network hiccup
      } finally {
        setInitializing(false);
        if (!silent) setIsRefreshingStatus(false);
      }
    },
    [config.campaign.slug, config.merchant.slug, serverBacked]
  );

  // Restore any existing reward & cooldown immediately on arrival/refresh/reopen
  useEffect(() => {
    if (serverBacked) {
      fetchServerSession(true);
    }
  }, [fetchServerSession, serverBacked]);

  // Lightweight visible-tab status synchronization (no WebSockets!) while ticket is available
  useEffect(() => {
    if (!serverBacked || !activeTicket || activeTicket.effectiveStatus !== 'available') {
      return;
    }

    const pollIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        fetchServerSession(true);
      }
    };

    const intervalId = window.setInterval(pollIfVisible, 5000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchServerSession(true);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeTicket, fetchServerSession, serverBacked]);

  const executeClaim = useCallback(
    async (instant: boolean) => {
      if (claimInFlightRef.current) return;
      claimInFlightRef.current = true;
      setErrorMessage(null);

      const shouldAnimate =
        !instant && !reducedMotion && config.campaign.experienceTemplate === 'mystery-lantern';

      setPhase('activating');
      if (shouldAnimate) {
        playLanternAwakenChime(audioEnabled);
      }

      const animationDelayPromise = shouldAnimate
        ? new Promise<void>((resolve) => window.setTimeout(resolve, 850))
        : Promise.resolve();

      try {
        if (serverBacked) {
          const [res] = await Promise.all([
            fetch(
              `/api/bridge/play/${encodeURIComponent(config.merchant.slug)}/${encodeURIComponent(config.campaign.slug)}/claim`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  usedAccessibleBypass: instant,
                  referrerChannel: 'direct',
                }),
              }
            ),
            animationDelayPromise,
          ]);

          const data = (await res.json()) as ClaimApiResponse;
          if (!res.ok || !data.ok || !data.reward) {
            setPhase('idle');
            if (data.reason === 'inventory_exhausted' || data.reason === 'exposure_limit_reached') {
              setInventoryExhausted(true);
            }
            setErrorMessage(
              data.error || 'We could not issue a reward right now. Please try again.'
            );
            return;
          }

          setServerNowIso(data.serverNowIso ?? new Date().toISOString());
          setActiveTicket(data.reward);
          setAllTickets(data.existingRewards ?? [data.reward]);
          setCooldown(data.cooldown ?? null);
          setPersistenceNotice(
            data.newlyIssued
              ? null
              : data.cooldown?.friendlyMessage || 'Your reward is still here!'
          );
          setPhase('revealed');
          playRewardRevealChime(audioEnabled);
        } else {
          // Offline non-DB fallback preview
          await animationDelayPromise;
          const fallbackReward = config.campaign.rewards[0];
          const previewRef = `bt_r_preview_${config.merchant.slug.replace(/[^a-z0-9]/g, '')}`;
          const previewCode = `${fallbackReward.codePrefix}-PREV-0001`;
          const qrPayload = buildIndividualRewardQrPayload(previewRef);
          const qrDataUrl = await generateLocalQrDataUrl(qrPayload, { width: 320 });
          const nowIso = new Date().toISOString();
          const fallbackTicket: EnrichedTicket = {
            issuedRewardId: 'preview-only',
            manualCode: previewCode,
            publicReference: previewRef,
            qrPayload,
            qrDataUrl,
            rawStatus: 'issued',
            effectiveStatus: 'available',
            title: fallbackReward.title,
            subtitle: fallbackReward.subtitle,
            isPriceDiscount: fallbackReward.isPriceDiscount,
            retailValueCents: fallbackReward.retailValueCents,
            discountCents: fallbackReward.discountCents,
            physicalCogsCents: fallbackReward.physicalCogsCents,
            minSpendCents: fallbackReward.minSpendCents,
            businessTimezone: config.location.businessTimezone,
            terms: [...fallbackReward.terms],
            issuedAtIso: nowIso,
            expiresAtIso: config.campaign.endsAtIso,
            nextEligibleAtIso: null,
            redeemedAtIso: null,
            cancelledAtIso: null,
          };
          setActiveTicket(fallbackTicket);
          setAllTickets([fallbackTicket]);
          setPhase('revealed');
          playRewardRevealChime(audioEnabled);
        }
      } catch {
        setPhase('idle');
        setErrorMessage(
          'Connection error while claiming your reward. Nothing was charged — please try again.'
        );
      } finally {
        claimInFlightRef.current = false;
      }
    },
    [audioEnabled, config, reducedMotion, serverBacked]
  );

  // Animation replay strictly separated from claiming — never hits POST /claim!
  const handleReplayAnimation = useCallback(() => {
    if (replayingAnimation || !activeTicket) return;
    setReplayingAnimation(true);
    playLanternAwakenChime(audioEnabled);
    window.setTimeout(() => {
      setReplayingAnimation(false);
      playRewardRevealChime(audioEnabled);
      setPersistenceNotice('Animation replayed — your original reward is unchanged.');
    }, reducedMotion ? 180 : 900);
  }, [activeTicket, audioEnabled, reducedMotion, replayingAnimation]);

  const showCompactHeader = Boolean(activeTicket && phase === 'revealed' && !replayingAnimation);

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
      <main className="mx-auto max-w-lg px-4 pb-10 pt-5 sm:px-6 sm:pt-8">
        {/* Merchant Identity Header — compact once reward ticket is revealed so QR stays above the fold */}
        {!showCompactHeader && (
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

            <div className="mt-3.5">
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
              className="mt-2.5 font-serif text-3xl font-bold tracking-tight sm:text-4xl"
              style={{ color: isDarkSurface ? '#FFFFFF' : config.merchant.colors.primary }}
            >
              {config.campaign.headline}
            </h1>
            <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed opacity-85">
              {config.campaign.subheadline}
            </p>
          </div>
        )}

        {/* Primary Stage */}
        <div className={showCompactHeader ? 'mt-0' : 'mt-5'}>
          {initializing ? (
            <div
              role="status"
              className="rounded-3xl border bg-white p-8 text-center text-sm font-semibold text-slate-600 shadow-sm"
            >
              Loading your campaign pass…
            </div>
          ) : replayingAnimation ? (
            <BridgeExperienceRenderer
              config={config}
              phase="activating"
              reducedMotion={reducedMotion}
              audioEnabled={audioEnabled}
              onToggleAudio={() => setAudioEnabled((prev) => !prev)}
              onActivateAnimated={() => {}}
              onActivateInstant={() => {}}
            />
          ) : activeTicket && phase === 'revealed' ? (
            <div className="space-y-4">
              <DigitalRewardTicket
                merchantName={config.merchant.businessName}
                merchantLogoText={config.merchant.logoText}
                locationLabel={`${config.location.name} • ${config.location.cityState}`}
                campaignName={config.campaign.name}
                rewardTitle={activeTicket.title}
                rewardSubtitle={activeTicket.subtitle}
                manualCode={activeTicket.manualCode}
                qrDataUrl={activeTicket.qrDataUrl}
                minSpendCents={activeTicket.minSpendCents}
                windowSummaryLabel={config.campaign.windowSummaryLabel}
                expiresAtIso={activeTicket.expiresAtIso}
                businessTimezone={activeTicket.businessTimezone}
                status={activeTicket.effectiveStatus}
                terms={activeTicket.terms}
                primaryColor={config.merchant.colors.primary}
                accentColor={config.merchant.colors.accent}
                isFictionalDemo={config.campaign.isSyntheticPreview}
                persistenceNotice={persistenceNotice}
                cooldownNextEligibleAtIso={cooldown?.nextEligibleAtIso ?? null}
                serverNowIso={serverNowIso}
                isRefreshingStatus={isRefreshingStatus}
                onRefreshStatus={serverBacked ? () => fetchServerSession(false) : undefined}
                onReplayAnimation={
                  config.campaign.experienceTemplate === 'mystery-lantern'
                    ? handleReplayAnimation
                    : undefined
                }
              />

              {/* If policy permits a new claim after cooldown while preserving prior reward(s) */}
              {cooldown?.canClaimNew && !inventoryExhausted && serverBacked && (
                <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-center text-slate-900">
                  <p className="text-xs font-semibold text-emerald-900">
                    Your next participation window is open!
                  </p>
                  <button
                    type="button"
                    onClick={() => executeClaim(false)}
                    className="mt-2 min-h-[42px] rounded-xl px-4 py-2 text-xs font-bold text-white"
                    style={{ backgroundColor: config.merchant.colors.primary }}
                  >
                    Claim Another Offer
                  </button>
                </div>
              )}

              {/* Preserve access to any additional prior rewards if multiple exist */}
              {allTickets.length > 1 && (
                <div className="rounded-2xl border border-slate-200 bg-white p-4 text-slate-900">
                  <p className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    Previous Passes in This Session ({allTickets.length})
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {allTickets.map((t) => (
                      <button
                        key={t.issuedRewardId}
                        type="button"
                        onClick={() => setActiveTicket(t)}
                        className={`rounded-lg border px-2.5 py-1.5 font-mono text-xs font-semibold ${
                          t.issuedRewardId === activeTicket.issuedRewardId
                            ? 'border-slate-900 bg-slate-900 text-white'
                            : 'border-slate-300 bg-slate-50 text-slate-700'
                        }`}
                      >
                        {t.manualCode} ({t.effectiveStatus})
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : inventoryExhausted ? (
            <div
              role="status"
              data-testid="bridge-inventory-exhausted"
              className="rounded-3xl border border-amber-300 bg-white p-6 text-center text-slate-900 shadow-sm"
            >
              <p className="text-base font-bold text-slate-900">All Promotional Passes Claimed</p>
              <p className="mt-1.5 text-sm text-slate-600">
                All passes for this promotional window have been claimed. If you already saved a
                pass earlier, it remains valid until its expiration date.
              </p>
            </div>
          ) : (
            <>
              {errorMessage && (
                <div
                  role="alert"
                  className="mb-3 rounded-2xl border border-red-300 bg-red-50 px-4 py-3 text-xs font-semibold text-red-900"
                >
                  {errorMessage}
                </div>
              )}
              <BridgeExperienceRenderer
                config={config}
                phase={phase}
                reducedMotion={reducedMotion}
                audioEnabled={audioEnabled}
                onToggleAudio={() => setAudioEnabled((prev) => !prev)}
                onActivateAnimated={() => executeClaim(false)}
                onActivateInstant={() => executeClaim(true)}
              />
            </>
          )}
        </div>

        {/* Discreet Non-Obtrusive Fictional Disclosure Footer */}
        <footer
          className="mt-6 rounded-2xl border px-4 py-3 text-[11px] leading-relaxed opacity-80"
          style={{
            borderColor: isDarkSurface ? 'rgba(248,250,252,0.14)' : 'rgba(15,23,42,0.12)',
          }}
        >
          <strong>Fictional Local Test Campaign:</strong> {config.merchant.businessName} (
          {config.location.name}, {config.location.cityState}) is a synthetic merchant running in
          isolated local Phase 3C development mode. No real rewards, payments, or customer accounts
          are involved.
        </footer>
      </main>
    </div>
  );
}
