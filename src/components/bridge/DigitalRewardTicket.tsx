'use client';

import React, { useEffect, useRef, useState } from 'react';
import { formatCentsUsd } from '@/lib/bridge/campaign-config';
import { copyTextToClipboard } from '@/lib/bridge/client-safety';
import { formatCooldownRemainingReadable } from '@/lib/bridge/cooldown';
import type { EffectiveTicketStatus } from '@/lib/bridge/transactions';

export interface DigitalRewardTicketProps {
  merchantName: string;
  merchantLogoText: string;
  locationLabel: string;
  campaignName: string;
  rewardTitle: string;
  rewardSubtitle: string;
  manualCode: string;
  qrDataUrl: string | null;
  minSpendCents: number;
  windowSummaryLabel: string;
  expiresAtIso: string;
  businessTimezone: string;
  status: EffectiveTicketStatus;
  terms: readonly string[];
  primaryColor: string;
  accentColor: string;
  isFictionalDemo?: boolean;
  persistenceNotice?: string | null;
  cooldownNextEligibleAtIso?: string | null;
  serverNowIso?: string | null;
  isRefreshingStatus?: boolean;
  onRefreshStatus?: () => void;
  onCooldownElapsed?: () => void;
  onReplayAnimation?: () => void;
  extraAction?: React.ReactNode;
}

const STATUS_META: Record<
  EffectiveTicketStatus,
  { label: string; bg: string; text: string; border: string; icon: string }
> = {
  available: {
    label: 'Available',
    bg: '#ECFDF5',
    text: '#065F46',
    border: '#6EE7B7',
    icon: '✓',
  },
  redeemed: {
    label: 'Redeemed',
    bg: '#FEF2F2',
    text: '#991B1B',
    border: '#FCA5A5',
    icon: '✕',
  },
  expired: {
    label: 'Expired',
    bg: '#F3F4F6',
    text: '#374151',
    border: '#D1D5DB',
    icon: '⏱',
  },
  cancelled: {
    label: 'Cancelled',
    bg: '#FEF2F2',
    text: '#991B1B',
    border: '#FCA5A5',
    icon: '⊘',
  },
  temporarily_unavailable: {
    label: 'Temporarily Unavailable',
    bg: '#FFFBEB',
    text: '#92400E',
    border: '#FCD34D',
    icon: '!',
  },
};

