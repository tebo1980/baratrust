/**
 * Optional, locally synthesized warm chime sound engine using Web Audio API.
 * Zero external audio assets or dependencies. Disabled by default until toggled
 * on explicitly by the visitor inside `/bridge/demo`.
 */

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  if (!sharedAudioContext) {
    sharedAudioContext = new AudioCtx();
  }
  if (sharedAudioContext.state === 'suspended') {
    sharedAudioContext.resume().catch(() => {});
  }
  return sharedAudioContext;
}

function playWarmTone(
  ctx: AudioContext,
  frequency: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number
) {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const harmonic = ctx.createOscillator();
  const gain = ctx.createGain();
  const harmonicGain = ctx.createGain();

  osc.type = 'sine';
  osc.frequency.setValueAtTime(frequency, now);

  harmonic.type = 'triangle';
  harmonic.frequency.setValueAtTime(frequency * 2, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(peakGain, now + 0.04);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  harmonicGain.gain.setValueAtTime(0.0001, now);
  harmonicGain.gain.exponentialRampToValueAtTime(peakGain * 0.16, now + 0.03);
  harmonicGain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec * 0.7);

  osc.connect(gain);
  harmonic.connect(harmonicGain);
  gain.connect(ctx.destination);
  harmonicGain.connect(ctx.destination);

  osc.start(now);
  harmonic.start(now);
  osc.stop(now + durationSec + 0.05);
  harmonic.stop(now + durationSec + 0.05);
}

/** Plays a soft ascending warm chime when the Mystery Lantern begins to glow. */
export function playLanternAwakenChime(enabled: boolean): void {
  if (!enabled) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    playWarmTone(ctx, 587.33, 0.0, 0.7, 0.065);
    playWarmTone(ctx, 739.99, 0.18, 0.75, 0.06);
    playWarmTone(ctx, 880.0, 0.36, 0.9, 0.055);
  } catch {
    // Gracefully ignore audio errors in restricted browser environments.
  }
}

/** Plays a gentle resolving chord when the fictional reward ticket appears. */
export function playRewardRevealChime(enabled: boolean): void {
  if (!enabled) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    playWarmTone(ctx, 880.0, 0.0, 0.85, 0.045);
    playWarmTone(ctx, 1174.66, 0.08, 1.15, 0.055);
  } catch {
    // Gracefully ignore audio errors.
  }
}
