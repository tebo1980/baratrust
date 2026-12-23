import React from 'react';
import Link from 'next/link';

export type LanternRevealPhase = 'idle' | 'illuminating' | 'revealed';

/**
 * Handcrafted Lantern Lane brass emblem (adapted from BaraTrust Bridge Phase 2.1).
 */
export function LanternLaneMark({ className = 'w-10 h-10' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <radialGradient id="llLogoGlowPub" cx="50%" cy="46%" r="50%">
          <stop offset="0%" stopColor="#FDE68A" stopOpacity="0.95" />
          <stop offset="65%" stopColor="#F59E0B" stopOpacity="0.65" />
          <stop offset="100%" stopColor="#B45309" stopOpacity="0.1" />
        </radialGradient>
      </defs>
      <rect
        x="2"
        y="2"
        width="44"
        height="44"
        rx="13"
        fill="#1B2435"
        stroke="#F59E0B"
        strokeOpacity="0.45"
        strokeWidth="1.5"
      />
      <circle cx="24" cy="24" r="14" fill="url(#llLogoGlowPub)" />
      <path
        d="M19 11.5C19 9.3 21.2 7.5 24 7.5C26.8 7.5 29 9.3 29 11.5"
        stroke="#FCD34D"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <rect x="17.5" y="11.5" width="13" height="3" rx="1.5" fill="#F59E0B" />
      <path
        d="M16.5 14.5H31.5C33.5 19.2 33.5 27.3 31.5 32H16.5C14.5 27.3 14.5 19.2 16.5 14.5Z"
        fill="#FEF3C7"
        fillOpacity="0.92"
        stroke="#D97706"
        strokeWidth="1.4"
      />
      <path
        d="M24 17.5L28 23.25L24 29L20 23.25L24 17.5Z"
        fill="#F59E0B"
        fillOpacity="0.45"
        stroke="#B45309"
        strokeWidth="1"
      />
      <circle cx="24" cy="23.25" r="2" fill="#FFFBEB" />
      <rect x="18" y="32" width="12" height="2.6" rx="1.3" fill="#D97706" />
      <path d="M24 34.6V40" stroke="#FBBF24" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="24" cy="36.2" r="1.4" fill="#FDE68A" />
    </svg>
  );
}

/**
 * Original handcrafted SVG artwork for Lantern Lane's "Mystery Lantern".
 * Warm evening hospitality aesthetic with gentle golden glow and filigree.
 */