function formatExpiryReadable(iso: string, timezone: string): string {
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

export default function DigitalRewardTicket({
  merchantName,
  merchantLogoText,
  locationLabel,
  campaignName,
  rewardTitle,
  rewardSubtitle,
  manualCode,
  qrDataUrl,
  minSpendCents,
  windowSummaryLabel,
  expiresAtIso,
  businessTimezone,
  status,
  terms,
  primaryColor,
  accentColor,
  isFictionalDemo = false,
  persistenceNotice,
  cooldownNextEligibleAtIso,
  serverNowIso,
  isRefreshingStatus = false,
  onRefreshStatus,
  onCooldownElapsed,
  onReplayAnimation,
  extraAction,
}: DigitalRewardTicketProps) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [savingImage, setSavingImage] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [remainingCooldownSec, setRemainingCooldownSec] = useState<number>(0);
  const onCooldownElapsedRef = useRef(onCooldownElapsed);
  onCooldownElapsedRef.current = onCooldownElapsed;

  // Live local ticking countdown anchored to serverNowIso (or client clock)
  useEffect(() => {
    if (!cooldownNextEligibleAtIso) {
      setRemainingCooldownSec(0);
      return;
    }
    const targetMs = Date.parse(cooldownNextEligibleAtIso);
    if (!Number.isFinite(targetMs)) {
      setRemainingCooldownSec(0);
      return;
    }
    const serverOffsetMs = serverNowIso ? Date.parse(serverNowIso) - Date.now() : 0;
    let hadPositive = false;
    let notifiedElapsed = false;

    const tick = () => {
      const approxNowMs = Date.now() + serverOffsetMs;
      const diffSec = Math.max(0, Math.ceil((targetMs - approxNowMs) / 1000));
      if (diffSec > 0) {
        hadPositive = true;
      } else if (hadPositive && !notifiedElapsed) {
        notifiedElapsed = true;
        onCooldownElapsedRef.current?.();
      }
      setRemainingCooldownSec(diffSec);
    };

    tick();
    const interval = window.setInterval(tick, 1000);
    return () => window.clearInterval(interval);
  }, [cooldownNextEligibleAtIso, serverNowIso]);

  const statusInfo = STATUS_META[status];
  const expiryReadable = formatExpiryReadable(expiresAtIso, businessTimezone);
  const nextEligibleReadable = cooldownNextEligibleAtIso
    ? formatExpiryReadable(cooldownNextEligibleAtIso, businessTimezone)
    : null;

  const handleCopyCode = async () => {
    const result = await copyTextToClipboard(
      typeof navigator !== 'undefined' ? navigator.clipboard : null,
      manualCode
    );
    // Never falsely claim "Copied!" when clipboard access is blocked or unavailable (DEF-007)
    setCopyStatus(result);
    window.setTimeout(() => setCopyStatus('idle'), result === 'copied' ? 2200 : 3500);
  };

  /**
   * Generates a crisp local PNG ticket image on an offscreen <canvas> with zero external requests.
   */
  const handleSaveTicketImage = async () => {
    if (!qrDataUrl || typeof window === 'undefined') return;
    setSavingImage(true);
    setSaveMessage(null);

    try {
      const canvas = document.createElement('canvas');
      canvas.width = 720;
      canvas.height = 1040;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');

      // Background
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Top branded header band
      ctx.fillStyle = primaryColor || '#0F3D2E';
      ctx.fillRect(0, 0, canvas.width, 150);

      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 30px Georgia, serif';
      ctx.fillText(merchantName.slice(0, 38), 40, 68);
      ctx.font = '600 18px system-ui, sans-serif';
      ctx.fillStyle = '#E2E8F0';
      ctx.fillText(`${campaignName} • ${locationLabel}`.slice(0, 62), 40, 108);

      // Status pill
      ctx.fillStyle = statusInfo.bg;
      ctx.fillRect(40, 178, 260, 40);
      ctx.strokeStyle = statusInfo.border;
      ctx.lineWidth = 2;
      ctx.strokeRect(40, 178, 260, 40);
      ctx.fillStyle = statusInfo.text;
      ctx.font = 'bold 18px system-ui, sans-serif';
      ctx.fillText(`${statusInfo.icon} Status: ${statusInfo.label}`, 56, 205);

      // Reward title
      ctx.fillStyle = '#0F172A';
      ctx.font = 'bold 28px Georgia, serif';
      ctx.fillText(rewardTitle.slice(0, 44), 40, 268);

      // Draw QR centered
      const qrImg = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = qrDataUrl;
      });

      const qrSize = 360;
      const qrX = Math.floor((canvas.width - qrSize) / 2);
      const qrY = 296;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(qrX - 16, qrY - 16, qrSize + 32, qrSize + 32);
      ctx.strokeStyle = '#CBD5E1';
      ctx.lineWidth = 2;
      ctx.strokeRect(qrX - 16, qrY - 16, qrSize + 32, qrSize + 32);
      ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);

      // Manual code box
      ctx.fillStyle = '#F8FAFC';
      ctx.fillRect(40, 692, 640, 82);
      ctx.strokeStyle = '#94A3B8';
      ctx.strokeRect(40, 692, 640, 82);
      ctx.fillStyle = '#475569';
      ctx.font = 'bold 14px system-ui, sans-serif';
      ctx.fillText('MANUAL REDEMPTION CODE', 240, 718);
      ctx.fillStyle = '#0F172A';
      ctx.font = 'bold 30px monospace';
      ctx.fillText(manualCode, 205, 756);

      // Key terms
      ctx.fillStyle = '#1E293B';
      ctx.font = '600 17px system-ui, sans-serif';
      ctx.fillText(
        `Minimum Purchase: ${minSpendCents > 0 ? `${formatCentsUsd(minSpendCents)} pre-discount` : 'None'}`,
        40,
        822
      );
      ctx.fillText(`Eligible Hours: ${windowSummaryLabel.slice(0, 56)}`, 40, 854);
      ctx.fillText(`Expires: ${expiryReadable.slice(0, 56)}`, 40, 886);

      // Live verification caveat
      ctx.fillStyle = '#64748B';
      ctx.font = '500 14px system-ui, sans-serif';
      ctx.fillText(
        'Note: A saved screenshot may show an older status. Current eligibility is',
        40,
        944
      );
      ctx.fillText(
        'always verified live by the merchant system at redemption.',
        40,
        966
      );

      if (isFictionalDemo) {
        ctx.fillStyle = '#92400E';
        ctx.font = 'bold 15px system-ui, sans-serif';
        ctx.fillText('DEMONSTRATION ONLY — NO REAL REWARD OR CASH VALUE', 40, 1008);
      }

      const dataUrl = canvas.toDataURL('image/png');
      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = `reward-ticket-${manualCode.toLowerCase()}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setSaveMessage('Saved reward pass image to your device.');
    } catch {
      setSaveMessage('Tip: Take a screenshot or bookmark this page to keep your reward handy.');
    } finally {
      setSavingImage(false);
    }
  };

  return (
    <section
      aria-label="Digital reward ticket"
      data-testid="bridge-digital-reward-ticket"
      className="overflow-hidden rounded-3xl border bg-white text-slate-900 shadow-xl"
      style={{ borderColor: accentColor }}
    >
      {/* Compact Brand Header — wraps gracefully on narrow phones so merchant & campaign names stay legible */}
      <div
        className="flex flex-wrap items-start justify-between gap-2.5 px-4 py-3.5 text-white sm:flex-nowrap sm:items-center sm:px-5"
        style={{ backgroundColor: primaryColor }}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl font-serif text-sm font-bold"
            style={{ backgroundColor: accentColor, color: '#111827' }}
            aria-hidden="true"
          >
            {merchantLogoText}
          </span>
          <div className="min-w-0 flex-1">
            <p
              data-testid="bridge-ticket-merchant-name"
              className="break-words text-sm font-bold leading-snug text-white"
            >
              {merchantName}
            </p>
            <p
              data-testid="bridge-ticket-campaign-name"
              className="break-words text-xs leading-snug text-white/85"
            >
              {campaignName}
            </p>
          </div>
        </div>

        <span
          data-testid="bridge-ticket-status-badge"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold"
          style={{
            backgroundColor: statusInfo.bg,
            color: statusInfo.text,
            borderColor: statusInfo.border,
          }}
        >
          <span aria-hidden="true">{statusInfo.icon}</span>
          <span>{statusInfo.label}</span>
        </span>
      </div>

      {/* Persistence / Cooldown Banner (friendly, non-obstructive, live ticking) */}
      {(persistenceNotice || remainingCooldownSec > 0) && (
        <div
          data-testid="bridge-cooldown-banner"
          className="border-b border-slate-200 bg-slate-50 px-5 py-2.5 text-xs text-slate-700"
        >
          {persistenceNotice && <p className="font-semibold text-slate-900">{persistenceNotice}</p>}
          {remainingCooldownSec > 0 && (
            <p className="mt-0.5 text-slate-600">
              You can claim another reward in{' '}
              <span
                data-testid="bridge-cooldown-countdown"
                className="font-mono font-bold text-slate-900"
              >
                {formatCooldownRemainingReadable(remainingCooldownSec)}
              </span>
              {nextEligibleReadable && (
                <>
                  {' '}
                  (next eligible:{' '}
                  <span
                    data-testid="bridge-cooldown-next-eligible"
                    className="font-semibold text-slate-900"
                  >
                    {nextEligibleReadable}
                  </span>
                  )
                </>
              )}
              .
            </p>
          )}
        </div>
      )}

      {/* Main Ticket Body — QR Code Immediately Visible Above the Fold */}
      <div className="px-5 pb-5 pt-4 sm:px-6">
        <div className="text-center">
          <h2
            className="font-serif text-2xl font-bold leading-snug"
            style={{ color: primaryColor }}
          >
            {rewardTitle}
          </h2>
          {rewardSubtitle && (
            <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">{rewardSubtitle}</p>
          )}
        </div>

        {/* High-Contrast QR Centerpiece */}
        <div className="mt-4 flex flex-col items-center">
          <div
            className={`relative rounded-2xl border-2 bg-white p-4 shadow-sm ${
              status !== 'available' ? 'opacity-55' : ''
            }`}
            style={{ borderColor: status === 'available' ? accentColor : '#CBD5E1' }}
          >
            {qrDataUrl ? (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                src={qrDataUrl}
                alt={`Scannable QR code for ${rewardTitle}. Manual fallback code: ${manualCode}`}
                data-testid="bridge-reward-qr"
                width={232}
                height={232}
                style={{ imageRendering: 'pixelated' }}
                className="block h-[220px] w-[220px] bg-white sm:h-[232px] sm:w-[232px]"
              />
            ) : (
              <div
                className="flex h-[220px] w-[220px] items-center justify-center rounded-xl bg-slate-100 text-xs font-semibold text-slate-500"
                role="status"
              >
                Generating QR pass…
              </div>
            )}

            {status !== 'available' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-2xl bg-white/75">
                <span
                  className="rounded-xl border-2 px-4 py-1.5 text-sm font-extrabold uppercase tracking-wider shadow-sm"
                  style={{
                    backgroundColor: statusInfo.bg,
                    color: statusInfo.text,
                    borderColor: statusInfo.border,
                  }}
                >
                  {statusInfo.label}
                </span>
              </div>
            )}
          </div>

          <p className="mt-2 text-xs font-medium text-slate-500">
            {status === 'available'
              ? 'Show this QR code to staff at checkout'
              : status === 'redeemed'
                ? 'This reward has already been redeemed.'
                : status === 'temporarily_unavailable'
                  ? 'Campaign is temporarily paused — check back soon.'
                  : 'This reward is no longer active for redemption.'}
          </p>
        </div>

        {/* Human-Readable Manual Fallback Code */}
        <div className="mt-3.5 flex items-center justify-between gap-3 rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
              Manual Fallback Code
            </p>
            <p
              data-testid="bridge-manual-code"
              className="mt-0.5 truncate font-mono text-lg font-extrabold tracking-wider text-slate-900"
            >
              {manualCode}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCopyCode}
            data-testid="bridge-copy-code-btn"
            className="min-h-[40px] shrink-0 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-bold text-slate-800 transition hover:bg-slate-100"
          >
            {copyStatus === 'copied'
              ? 'Copied!'
              : copyStatus === 'failed'
                ? 'Copy Unavailable'
                : 'Copy Code'}
          </button>
        </div>
        {copyStatus === 'failed' && (
          <p
            role="status"
            data-testid="bridge-copy-failed-notice"
            className="mt-1.5 text-center text-xs font-medium text-amber-800"
          >
            Clipboard access was blocked by your browser — select and copy the code above manually.
          </p>
        )}

        {/* Action Row: Save Reward + Refresh Status + Optional Replay */}
        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleSaveTicketImage}
            disabled={!qrDataUrl || savingImage}
            className="min-h-[44px] flex-1 rounded-xl px-4 py-2.5 text-xs font-bold text-white shadow-sm transition hover:opacity-95 disabled:opacity-60"
            style={{ backgroundColor: primaryColor }}
          >
            {savingImage ? 'Saving…' : 'Save Reward Image'}
          </button>

          {onRefreshStatus && (
            <button
              type="button"
              onClick={onRefreshStatus}
              disabled={isRefreshingStatus}
              data-testid="bridge-refresh-status-btn"
              className="min-h-[44px] rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-bold text-slate-800 transition hover:bg-slate-50 disabled:opacity-60"
            >
              {isRefreshingStatus ? 'Checking…' : 'Refresh Status'}
            </button>
          )}

          {onReplayAnimation && (
            <button
              type="button"
              onClick={onReplayAnimation}
              className="min-h-[44px] rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-bold text-slate-800 transition hover:bg-slate-50"
            >
              Replay Animation
            </button>
          )}
        </div>

        {extraAction && <div className="mt-2.5">{extraAction}</div>}

        {saveMessage && (
          <p className="mt-2 text-center text-xs font-medium text-emerald-800">{saveMessage}</p>
        )}

        {/* Essential Terms Grid */}
        <dl className="mt-4 grid grid-cols-1 gap-2.5 rounded-2xl bg-slate-50 p-3.5 text-xs sm:grid-cols-2">
          <div>
            <dt className="font-bold uppercase tracking-wide text-slate-500">Minimum Purchase</dt>
            <dd className="mt-0.5 font-semibold text-slate-900">
              {minSpendCents > 0 ? `${formatCentsUsd(minSpendCents)} pre-discount` : 'No minimum'}
            </dd>
          </div>
          <div>
            <dt className="font-bold uppercase tracking-wide text-slate-500">Eligible Hours</dt>
            <dd className="mt-0.5 font-semibold text-slate-900">{windowSummaryLabel}</dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="font-bold uppercase tracking-wide text-slate-500">Expires</dt>
            <dd className="mt-0.5 font-semibold text-slate-900">{expiryReadable}</dd>
          </div>
        </dl>

        {terms.length > 0 && (
          <ul className="mt-3 space-y-1 text-xs leading-relaxed text-slate-600">
            {terms.map((t) => (
              <li key={t}>• {t}</li>
            ))}
          </ul>
        )}

        {/* Honest Screenshot Verification Caveat */}
        <p className="mt-3.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-600">
          <strong>Important:</strong> A saved image or screenshot may show an older status. Current
          reward eligibility is always verified live by the merchant system when scanned.
        </p>
      </div>
    </section>
  );
}
