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
import type { PublicStagingCooldownOverrideSummary } from '@/lib/bridge/staging-cooldown-override';
import {
  formatCooldownRemainingReadable,
  type CustomerClaimAvailability,
  type EligibilityDecision,
} from '@/lib/bridge/cooldown';
import {
  acquireCrossTabLock,
  buildCampaignClaimLockKey,
  decideClaimActionAfterLockFailure,
  evaluatePreClaimSessionVerification,
  ORIGIN_SESSION_INIT_LOCK_KEY,
  ORIGIN_SESSION_INIT_SYNC_CHANNEL,
  type CrossTabLockHandle,
} from '@/lib/bridge/guest-session-coordinator';

interface EnrichedTicket extends CustomerIssuedRewardTicket {
  qrDataUrl: string;
}

interface SessionApiResponse {
  serverNowIso: string;
  guestCookieEstablished?: boolean;
  guestSessionStatus?: 'established' | 'missing' | 'invalid' | 'expired';
  campaign?: {
    status: string;
  };
  inventoryExhausted: boolean;
  activeReward: EnrichedTicket | null;
  existingRewards: EnrichedTicket[];
  cooldown: EligibilityDecision;
  claimAvailability?: CustomerClaimAvailability;
  stagingCooldownOverride?: PublicStagingCooldownOverrideSummary | null;
}

interface ClaimApiResponse {
  ok: boolean;
  serverNowIso?: string;
  newlyIssued?: boolean;
  restoredReason?: EligibilityDecision['reason'] | null;
  reward?: EnrichedTicket;
  existingRewards?: EnrichedTicket[];
  cooldown?: EligibilityDecision;
  claimAvailability?: CustomerClaimAvailability;
  stagingCooldownOverride?: PublicStagingCooldownOverrideSummary | null;
  reason?: string;
  error?: string;
}

function canSessionProbeClaimAnother(probe: SessionApiResponse | null | undefined): boolean {
  if (!probe) return false;
  if (probe.claimAvailability) {
    return Boolean(probe.claimAvailability.canClaim);
  }
  const status = probe.campaign?.status ?? 'active';
  return Boolean(probe.cooldown?.canClaimNew && !probe.inventoryExhausted && status === 'active');
}