export function LanternArtwork({
  phase,
  reducedMotion,
  idPrefix = 'lantern',
  sizeClass = 'h-48 w-40 sm:h-52 sm:w-44',
}: {
  phase: LanternRevealPhase;
  reducedMotion: boolean;
  idPrefix?: string;
  sizeClass?: string;
}) {
  const isIlluminating = phase === 'illuminating';
  const isRevealed = phase === 'revealed';

  const swayClass =
    reducedMotion || isIlluminating ? '' : isRevealed ? 'lantern-sway-gentle' : 'lantern-sway';
  const haloClass = reducedMotion
    ? ''
    : isIlluminating
      ? 'lantern-halo-bloom'
      : isRevealed
        ? 'lantern-halo-radiant'
        : 'lantern-halo-breathe';

  const paperGradId = `${idPrefix}-paper`;
  const heartGradId = `${idPrefix}-heart`;
  const brassGradId = `${idPrefix}-brass`;
  const tasselGradId = `${idPrefix}-tassel`;

  return (
    <div className="relative flex items-center justify-center select-none">
      {/* Ambient radial light aura behind lantern */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute rounded-full transition-all duration-700 ${haloClass}`}
        style={{
          width: isIlluminating ? '230px' : isRevealed ? '205px' : '178px',
          height: isIlluminating ? '230px' : isRevealed ? '205px' : '178px',
          background: isIlluminating
            ? 'radial-gradient(circle, rgba(254, 243, 199, 0.52) 0%, rgba(245, 158, 11, 0.28) 42%, rgba(20, 184, 166, 0.08) 70%, transparent 100%)'
            : isRevealed
              ? 'radial-gradient(circle, rgba(253, 230, 138, 0.42) 0%, rgba(245, 158, 11, 0.2) 50%, transparent 78%)'
              : 'radial-gradient(circle, rgba(253, 230, 138, 0.28) 0%, rgba(245, 158, 11, 0.12) 52%, transparent 76%)',
        }}
      />

      {/* Rising golden firefly motes (hidden when reducedMotion is active) */}
      {!reducedMotion && (isIlluminating || isRevealed) && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-visible"
        >
          <span
            className="lantern-mote absolute left-[24%] top-[48%] h-2 w-2 rounded-full bg-amber-200/90"
            style={{ animationDelay: '0ms', filter: 'blur(0.5px)' }}
          />
          <span
            className="lantern-mote absolute right-[23%] top-[44%] h-1.5 w-1.5 rounded-full bg-yellow-100"
            style={{ animationDelay: '220ms' }}
          />
          <span
            className="lantern-mote absolute left-[35%] top-[32%] h-1.5 w-1.5 rounded-full bg-teal-200/80"
            style={{ animationDelay: '420ms' }}
          />
          <span
            className="lantern-mote absolute right-[32%] top-[56%] h-2 w-2 rounded-full bg-amber-300/90"
            style={{ animationDelay: '140ms', filter: 'blur(0.5px)' }}
          />
          <span
            className="lantern-mote absolute left-[48%] top-[28%] h-1.5 w-1.5 rounded-full bg-amber-100"
            style={{ animationDelay: '340ms' }}
          />
        </div>
      )}

      {/* Main SVG Mystery Lantern */}
      <svg
        viewBox="0 0 240 290"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={`relative z-10 ${sizeClass} drop-shadow-[0_14px_28px_rgba(0,0,0,0.48)] transition-transform duration-500 ${swayClass} ${
          isIlluminating ? 'scale-[1.04]' : ''
        }`}
        role="img"
        aria-label={
          isIlluminating
            ? 'Glowing Mystery Lantern illuminating with warm golden light'
            : isRevealed
              ? 'Open glowing Mystery Lantern radiating golden evening light'
              : 'Lantern Lane Mystery Lantern suspended in warm twilight'
        }
      >
        <defs>
          <radialGradient id={paperGradId} cx="50%" cy="46%" r="54%">
            <stop offset="0%" stopColor={isIlluminating || isRevealed ? '#FFFDF5' : '#FEF3C7'} />
            <stop offset="45%" stopColor={isIlluminating || isRevealed ? '#FCD34D' : '#FBBF24'} />
            <stop offset="82%" stopColor={isIlluminating || isRevealed ? '#F59E0B' : '#D97706'} />
            <stop offset="100%" stopColor="#92400E" />
          </radialGradient>

          <radialGradient id={heartGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.98" />
            <stop offset="45%" stopColor="#FEF08A" stopOpacity="0.88" />
            <stop offset="100%" stopColor="#F59E0B" stopOpacity="0" />
          </radialGradient>

          <linearGradient id={brassGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#78350F" />
            <stop offset="28%" stopColor="#D97706" />
            <stop offset="52%" stopColor="#FDE68A" />
            <stop offset="76%" stopColor="#B45309" />
            <stop offset="100%" stopColor="#6B2F0C" />
          </linearGradient>

          <linearGradient id={tasselGradId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#F59E0B" />
            <stop offset="60%" stopColor="#B45309" />
            <stop offset="100%" stopColor="#7C2D12" />
          </linearGradient>
        </defs>

        <g opacity={isIlluminating || isRevealed ? 0.95 : 0.45} className="transition-opacity duration-500">
          <path d="M40 74L42.5 80L48.5 82.5L42.5 85L40 91L37.5 85L31.5 82.5L37.5 80L40 74Z" fill="#FDE68A" />
          <path d="M202 68L204 72.5L208.5 74.5L204 76.5L202 81L200 76.5L195.5 74.5L200 72.5L202 68Z" fill="#99F6E4" />
          <circle cx="52" cy="184" r="2.2" fill="#FCD34D" />
          <circle cx="192" cy="176" r="2.5" fill="#FDE68A" />
        </g>

        <line x1="120" y1="4" x2="120" y2="28" stroke="#94A3B8" strokeOpacity="0.65" strokeWidth="2.4" strokeLinecap="round" />
        <circle cx="120" cy="34" r="7" stroke={`url(#${brassGradId})`} strokeWidth="3.2" fill="none" />

        <path
          d="M90 56C92 41 104 34 120 34C136 34 148 41 150 56"
          stroke={`url(#${brassGradId})`}
          strokeWidth="3.2"
          strokeLinecap="round"
        />

        <path d="M78 66C84 54 100 49 120 49C140 49 156 54 162 66H78Z" fill={`url(#${brassGradId})`} />
        <rect x="72" y="64" width="96" height="9" rx="4.5" fill={`url(#${brassGradId})`} />
        <line x1="78" y1="68.5" x2="162" y2="68.5" stroke="#FEF3C7" strokeOpacity="0.45" strokeWidth="1.2" />

        <path
          d="M78 73C56 104 54 162 78 198H162C186 162 184 104 162 73H78Z"
          fill={`url(#${paperGradId})`}
          stroke="#B45309"
          strokeWidth="2.2"
        />

        <path d="M96 73C81 106 80 160 96 198" stroke="#92400E" strokeOpacity="0.34" strokeWidth="1.8" fill="none" />
        <path d="M144 73C159 106 160 160 144 198" stroke="#92400E" strokeOpacity="0.34" strokeWidth="1.8" fill="none" />
        <line x1="120" y1="73" x2="120" y2="198" stroke="#92400E" strokeOpacity="0.22" strokeWidth="1.4" />
        <path d="M66 112C86 118 154 118 174 112" stroke="#92400E" strokeOpacity="0.24" strokeWidth="1.3" />
        <path d="M66 158C86 164 154 164 174 158" stroke="#92400E" strokeOpacity="0.24" strokeWidth="1.3" />

        <circle
          cx="120"
          cy="136"
          r={isIlluminating ? 46 : isRevealed ? 40 : 30}
          fill={`url(#${heartGradId})`}
          className="transition-all duration-700"
        />

        <g className="transition-all duration-500">
          <path
            d="M120 104L142 136L120 168L98 136L120 104Z"
            fill={isIlluminating || isRevealed ? '#FFFBEB' : '#FEF3C7'}
            fillOpacity={isIlluminating || isRevealed ? '0.68' : '0.35'}
            stroke="#92400E"
            strokeOpacity="0.55"
            strokeWidth="1.6"
          />
          <path
            d="M120 116L133 136L120 156L107 136L120 116Z"
            fill={isIlluminating || isRevealed ? '#FFFFFF' : '#FDE68A'}
            fillOpacity={isIlluminating || isRevealed ? '0.95' : '0.78'}
          />
          {isRevealed ? (
            <path
              d="M120 123L123.5 132.5L133 136L123.5 139.5L120 149L116.5 139.5L107 136L116.5 132.5L120 123Z"
              fill="#D97706"
            />
          ) : (
            <circle
              cx="120"
              cy="136"
              r={isIlluminating ? 7.5 : 5.5}
              fill={isIlluminating ? '#FFFFFF' : '#F59E0B'}
              className="transition-all duration-300"
            />
          )}
        </g>

        <rect x="76" y="196" width="88" height="9" rx="4.5" fill={`url(#${brassGradId})`} />
        <path d="M88 205H152L144 214H96L88 205Z" fill={`url(#${brassGradId})`} />
        <circle cx="120" cy="221" r="5" fill={`url(#${brassGradId})`} />
        <path d="M120 226L112 266C115 269 125 269 128 266L120 226Z" fill={`url(#${tasselGradId})`} />
        <line x1="120" y1="227" x2="120" y2="268" stroke="#FDE68A" strokeOpacity="0.45" strokeWidth="1.2" />
        <line x1="116" y1="234" x2="114.5" y2="266" stroke="#F59E0B" strokeOpacity="0.4" strokeWidth="1" />
        <line x1="124" y1="234" x2="125.5" y2="266" stroke="#F59E0B" strokeOpacity="0.4" strokeWidth="1" />
      </svg>
    </div>
  );
}

/**
 * Lightweight, zero-audio visual preview card for the homepage and `/bridge` landing page.
 * Preserves Lantern Lane's distinctive warm twilight appearance without loading the full
 * interactive demonstration engine on non-demo pages.
 */
export function MysteryLanternPreviewCard({
  ctaLabel = 'Try the Interactive Demo',
  href = '/bridge/demo',
  idPrefix = 'preview-lantern',
  onCtaClick,
}: {
  ctaLabel?: string;
  href?: string;
  idPrefix?: string;
  onCtaClick?: () => void;
}) {
  return (
    <aside
      aria-label="Lantern Lane Wednesday Mystery interactive demonstration preview"
      className="bridge-twilight-preview"
    >
      <div className="bridge-twilight-header">
        <div className="bridge-twilight-brand">
          <LanternLaneMark className="h-9 w-9 shrink-0" />
          <div>
            <strong>Lantern Lane Arcade &amp; Kitchen</strong>
            <span>Fictional Merchant Demo · The Wednesday Mystery</span>
          </div>
        </div>
        <span className="bridge-twilight-pill">Wednesdays 5–9 PM</span>
      </div>

      <div className="bridge-twilight-stage">
        <LanternArtwork
          phase="idle"
          reducedMotion={false}
          idPrefix={idPrefix}
          sizeClass="h-44 w-36"
        />
      </div>

      <div className="bridge-twilight-footer">
        <p className="bridge-twilight-caption">
          Customers tap the twilight lantern to uncover a Wednesday dine-in reward — tailored to your brand and goals.
        </p>
        <Link href={href} onClick={onCtaClick} className="bridge-twilight-btn">
          {ctaLabel} &rarr;
        </Link>
        <span className="bridge-twilight-note">
          Interactive demonstration • Fictional business and rewards • No cash value
        </span>
      </div>
    </aside>
  );
}