function formatEligibleDateTime(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

interface Props {
  config: BridgeMerchantCampaignConfig;
  serverBacked: boolean;
  previewEnvironment?: 'production' | 'staging' | 'local';
}

const SESSION_INIT_LOCK_WAIT_MS = 6_000;
const SESSION_INIT_FETCH_TIMEOUT_MS = 8_000;
const CLAIM_LOCK_WAIT_TIMEOUT_MS = 6_000;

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
  previewEnvironment = config.campaign.isSyntheticPreview ? 'local' : 'production',
}: Props) {
  const [phase, setPhase] = useState<BridgeExperiencePhase>('idle');
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [initializing, setInitializing] = useState(serverBacked);
  const [campaignStatus, setCampaignStatus] = useState<string>(config.campaign.status);
  const [activeTicket, setActiveTicket] = useState<EnrichedTicket | null>(null);
  const [allTickets, setAllTickets] = useState<EnrichedTicket[]>([]);
  const [cooldown, setCooldown] = useState<EligibilityDecision | null>(null);
  const [claimAvailability, setClaimAvailability] = useState<CustomerClaimAvailability | null>(null);
  const [stagingCooldownOverride, setStagingCooldownOverride] =
    useState<PublicStagingCooldownOverrideSummary | null>(null);
  const [serverNowIso, setServerNowIso] = useState<string | null>(null);
  const [persistenceNotice, setPersistenceNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorTestId, setErrorTestId] = useState<string>('bridge-claim-error');
  const [showCookiesRetryAction, setShowCookiesRetryAction] = useState(false);
  const [coordinationMode, setCoordinationMode] = useState<string>('pending');
  const [inventoryExhausted, setInventoryExhausted] = useState(false);
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
  const [replayingAnimation, setReplayingAnimation] = useState(false);
  const [isSubmittingClaim, setIsSubmittingClaim] = useState(false);
  const [cooldownCardRemainingSec, setCooldownCardRemainingSec] = useState<number>(0);

  const claimInFlightRef = useRef(false);
  const activeTicketRef = useRef<EnrichedTicket | null>(null);
  activeTicketRef.current = activeTicket;
  const tabOwnerIdRef = useRef<string>(
    `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`
  );
  const claimLockKey = buildCampaignClaimLockKey(config.merchant.slug, config.campaign.slug);
  const syncEventKey = `bt_bridge_claim_sync:${config.merchant.slug}:${config.campaign.slug}`;
  const isDarkSurface = config.campaign.experienceTemplate === 'mystery-lantern';

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
  }, []);

  const applySessionData = useCallback(
    (data: SessionApiResponse, options?: { preserveActivatingPhase?: boolean }) => {
      setServerNowIso(data.serverNowIso);
      if (data.campaign?.status) {
        setCampaignStatus(data.campaign.status);
      }
      setInventoryExhausted(Boolean(data.inventoryExhausted));
      setCooldown(data.cooldown);
      setClaimAvailability(data.claimAvailability ?? null);
      setStagingCooldownOverride(data.stagingCooldownOverride ?? null);
      setAllTickets(data.existingRewards ?? []);

      if (data.activeReward) {
        setActiveTicket(data.activeReward);
        if (!options?.preserveActivatingPhase) {
          setPhase('revealed');
        }
        if (data.activeReward.effectiveStatus === 'redeemed') {
          setPersistenceNotice('Your reward has already been redeemed.');
        } else if (data.activeReward.effectiveStatus === 'expired') {
          setPersistenceNotice('This reward has expired.');
        } else if (data.activeReward.effectiveStatus === 'cancelled') {
          setPersistenceNotice('This reward has been cancelled.');
        } else if (data.activeReward.effectiveStatus === 'temporarily_unavailable') {
          setPersistenceNotice(
            'This campaign is temporarily paused. Your saved pass is preserved and will become redeemable again when the campaign resumes.'
          );
        } else if (data.activeReward.effectiveStatus === 'available') {
          setPersistenceNotice('Your reward is still here!');
        } else if (data.cooldown?.friendlyMessage) {
          setPersistenceNotice(data.cooldown.friendlyMessage);
        }
      }
    },
    []
  );

  const requestSessionEndpoint = useCallback(
    async (options: { readOnly: boolean; timeoutMs?: number }): Promise<SessionApiResponse | null> => {
      const qs = options.readOnly ? '?readonly=1' : '';
      const controller =
        typeof AbortController !== 'undefined' && options.timeoutMs
          ? new AbortController()
          : null;
      const timerId =
        controller && options.timeoutMs
          ? window.setTimeout(() => controller.abort(), options.timeoutMs)
          : null;

      try {
        const res = await fetch(
          `/api/bridge/play/${encodeURIComponent(config.merchant.slug)}/${encodeURIComponent(config.campaign.slug)}/session${qs}`,
          {
            method: 'GET',
            cache: 'no-store',
            ...(controller ? { signal: controller.signal } : {}),
          }
        );
        if (!res.ok) return null;
        return (await res.json()) as SessionApiResponse;
      } catch {
        return null;
      } finally {
        if (timerId !== null) {
          window.clearTimeout(timerId);
        }
      }
    },
    [config.campaign.slug, config.merchant.slug]
  );

  // Passive status refresh (ALWAYS readOnly=1 so background polls can never overwrite the guest cookie!)
  const fetchServerSession = useCallback(
    async (silent = false) => {
      if (!serverBacked) return;
      if (!silent) setIsRefreshingStatus(true);
      try {
        const data = await requestSessionEndpoint({ readOnly: true });
        if (data) {
          applySessionData(data);
        }
      } finally {
        setInitializing(false);
        if (!silent) setIsRefreshingStatus(false);
      }
    },
    [applySessionData, requestSessionEndpoint, serverBacked]
  );

  // Origin-wide serialized guest cookie initialization (Phase 3F.3.2 / EDGE-2C).
  // Kept strictly separate from campaign-specific claim locks so concurrent first-time
  // visits to different campaigns share one bt_bridge_sess cookie without overwrites.
  const initializeOriginGuestSession = useCallback(
    async (): Promise<{
      status: 'acquired' | 'contended_timeout' | 'storage_unavailable';
      mechanism?: 'web_locks' | 'local_storage';
      data: SessionApiResponse | null;
    }> => {
      let originLock: CrossTabLockHandle | null = null;
      try {
        const lockOutcome = await acquireCrossTabLock({
          lockKey: ORIGIN_SESSION_INIT_LOCK_KEY,
          ownerId: tabOwnerIdRef.current,
          waitTimeoutMs: SESSION_INIT_LOCK_WAIT_MS,
          syncChannelName: ORIGIN_SESSION_INIT_SYNC_CHANNEL,
        });

        if (lockOutcome.acquired) {
          originLock = lockOutcome;
          const data = await requestSessionEndpoint({
            readOnly: false,
            timeoutMs: SESSION_INIT_FETCH_TIMEOUT_MS,
          });
          // Broadcast session init completion so any waiting tabs across campaigns wake promptly
          try {
            if (typeof BroadcastChannel !== 'undefined') {
              const ch = new BroadcastChannel(ORIGIN_SESSION_INIT_SYNC_CHANNEL);
              ch.postMessage({ type: 'session_initialized' });
              ch.close();
            }
          } catch {
            // ignore channel errors in restricted contexts
          }
          return { status: 'acquired', mechanism: lockOutcome.mechanism, data };
        }

        if (lockOutcome.reason === 'contended_timeout') {
          // Another tab on this origin is actively initializing — NEVER send a mutating GET /session!
          const data = await requestSessionEndpoint({
            readOnly: true,
            timeoutMs: SESSION_INIT_FETCH_TIMEOUT_MS,
          });
          return { status: 'contended_timeout', data };
        }

        // Neither Web Locks nor localStorage is available — initialize once explicitly
        const data = await requestSessionEndpoint({
          readOnly: false,
          timeoutMs: SESSION_INIT_FETCH_TIMEOUT_MS,
        });
        return { status: 'storage_unavailable', data };
      } finally {
        if (originLock) {
          originLock.release();
        }
      }
    },
    [requestSessionEndpoint]
  );

  // Initial first-time session hydration & origin-wide cookie initialization on mount (DEF-001 / EDGE-2C)
  useEffect(() => {
    if (!serverBacked) return;
    let cancelled = false;

    const runMountInit = async () => {
      try {
        const initRes = await initializeOriginGuestSession();
        if (cancelled) return;
        if (initRes.status === 'acquired' && initRes.mechanism) {
          setCoordinationMode(initRes.mechanism);
        } else if (initRes.status === 'contended_timeout') {
          setCoordinationMode('contended_init');
        } else {
          setCoordinationMode('storage_unavailable');
        }
        if (initRes.data) {
          applySessionData(initRes.data);
        }
      } finally {
        if (!cancelled) {
          setInitializing(false);
        }
      }
    };

    void runMountInit();
    return () => {
      cancelled = true;
    };
  }, [applySessionData, initializeOriginGuestSession, serverBacked]);

  // Synchronize reward state across tabs opened in the same browser (DEF-001)
  useEffect(() => {
    if (!serverBacked || typeof window === 'undefined') return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === syncEventKey) {
        fetchServerSession(true);
      }
    };
    window.addEventListener('storage', onStorage);
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(syncEventKey);
        channel.onmessage = () => {
          fetchServerSession(true);
        };
      } catch {
        channel = null;
      }
    }
    return () => {
      window.removeEventListener('storage', onStorage);
      if (channel) channel.close();
    };
  }, [fetchServerSession, serverBacked, syncEventKey]);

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

  // Live ticking countdown for the dedicated post-redemption cooldown status card
  useEffect(() => {
    const nextIso = claimAvailability?.nextEligibleAtIso ?? cooldown?.nextEligibleAtIso ?? null;
    if (!nextIso) {
      setCooldownCardRemainingSec(0);
      return;
    }
    const targetMs = Date.parse(nextIso);
    if (!Number.isFinite(targetMs)) {
      setCooldownCardRemainingSec(0);
      return;
    }
    const offsetMs = serverNowIso ? Date.parse(serverNowIso) - Date.now() : 0;
    const tick = () => {
      setCooldownCardRemainingSec(Math.max(0, Math.ceil((targetMs - (Date.now() + offsetMs)) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [claimAvailability?.nextEligibleAtIso, cooldown?.nextEligibleAtIso, serverNowIso]);

  const executeClaim = useCallback(
    async (instant: boolean) => {
      if (claimInFlightRef.current) return;
      claimInFlightRef.current = true;
      setIsSubmittingClaim(true);
      setErrorMessage(null);
      setShowCookiesRetryAction(false);

      const hadExistingTicket = Boolean(activeTicketRef.current);
      const shouldAnimate =
        !instant && !reducedMotion && config.campaign.experienceTemplate === 'mystery-lantern';

      setPhase('activating');
      if (shouldAnimate) {
        playLanternAwakenChime(audioEnabled);
      }

      const animationDelayPromise = shouldAnimate
        ? new Promise<void>((resolve) => window.setTimeout(resolve, 850))
        : Promise.resolve();

      let lockHandle: CrossTabLockHandle | null = null;
      const restorePhaseOnExit = () => {
        setPhase(activeTicketRef.current ? 'revealed' : 'idle');
      };

      try {
        if (serverBacked) {
          // 1. Acquire campaign-specific claim lock (separate from origin-wide session init lock).
          const lockOutcome = await acquireCrossTabLock({
            lockKey: claimLockKey,
            ownerId: tabOwnerIdRef.current,
            waitTimeoutMs: CLAIM_LOCK_WAIT_TIMEOUT_MS,
            syncChannelName: syncEventKey,
          });

          if (!lockOutcome.acquired && lockOutcome.reason === 'contended_timeout') {
            const contendedProbe = await requestSessionEndpoint({
              readOnly: true,
              timeoutMs: SESSION_INIT_FETCH_TIMEOUT_MS,
            });
            if (contendedProbe) {
              applySessionData(contendedProbe);
            }
            const contendedDecision = decideClaimActionAfterLockFailure({
              failureReason: 'contended_timeout',
              probeSucceeded: contendedProbe !== null,
              hasActiveRewardAfterSessionCheck: Boolean(contendedProbe?.activeReward),
              canClaimAnother: canSessionProbeClaimAnother(contendedProbe),
              guestCookieEstablished: Boolean(contendedProbe?.guestCookieEstablished),
            });
            if (contendedDecision === 'restore_existing') {
              return;
            }
            restorePhaseOnExit();
            setErrorTestId('bridge-claim-coordination-notice');
            setErrorMessage(
              'Another tab in this browser is currently finalizing your pass. Please wait a moment and try again, or check the other tab.'
            );
            return;
          }

          const effectiveMode = lockOutcome.acquired
            ? lockOutcome.mechanism
            : 'cookie-verified-fallback';
          if (lockOutcome.acquired) {
            lockHandle = lockOutcome;
          }
          setCoordinationMode(effectiveMode);

          // 2. UNIVERSAL COOKIE PERSISTENCE VERIFICATION (Phase 3F.3.2 / EDGE-2A & EDGE-2B,
          //    updated in Phase 3F.9.2 so eligible post-cooldown repeat claims NEVER loop):
          // Applies across Web Locks, localStorage fallback, storage unavailable, AND previously
          // established sessions — NEVER trusts a cached client-side boolean.
          let probeData = await requestSessionEndpoint({
            readOnly: true,
            timeoutMs: SESSION_INIT_FETCH_TIMEOUT_MS,
          });
          if (probeData) {
            applySessionData(probeData, { preserveActivatingPhase: true });
          }

          let decision = evaluatePreClaimSessionVerification({
            probeSucceeded: probeData !== null,
            hasActiveReward: Boolean(probeData?.activeReward),
            canClaimAnother: canSessionProbeClaimAnother(probeData),
            guestCookieEstablished: Boolean(probeData?.guestCookieEstablished),
            alreadyAttemptedReinit: false,
          });

          if (decision === 'reinit_and_reverify') {
            // Attempt ONE origin-locked session initialization (recovers if cookies were just enabled
            // or a prior guest session expired), then re-verify with a fresh read-only probe.
            const reinitRes = await initializeOriginGuestSession();
            if (reinitRes.data) {
              applySessionData(reinitRes.data, { preserveActivatingPhase: true });
              if (reinitRes.data.activeReward && !canSessionProbeClaimAnother(reinitRes.data)) {
                setPhase('revealed');
                return;
              }
            }
            if (reinitRes.status === 'contended_timeout') {
              restorePhaseOnExit();
              setErrorTestId('bridge-claim-coordination-notice');
              setErrorMessage(
                'Another tab in this browser is currently setting up your guest session. Please wait a moment and try again.'
              );
              return;
            }

            probeData = await requestSessionEndpoint({
              readOnly: true,
              timeoutMs: SESSION_INIT_FETCH_TIMEOUT_MS,
            });
            if (probeData) {
              applySessionData(probeData, { preserveActivatingPhase: true });
            }

            decision = evaluatePreClaimSessionVerification({
              probeSucceeded: probeData !== null,
              hasActiveReward: Boolean(probeData?.activeReward),
              canClaimAnother: canSessionProbeClaimAnother(probeData),
              guestCookieEstablished: Boolean(probeData?.guestCookieEstablished),
              alreadyAttemptedReinit: true,
            });
          }

          if (decision === 'restore_existing') {
            setPhase('revealed');
            return;
          }

          if (decision === 'block_verify_error') {
            restorePhaseOnExit();
            setErrorTestId('bridge-session-verify-error');
            setErrorMessage(
              'We could not verify your browser session due to a connection interruption. Nothing was issued or charged — please try again.'
            );
            return;
          }

          if (decision === 'block_cookies_required') {
            restorePhaseOnExit();
            setCoordinationMode('cookies_blocked');
            setShowCookiesRetryAction(true);
            setErrorTestId('bridge-cookies-required-notice');
            setErrorMessage(
              'Cookies appear to be blocked in this browser, so your reward pass cannot be saved or recovered later. Please enable cookies for this site (or open in a standard browser tab) and tap Retry below.'
            );
            return;
          }

          // Verified established signed guest cookie — now proceed to server-enforced POST /claim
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
            if (data.reason === 'inventory_exhausted' || data.reason === 'exposure_limit_reached') {
              setInventoryExhausted(true);
              setClaimAvailability({
                canClaim: false,
                status: 'inventory_exhausted',
                nextEligibleAtIso: null,
                remainingCooldownSeconds: 0,
                headline: 'All Promotional Passes Claimed',
                message:
                  data.error ||
                  'All passes for this promotional window have been claimed.',
              });
            }
            if (data.reason === 'campaign_paused') {
              setCampaignStatus('paused');
              setClaimAvailability({
                canClaim: false,
                status: 'campaign_paused',
                nextEligibleAtIso: null,
                remainingCooldownSeconds: 0,
                headline: 'Campaign Temporarily Paused',
                message:
                  data.error || 'This campaign is temporarily paused by the business.',
              });
            } else if (data.reason === 'campaign_not_in_date_range') {
              const startsMs = Date.parse(config.campaign.startsAtIso);
              const beforeStart = Number.isFinite(startsMs) && Date.now() < startsMs;
              if (beforeStart) {
                setClaimAvailability({
                  canClaim: false,
                  status: 'campaign_not_started',
                  nextEligibleAtIso: config.campaign.startsAtIso,
                  remainingCooldownSeconds: Math.max(0, Math.ceil((startsMs - Date.now()) / 1000)),
                  headline: 'Promotion Starts Soon',
                  message:
                    data.error ||
                    'This promotional campaign has not started yet. Check back once the scheduled launch window opens.',
                });
              } else {
                setCampaignStatus('ended');
                setClaimAvailability({
                  canClaim: false,
                  status: 'campaign_ended',
                  nextEligibleAtIso: null,
                  remainingCooldownSeconds: 0,
                  headline: 'Promotional Window Ended',
                  message:
                    data.error || 'This campaign is outside its active promotional dates.',
                });
              }
            } else if (data.reason === 'campaign_inactive') {
              setCampaignStatus('ended');
              setClaimAvailability({
                canClaim: false,
                status: 'campaign_ended',
                nextEligibleAtIso: null,
                remainingCooldownSeconds: 0,
                headline: 'Promotional Window Ended',
                message:
                  data.error || 'This campaign is no longer active.',
              });
            }
            if (
              data.reason === 'guest_session_required' ||
              data.reason === 'guest_session_expired'
            ) {
              restorePhaseOnExit();
              setCoordinationMode('cookies_blocked');
              setShowCookiesRetryAction(true);
              setErrorTestId('bridge-cookies-required-notice');
              setErrorMessage(
                data.error ||
                  'Cookies must be enabled in this browser so your reward pass can be saved. Please enable cookies and tap Retry below.'
              );
              return;
            }
            setPhase(hadExistingTicket ? 'revealed' : 'idle');
            setErrorTestId('bridge-claim-error');
            setErrorMessage(
              data.error || 'We could not issue a reward right now. Please try again.'
            );
            return;
          }

          setServerNowIso(data.serverNowIso ?? new Date().toISOString());
          setActiveTicket(data.reward);
          setAllTickets(data.existingRewards ?? [data.reward]);
          setCooldown(data.cooldown ?? null);
          setClaimAvailability(data.claimAvailability ?? null);
          setStagingCooldownOverride(data.stagingCooldownOverride ?? null);
          setPersistenceNotice(
            data.newlyIssued
              ? hadExistingTicket
                ? 'New reward pass issued! Your previous pass remains saved below.'
                : null
              : 'Your reward is still here!'
          );
          setPhase('revealed');
          playRewardRevealChime(audioEnabled);

          // Notify any other open tabs in the same browser
          try {
            window.localStorage.setItem(syncEventKey, String(Date.now()));
          } catch {
            // ignore storage errors in restricted contexts
          }
          try {
            if (typeof BroadcastChannel !== 'undefined') {
              const ch = new BroadcastChannel(syncEventKey);
              ch.postMessage({ type: 'claimed', issuedRewardId: data.reward.issuedRewardId });
              ch.close();
            }
          } catch {
            // ignore channel errors in restricted contexts
          }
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
        restorePhaseOnExit();
        setErrorTestId('bridge-claim-error');
        setErrorMessage(
          'Connection error while claiming your reward. Nothing was charged — please try again.'
        );
      } finally {
        if (lockHandle) {
          lockHandle.release();
        }
        claimInFlightRef.current = false;
        setIsSubmittingClaim(false);
      }
    },
    [
      applySessionData,
      audioEnabled,
      claimLockKey,
      config,
      initializeOriginGuestSession,
      reducedMotion,
      requestSessionEndpoint,
      serverBacked,
      syncEventKey,
    ]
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
      <main
        data-coordination-mode={coordinationMode}
        className="mx-auto max-w-lg px-4 pb-10 pt-5 sm:px-6 sm:pt-8"
      >
        {/* Staging-Only Temporary Cooldown Override Notice (Phase 3F.12.1 — NEVER rendered in production) */}
        {previewEnvironment !== 'production' && stagingCooldownOverride?.active && (
          <div
            role="status"
            data-testid="bridge-staging-cooldown-override-notice"
            className="mb-3 rounded-2xl border border-amber-400 bg-amber-50 px-4 py-2.5 text-center text-amber-950 shadow-sm"
          >
            <p className="text-xs font-extrabold tracking-wide">
              {stagingCooldownOverride.noticeText}
            </p>
            <p className="mt-0.5 text-[11px] leading-snug text-amber-900">
              Staging acceptance testing only · Original 24-hour cooldown restores automatically on{' '}
              <strong>
                {formatEligibleDateTime(
                  stagingCooldownOverride.expiresAtIso,
                  config.location.businessTimezone
                )}
              </strong>
              . Single-use redemption, one active pass, and inventory limits remain enforced.
            </p>
          </div>
        )}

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
                cooldownNextEligibleAtIso={
                  claimAvailability?.nextEligibleAtIso ?? cooldown?.nextEligibleAtIso ?? null
                }
                serverNowIso={serverNowIso}
                isRefreshingStatus={isRefreshingStatus}
                onRefreshStatus={serverBacked ? () => fetchServerSession(false) : undefined}
                onCooldownElapsed={serverBacked ? () => void fetchServerSession(true) : undefined}
                onReplayAnimation={
                  config.campaign.experienceTemplate === 'mystery-lantern'
                    ? handleReplayAnimation
                    : undefined
                }
              />

              {/* Error banner preserved cleanly underneath ticket if a subsequent claim fails */}
              {errorMessage && (
                <div
                  role="alert"
                  data-testid={errorTestId}
                  className="rounded-2xl border border-red-300 bg-red-50 px-4 py-3 text-xs font-semibold text-red-900"
                >
                  <p>{errorMessage}</p>
                  {showCookiesRetryAction && (
                    <button
                      type="button"
                      data-testid="bridge-cookies-retry-btn"
                      onClick={() => executeClaim(false)}
                      className="mt-2.5 min-h-[40px] rounded-xl bg-red-900 px-4 py-2 text-xs font-bold text-white transition hover:bg-red-800"
                    >
                      Retry After Enabling Cookies
                    </button>
                  )}
                </div>
              )}

              {/* Server-authoritative post-claim / repeat-eligibility status cards (Phase 3F.9.2) */}
              {serverBacked &&
                (() => {
                  const effectiveAvailability: CustomerClaimAvailability =
                    claimAvailability ??
                    (cooldown?.reason === 'one_per_campaign_reached'
                      ? {
                          canClaim: false,
                          status: 'one_per_campaign_reached',
                          nextEligibleAtIso: null,
                          remainingCooldownSeconds: 0,
                          headline: 'One Reward Per Campaign',
                          message:
                            'This promotion is limited to one reward per participant, and you have already received your permitted reward.',
                        }
                      : cooldown?.reason === 'cooldown_active'
                        ? {
                            canClaim: false,
                            status: 'cooldown_active',
                            nextEligibleAtIso: cooldown.nextEligibleAtIso,
                            remainingCooldownSeconds: cooldown.remainingCooldownSeconds,
                            headline: 'Cooldown Active',
                            message: cooldown.friendlyMessage,
                          }
                        : campaignStatus === 'paused'
                          ? {
                              canClaim: false,
                              status: 'campaign_paused',
                              nextEligibleAtIso: null,
                              remainingCooldownSeconds: 0,
                              headline: 'Campaign Temporarily Paused',
                              message:
                                'New reward claims are temporarily paused by the business.',
                            }
                          : campaignStatus === 'ended'
                            ? {
                                canClaim: false,
                                status: 'campaign_ended',
                                nextEligibleAtIso: null,
                                remainingCooldownSeconds: 0,
                                headline: 'Promotional Window Ended',
                                message:
                                  'This promotional campaign has concluded and is no longer issuing new passes.',
                              }
                            : inventoryExhausted
                              ? {
                                  canClaim: false,
                                  status: 'inventory_exhausted',
                                  nextEligibleAtIso: null,
                                  remainingCooldownSeconds: 0,
                                  headline: 'All Promotional Passes Claimed',
                                  message:
                                    'All passes for this promotional window have been claimed.',
                                }
                              : cooldown?.canClaimNew
                                ? {
                                    canClaim: true,
                                    status: 'eligible',
                                    nextEligibleAtIso: null,
                                    remainingCooldownSeconds: 0,
                                    headline: 'Ready for Your Next Offer',
                                    message: 'Your next participation window is open!',
                                  }
                                : {
                                    canClaim: false,
                                    status: 'outstanding_reward_active',
                                    nextEligibleAtIso: null,
                                    remainingCooldownSeconds: 0,
                                    headline: 'Current Pass Active',
                                    message:
                                      'Your current pass is still saved and ready to redeem before claiming another.',
                                  });

                  const isTerminalTicket = activeTicket.effectiveStatus !== 'available';

                  // State 3: Eligible for a legitimate subsequent claim
                  if (effectiveAvailability.canClaim) {
                    return (
                      <div
                        data-testid="bridge-repeat-status-eligible"
                        className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-center text-slate-900"
                      >
                        <p className="text-xs font-semibold text-emerald-900">
                          Your next participation window is open!
                        </p>
                        <button
                          type="button"
                          data-testid="bridge-claim-another-btn"
                          disabled={isSubmittingClaim}
                          onClick={() => executeClaim(false)}
                          className="mt-2 min-h-[42px] rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-60"
                          style={{ backgroundColor: config.merchant.colors.primary }}
                        >
                          {isSubmittingClaim ? 'Claiming New Pass…' : 'Claim Another Offer'}
                        </button>
                      </div>
                    );
                  }

                  // State 2: Redeemed/terminal ticket with active cooldown -> countdown + next eligible date/time + disabled button
                  if (isTerminalTicket && effectiveAvailability.status === 'cooldown_active') {
                    const nextAtReadable = effectiveAvailability.nextEligibleAtIso
                      ? formatEligibleDateTime(
                          effectiveAvailability.nextEligibleAtIso,
                          activeTicket.businessTimezone
                        )
                      : null;
                    return (
                      <div
                        role="status"
                        data-testid="bridge-repeat-status-cooldown"
                        className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-center text-slate-900"
                      >
                        <p className="text-xs font-bold text-amber-950">
                          Next Offer Available After Cooldown
                        </p>
                        <p className="mt-1 text-xs text-amber-900">
                          {cooldownCardRemainingSec > 0 ? (
                            <>
                              Time remaining:{' '}
                              <span className="font-mono font-bold">
                                {formatCooldownRemainingReadable(cooldownCardRemainingSec)}
                              </span>
                            </>
                          ) : (
                            'Checking next eligible window…'
                          )}
                        </p>
                        {nextAtReadable && (
                          <p
                            data-testid="bridge-repeat-next-eligible-datetime"
                            className="mt-0.5 text-xs font-semibold text-amber-950"
                          >
                            Next eligible: {nextAtReadable}
                          </p>
                        )}
                        <button
                          type="button"
                          disabled
                          data-testid="bridge-claim-another-disabled-btn"
                          className="mt-2.5 min-h-[42px] cursor-not-allowed rounded-xl bg-slate-300 px-4 py-2 text-xs font-bold text-slate-600"
                        >
                          Claim Another Offer (Cooldown Active)
                        </button>
                      </div>
                    );
                  }

                  // State 5: Permanently limited campaign (one_per_campaign)
                  if (effectiveAvailability.status === 'one_per_campaign_reached') {
                    return (
                      <div
                        role="status"
                        data-testid="bridge-repeat-status-permanent-limit"
                        className="rounded-2xl border border-slate-200 bg-white p-4 text-center text-slate-900 shadow-sm"
                      >
                        <p className="text-xs font-bold text-slate-900">
                          {effectiveAvailability.headline}
                        </p>
                        <p className="mt-1 text-xs leading-relaxed text-slate-600">
                          {effectiveAvailability.message}
                        </p>
                      </div>
                    );
                  }

                  // State 4: Campaign paused, not started, ended/outside date range, unavailable, or inventory exhausted
                  if (
                    isTerminalTicket &&
                    (effectiveAvailability.status === 'campaign_paused' ||
                      effectiveAvailability.status === 'campaign_not_started' ||
                      effectiveAvailability.status === 'campaign_ended' ||
                      effectiveAvailability.status === 'inventory_exhausted' ||
                      effectiveAvailability.status === 'campaign_unavailable')
                  ) {
                    return (
                      <div
                        role="status"
                        data-testid="bridge-repeat-status-unavailable"
                        className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-center text-slate-900"
                      >
                        <p className="text-xs font-bold text-amber-950">
                          {effectiveAvailability.headline}
                        </p>
                        <p className="mt-1 text-xs leading-relaxed text-amber-900">
                          {effectiveAvailability.message}
                        </p>
                      </div>
                    );
                  }

                  return null;
                })()}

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
          ) : campaignStatus === 'paused' ? (
            <div
              role="status"
              data-testid="bridge-campaign-paused-notice"
              className="rounded-3xl border border-amber-300 bg-white p-6 text-center text-slate-900 shadow-sm"
            >
              <p className="text-base font-bold text-slate-900">Campaign Temporarily Paused</p>
              <p className="mt-1.5 text-sm text-slate-600">
                New reward claims for {config.merchant.businessName} are temporarily paused. If you
                already claimed a pass in this browser, it remains preserved and will be displayed
                here automatically.
              </p>
            </div>
          ) : claimAvailability?.status === 'campaign_not_started' ? (
            <div
              role="status"
              data-testid="bridge-campaign-not-started-notice"
              className="rounded-3xl border border-amber-300 bg-white p-6 text-center text-slate-900 shadow-sm"
            >
              <p className="text-base font-bold text-slate-900">Promotion Starts Soon</p>
              <p className="mt-1.5 text-sm text-slate-600">
                This promotional campaign for {config.merchant.businessName} opens on{' '}
                <strong>
                  {formatEligibleDateTime(
                    config.campaign.startsAtIso,
                    config.location.businessTimezone
                  )}
                </strong>
                . Check back then to claim your pass.
              </p>
            </div>
          ) : campaignStatus === 'ended' || claimAvailability?.status === 'campaign_ended' ? (
            <div
              role="status"
              data-testid="bridge-campaign-ended-notice"
              className="rounded-3xl border border-slate-300 bg-white p-6 text-center text-slate-900 shadow-sm"
            >
              <p className="text-base font-bold text-slate-900">Promotional Window Ended</p>
              <p className="mt-1.5 text-sm text-slate-600">
                This promotional campaign has concluded for new participants. Previously issued
                passes remain visible here according to their expiration timestamp.
              </p>
            </div>
          ) : claimAvailability?.status === 'campaign_unavailable' ? (
            <div
              role="status"
              data-testid="bridge-campaign-unavailable-notice"
              className="rounded-3xl border border-slate-300 bg-white p-6 text-center text-slate-900 shadow-sm"
            >
              <p className="text-base font-bold text-slate-900">Campaign Unavailable</p>
              <p className="mt-1.5 text-sm text-slate-600">
                {claimAvailability.message}
              </p>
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
                  data-testid={errorTestId}
                  className="mb-3 rounded-2xl border border-red-300 bg-red-50 px-4 py-3 text-xs font-semibold text-red-900"
                >
                  <p>{errorMessage}</p>
                  {showCookiesRetryAction && (
                    <button
                      type="button"
                      data-testid="bridge-cookies-retry-btn"
                      onClick={() => executeClaim(false)}
                      className="mt-2.5 min-h-[40px] rounded-xl bg-red-900 px-4 py-2 text-xs font-bold text-white transition hover:bg-red-800"
                    >
                      Retry After Enabling Cookies
                    </button>
                  )}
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

        {/* Environment-Accurate Disclosure Footer (Strictly Gated on isSyntheticPreview, DEF-008) */}
        {config.campaign.isSyntheticPreview && (
          <footer
            data-testid="bridge-preview-disclosure-footer"
            className="mt-6 rounded-2xl border px-4 py-3 text-[11px] leading-relaxed opacity-80"
            style={{
              borderColor: isDarkSurface ? 'rgba(248,250,252,0.14)' : 'rgba(15,23,42,0.12)',
            }}
          >
            {previewEnvironment === 'staging' ? (
              <>
                <strong>Protected Staging Pilot Preview:</strong> {config.merchant.businessName} (
                {config.location.name}, {config.location.cityState}) is running in BaraTrust’s
                isolated staging environment for acceptance testing. No real payments or customer
                accounts are involved.
              </>
            ) : (
              <>
                <strong>Local Development Test Campaign:</strong> {config.merchant.businessName} (
                {config.location.name}, {config.location.cityState}) is a synthetic merchant running
                in isolated local testing mode. No real rewards, payments, or customer accounts are
                involved.
              </>
            )}
          </footer>
        )}
      </main>
    </div>
  );
}
