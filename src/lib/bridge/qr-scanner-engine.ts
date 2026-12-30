import jsQR from 'jsqr';

/**
 * BaraTrust Bridge — Local QR Frame Decoding & Camera Selection Engine (Phase 3F.9)
 *
 * Pure, zero-network, browser + Node.js testable helpers designed to fix real-world
 * smartphone-to-smartphone QR scanning failures (including Samsung Galaxy S25 Ultra
 * on Android Chrome):
 * - Prefers native hardware-accelerated `BarcodeDetector` (`qr_code`) on Android Chrome
 *   when supported, with automatic fallback to multi-pass `jsQR`.
 * - Multi-pass `jsQR` pipeline runs:
 *   1. Center reticle ROI crop (eliminates bright-screen-in-dark-room exposure blowout)
 *   2. Downscaled full-frame pass (handles close/wide/off-center framing without starving 120Hz rAF)
 *   3. Contrast-stretched center ROI pass (overcomes OLED screen glare and washed-out contrast)
 * - Smart rear camera selection avoids telephoto/macro/front cameras when device labels exist.
 */

export type QrDecodePass =
  | 'native_barcode_detector'
  | 'jsqr_center_roi'
  | 'jsqr_full_frame'
  | 'jsqr_contrast_roi';

export interface QrFrameDecodeResult {
  payload: string;
  pass: QrDecodePass;
}

export interface VideoDeviceDescriptor {
  deviceId: string;
  label: string;
  kind?: string;
}

export type CameraErrorKind =
  | 'permission_denied'
  | 'unsupported'
  | 'camera_in_use'
  | 'overconstrained'
  | 'error';

export interface ClassifiedCameraError {
  kind: CameraErrorKind;
  title: string;
  message: string;
}

export type CameraFacingMode = 'environment' | 'user' | 'unknown';

export interface MinimalMediaTrackLike {
  stop: () => void;
  label?: string;
  getSettings?: () => {
    deviceId?: string;
    facingMode?: string;
    width?: number;
    height?: number;
  };
  getCapabilities?: () => unknown;
  applyConstraints?: (constraints: MediaTrackConstraints) => Promise<void>;
}

export interface MinimalMediaStreamLike {
  getTracks: () => MinimalMediaTrackLike[];
  getVideoTracks: () => MinimalMediaTrackLike[];
}

export interface NativeQrDetectorLike {
  detect: (source: unknown) => Promise<Array<{ rawValue?: string }>>;
}

export type NativeDetectOutcome =
  | { status: 'detected'; payload: string }
  | { status: 'empty' }
  | { status: 'timeout' }
  | { status: 'error'; message: string }
  | { status: 'disabled' };

/**
 * Stops every track on a MediaStream safely (idempotent, swallows track errors).
 */
export function stopMediaStreamTracks(stream: MinimalMediaStreamLike | null | undefined): number {
  if (!stream) return 0;
  let stopped = 0;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
        stopped += 1;
      } catch {
        // Ignore individual track stop failure
      }
    }
  } catch {
    // Ignore stream enumeration failure
  }
  return stopped;
}

/**
 * Monotonic camera session & single-emit decode guard (Phase 3F.9.1).
 *
 * Guarantees:
 * - Every start, camera switch, stop, or unmount advances the generation counter,
 *   invalidating all prior in-flight asynchronous operations (`getUserMedia`,
 *   `enumerateDevices`, lens switch, `applyConstraints`, and `BarcodeDetector.detect`).
 * - At most ONE decode callback can ever fire per scan session, even if a late
 *   native `BarcodeDetector.detect()` resolves after `jsQR` fallback already succeeded
 *   or after a subsequent scan session started.
 */
export class CameraSessionLifecycleGuard {
  private generation = 0;
  private mounted = true;
  private activeGeneration: number | null = null;
  private emittedGeneration: number | null = null;

  beginSession(): number {
    this.generation += 1;
    this.activeGeneration = this.generation;
    this.emittedGeneration = null;
    return this.generation;
  }

  invalidate(): number {
    this.generation += 1;
    this.activeGeneration = null;
    return this.generation;
  }

  markUnmounted(): number {
    this.mounted = false;
    return this.invalidate();
  }

  markMounted(): void {
    this.mounted = true;
  }

  isCurrent(gen: number): boolean {
    return this.mounted && this.generation === gen && this.activeGeneration === gen;
  }

  getCurrentGeneration(): number {
    return this.generation;
  }

  /**
   * Attempts to claim the single decode emission slot for `gen`.
   * Returns `true` strictly once for the active current session, and `false` for
   * any late, duplicate, cancelled, or stale-session callback.
   */
  tryClaimDecodeCallback(gen: number): boolean {
    if (!this.isCurrent(gen)) return false;
    if (this.emittedGeneration === gen) return false;
    this.emittedGeneration = gen;
    // Immediately advance generation so no other concurrent pass or late native promise can fire
    this.activeGeneration = null;
    this.generation += 1;
    return true;
  }
}

export interface InitializeCameraSessionDeps<TStream extends MinimalMediaStreamLike> {
  generation: number;
  guard: CameraSessionLifecycleGuard;
  explicitDeviceId: string | null;
  preferredFacingMode?: 'environment' | 'user' | null;
  /** When true, request opposite facingMode before falling back to an unlabeled deviceId. */
  preferFacingModeFirst?: boolean;
  /** Optional fallback unlabeled deviceId if facingMode request fails or fails to flip facing direction. */
  fallbackDeviceId?: string | null;
  /** Prior active deviceId when switching, used to detect when a facingMode request silently returned the exact same camera. */
  previousDeviceId?: string | null;
  /** Prior active facing direction when switching, used to verify actual acquired facingMode flipped. */
  previousFacingMode?: CameraFacingMode | null;
  acquireStream: (
    deviceId: string | null,
    facingMode?: 'environment' | 'user' | null,
    options?: { preferFacingModeFirst?: boolean }
  ) => Promise<TStream>;
  enumerateVideoDevices: () => Promise<VideoDeviceDescriptor[]>;
  applyContinuousFocus?: (track: MinimalMediaTrackLike) => Promise<void>;
}

export type InitializeCameraSessionResult<TStream extends MinimalMediaStreamLike> =
  | { status: 'cancelled' }
  | {
      status: 'ready';
      stream: TStream;
      devices: VideoDeviceDescriptor[];
      resolvedDeviceId: string | null;
      resolvedFacingMode: CameraFacingMode;
      resolvedLabel: string;
      torchSupported: boolean;
    };

/**
 * Cancellation-safe multi-step camera initialization orchestrator.
 * Checks `guard.isCurrent(generation)` after EVERY `await` (`getUserMedia`,
 * `enumerateDevices`, secondary rear lens switch, and `applyConstraints`) and
 * guarantees every abandoned or superseded stream has all tracks stopped immediately.
 */
export async function initializeCameraSession<TStream extends MinimalMediaStreamLike>(
  deps: InitializeCameraSessionDeps<TStream>
): Promise<InitializeCameraSessionResult<TStream>> {
  const {
    generation,
    guard,
    explicitDeviceId,
    preferredFacingMode = null,
    preferFacingModeFirst = false,
    fallbackDeviceId = null,
    previousDeviceId = null,
    previousFacingMode = null,
    acquireStream,
    enumerateVideoDevices,
  } = deps;
  let ownedStream: TStream | null = null;

  try {
    if (!guard.isCurrent(generation)) {
      return { status: 'cancelled' };
    }

    let firstStream: TStream;
    try {
      firstStream = await acquireStream(explicitDeviceId, preferredFacingMode, {
        preferFacingModeFirst,
      });
    } catch (firstErr) {
      if (!guard.isCurrent(generation)) {
        return { status: 'cancelled' };
      }
      // If facingMode-first switch failed (e.g., unavailable front camera on desktop/single-facing device),
      // try explicit fallbackDeviceId cleanly before propagating error.
      if (preferFacingModeFirst && fallbackDeviceId && fallbackDeviceId !== explicitDeviceId) {
        firstStream = await acquireStream(fallbackDeviceId, null, {
          preferFacingModeFirst: false,
        });
      } else {
        throw firstErr;
      }
    }
    if (!guard.isCurrent(generation)) {
      stopMediaStreamTracks(firstStream);
      return { status: 'cancelled' };
    }
    ownedStream = firstStream;

    // Verify actual acquired facingMode when switching via facingMode-first:
    // If browser satisfied an ideal facingMode request by silently returning the SAME facing direction
    // (e.g., unavailable front camera fell back to rear), try distinct fallbackDeviceId cleanly.
    if (
      preferFacingModeFirst &&
      preferredFacingMode &&
      fallbackDeviceId
    ) {
      const initialTrack = ownedStream.getVideoTracks()[0];
      const initialSettings = initialTrack?.getSettings?.();
      const acquiredTrackFacing = resolveCameraFacingMode({
        trackFacingMode: initialSettings?.facingMode,
        label: initialTrack?.label,
        fallbackFacingMode: null,
      });
      const sameDeviceAsBefore = Boolean(
        previousDeviceId &&
          initialSettings?.deviceId &&
          initialSettings.deviceId === previousDeviceId
      );
      const failedToFlip =
        sameDeviceAsBefore ||
        (acquiredTrackFacing !== 'unknown' &&
          acquiredTrackFacing !== preferredFacingMode &&
          (!previousFacingMode || acquiredTrackFacing === previousFacingMode));
      if (failedToFlip && initialSettings?.deviceId !== fallbackDeviceId) {
        try {
          const altStream = await acquireStream(fallbackDeviceId, null, {
            preferFacingModeFirst: false,
          });
          if (!guard.isCurrent(generation)) {
            stopMediaStreamTracks(altStream);
            stopMediaStreamTracks(ownedStream);
            ownedStream = null;
            return { status: 'cancelled' };
          }
          stopMediaStreamTracks(ownedStream);
          ownedStream = altStream;
        } catch {
          if (!guard.isCurrent(generation)) {
            stopMediaStreamTracks(ownedStream);
            ownedStream = null;
            return { status: 'cancelled' };
          }
        }
      }
    }

    // Step 2: Enumerate devices post-permission (may take >50ms on Android multi-lens devices)
    let devices: VideoDeviceDescriptor[] = [];
    try {
      devices = await enumerateVideoDevices();
    } catch {
      devices = [];
    }
    if (!guard.isCurrent(generation)) {
      stopMediaStreamTracks(ownedStream);
      ownedStream = null;
      return { status: 'cancelled' };
    }

    // Step 3: On initial auto-select (neither explicit device nor explicit front/rear toggle),
    // switch once to preferred main rear camera if browser opened an ultrawide/telephoto/front lens.
    if (!ownedStream) {
      return { status: 'cancelled' };
    }
    const currentTrack = ownedStream.getVideoTracks()[0];
    const currentDevId = currentTrack?.getSettings?.()?.deviceId || null;
    if (!explicitDeviceId && !preferFacingModeFirst && preferredFacingMode !== 'user' && devices.length > 1) {
      const preferredId = selectPreferredRearCameraId(devices);
      if (preferredId && currentDevId && preferredId !== currentDevId) {
        try {
          const betterStream = await acquireStream(preferredId, 'environment', {
            preferFacingModeFirst: false,
          });
          if (!guard.isCurrent(generation)) {
            stopMediaStreamTracks(betterStream);
            stopMediaStreamTracks(ownedStream);
            ownedStream = null;
            return { status: 'cancelled' };
          }
          stopMediaStreamTracks(ownedStream);
          ownedStream = betterStream;
        } catch {
          // If lens switch fails, verify session is still active before continuing with first stream
          if (!guard.isCurrent(generation)) {
            stopMediaStreamTracks(ownedStream);
            ownedStream = null;
            return { status: 'cancelled' };
          }
        }
      }
    }

    // Step 4: Best-effort continuous autofocus + torch capability inspection
    if (!ownedStream) {
      return { status: 'cancelled' };
    }
    const activeStream: TStream = ownedStream;
    const activeTrack = activeStream.getVideoTracks()[0];
    const activeSettings = activeTrack?.getSettings?.();
    const resolvedDeviceId = activeSettings?.deviceId || explicitDeviceId || null;
    const matchedDevice = devices.find((d) => d.deviceId === resolvedDeviceId);
    const resolvedLabel =
      activeTrack?.label ||
      matchedDevice?.label ||
      (preferredFacingMode === 'user' ? 'Front camera' : 'Rear camera');
    const resolvedFacingMode = resolveCameraFacingMode({
      trackFacingMode: activeSettings?.facingMode,
      label: resolvedLabel,
      fallbackFacingMode: preferredFacingMode,
    });

    let torchSupported = false;
    try {
      const caps = activeTrack?.getCapabilities?.() as
        | { focusMode?: string[]; torch?: boolean }
        | undefined;
      if (caps?.torch) torchSupported = true;
      if (activeTrack && Array.isArray(caps?.focusMode) && caps.focusMode.includes('continuous')) {
        if (deps.applyContinuousFocus) {
          await deps.applyContinuousFocus(activeTrack);
        } else if (typeof activeTrack.applyConstraints === 'function') {
          await activeTrack.applyConstraints({
            advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
          });
        }
      }
    } catch {
      // Unsupported advanced constraints are non-fatal
    }

    // Final cancellation check after focus configuration await!
    if (!guard.isCurrent(generation)) {
      stopMediaStreamTracks(activeStream);
      ownedStream = null;
      return { status: 'cancelled' };
    }

    ownedStream = null; // Ownership transferred cleanly to caller
    return {
      status: 'ready',
      stream: activeStream,
      devices,
      resolvedDeviceId,
      resolvedFacingMode,
      resolvedLabel,
      torchSupported,
    };
  } catch (err) {
    if (ownedStream) {
      stopMediaStreamTracks(ownedStream);
      ownedStream = null;
    }
    throw err;
  }
}

/**
 * Single-flight, bounded-timeout wrapper around browser `BarcodeDetector.detect()`.
 *
 * Guarantees:
 * - Never allows multiple unresolved `detect()` promises to accumulate.
 * - Enforces a strict bounded timeout (default 450ms); on timeout, permanently
 *   disables the unresponsive native detector for the current scan session so
 *   subsequent frames go straight to multi-pass `jsQR` with zero lag.
 * - Late results arriving after timeout or session cancellation are silently discarded.
 */
export class BoundedNativeQrDetector {
  private detector: NativeQrDetectorLike | null;
  private disabled = false;
  private inFlight = false;
  private readonly timeoutMs: number;

  constructor(detector: NativeQrDetectorLike | null, timeoutMs = 450) {
    this.detector = detector;
    this.timeoutMs = Math.max(20, timeoutMs);
    this.disabled = detector === null;
  }

  isEnabled(): boolean {
    return !this.disabled && this.detector !== null;
  }

  isInFlight(): boolean {
    return this.inFlight;
  }

  disable(): void {
    this.disabled = true;
    this.detector = null;
  }

  async detectOnce(source: unknown): Promise<NativeDetectOutcome> {
    if (this.disabled || !this.detector) {
      return { status: 'disabled' };
    }
    if (this.inFlight) {
      // Prevent accumulating unresolved native detection requests
      return { status: 'disabled' };
    }

    const detector = this.detector;
    this.inFlight = true;
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    return new Promise<NativeDetectOutcome>((resolve) => {
      timerId = setTimeout(() => {
        if (settled) return;
        settled = true;
        // Disable unresponsive native detector immediately so no further calls accumulate
        this.disabled = true;
        this.detector = null;
        resolve({ status: 'timeout' });
      }, this.timeoutMs);

      Promise.resolve()
        .then(() => detector.detect(source))
        .then((barcodes) => {
          this.inFlight = false;
          if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
          }
          if (settled) {
            // Late native result after timeout — silently discard!
            return;
          }
          settled = true;
          const match = Array.isArray(barcodes)
            ? barcodes.find((b) => typeof b?.rawValue === 'string' && b.rawValue.trim().length > 0)
            : undefined;
          if (match?.rawValue) {
            resolve({ status: 'detected', payload: match.rawValue.trim() });
          } else {
            resolve({ status: 'empty' });
          }
        })
        .catch((err) => {
          this.inFlight = false;
          if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
          }
          if (settled) {
            return;
          }
          settled = true;
          this.disabled = true;
          this.detector = null;
          resolve({
            status: 'error',
            message: err instanceof Error ? err.message : 'Native detector failed',
          });
        });
    });
  }
}

/**
 * Crops a rectangular region from an RGBA pixel buffer and optionally downscales it
 * using nearest-area sampling so `jsQR` runs fast and accurately on high-resolution
 * smartphone camera frames (e.g., 1280x720, 1920x1080, portrait 1080x1920).
 */
export function extractScaledRgbaRegion(
  srcData: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  region: { sx: number; sy: number; sw: number; sh: number; maxDim: number }
): { data: Uint8ClampedArray; width: number; height: number } {
  const sx = Math.max(0, Math.min(srcWidth - 1, Math.floor(region.sx)));
  const sy = Math.max(0, Math.min(srcHeight - 1, Math.floor(region.sy)));
  const sw = Math.max(1, Math.min(srcWidth - sx, Math.floor(region.sw)));
  const sh = Math.max(1, Math.min(srcHeight - sy, Math.floor(region.sh)));

  const longest = Math.max(sw, sh);
  const scale = longest > region.maxDim ? region.maxDim / longest : 1;
  const outW = Math.max(1, Math.round(sw * scale));
  const outH = Math.max(1, Math.round(sh * scale));

  // Fast path: full frame with no scaling
  if (sx === 0 && sy === 0 && outW === srcWidth && outH === srcHeight) {
    return { data: srcData, width: srcWidth, height: srcHeight };
  }

  const out = new Uint8ClampedArray(outW * outH * 4);
  const stepX = sw / outW;
  const stepY = sh / outH;

  for (let y = 0; y < outH; y++) {
    const srcY = Math.min(srcHeight - 1, sy + Math.floor((y + 0.5) * stepY));
    const srcRowOffset = srcY * srcWidth;
    const dstRowOffset = y * outW;
    for (let x = 0; x < outW; x++) {
      const srcX = Math.min(srcWidth - 1, sx + Math.floor((x + 0.5) * stepX));
      const si = (srcRowOffset + srcX) * 4;
      const di = (dstRowOffset + x) * 4;
      out[di] = srcData[si];
      out[di + 1] = srcData[si + 1];
      out[di + 2] = srcData[si + 2];
      out[di + 3] = 255;
    }
  }

  return { data: out, width: outW, height: outH };
}

/**
 * Applies Otsu global adaptive thresholding on the luminance histogram of an RGBA buffer.
 * Recovers razor-sharp black/white QR modules even under severe OLED screen glare or
 * bright surrounding backgrounds where `jsQR`'s local block binarizer creates false halos.
 */
export function buildContrastStretchedRgba(
  srcData: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  const pixelCount = width * height;
  const hist = new Uint32Array(256);
  const lumas = new Uint8Array(pixelCount);

  let totalSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    const p = i * 4;
    // Fast integer Rec.601 luma
    const y = (srcData[p] * 77 + srcData[p + 1] * 150 + srcData[p + 2] * 29) >> 8;
    lumas[i] = y;
    hist[y] += 1;
    totalSum += y;
  }

  // Otsu's maximum between-class variance threshold (O(256) — sub-millisecond)
  let sumB = 0;
  let wB = 0;
  let maxVariance = -1;
  let threshold = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = pixelCount - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const diff = mB - mF;
    const variance = wB * wF * diff * diff;
    if (variance > maxVariance) {
      maxVariance = variance;
      threshold = t;
    }
  }

  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const bin = lumas[i] <= threshold ? 0 : 255;
    const p = i * 4;
    out[p] = bin;
    out[p + 1] = bin;
    out[p + 2] = bin;
    out[p + 3] = 255;
  }
  return out;
}

/**
 * Multi-pass pure-JS QR decoder operating on an RGBA pixel buffer (from a video frame or PNG).
 * Exercises:
 * 1. Center-reticle ROI crop (76% of shortest side, max 640px)
 * 2. Full frame downscaled (max 720px)
 * 3. Contrast-stretched center ROI (optional third pass for glare/low-contrast screens)
 */
export function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { includeContrastPass?: boolean }
): QrFrameDecodeResult | null {
  if (!data || width < 32 || height < 32 || data.length < width * height * 4) {
    return null;
  }

  // Pass 1: Center reticle square ROI (matches on-screen viewfinder box and isolates screen from dark surround)
  const minSide = Math.min(width, height);
  const roiSize = Math.max(64, Math.floor(minSide * 0.76));
  const roiX = Math.floor((width - roiSize) / 2);
  const roiY = Math.floor((height - roiSize) / 2);

  const roi = extractScaledRgbaRegion(data, width, height, {
    sx: roiX,
    sy: roiY,
    sw: roiSize,
    sh: roiSize,
    maxDim: 640,
  });

  const roiHit = jsQR(roi.data, roi.width, roi.height, {
    inversionAttempts: 'attemptBoth',
  });
  if (roiHit && roiHit.data && roiHit.data.trim().length > 0) {
    return { payload: roiHit.data.trim(), pass: 'jsqr_center_roi' };
  }

  // Pass 2: Full-frame downscaled pass (catches QR codes held closer, farther, or slightly off-center)
  const full = extractScaledRgbaRegion(data, width, height, {
    sx: 0,
    sy: 0,
    sw: width,
    sh: height,
    maxDim: 720,
  });
  const fullHit = jsQR(full.data, full.width, full.height, {
    inversionAttempts: 'attemptBoth',
  });
  if (fullHit && fullHit.data && fullHit.data.trim().length > 0) {
    return { payload: fullHit.data.trim(), pass: 'jsqr_full_frame' };
  }

  // Pass 3: Contrast-stretched center ROI for OLED glare / low-contrast displays
  if (options?.includeContrastPass !== false) {
    const stretched = buildContrastStretchedRgba(roi.data, roi.width, roi.height);
    const stretchHit = jsQR(stretched, roi.width, roi.height, {
      inversionAttempts: 'attemptBoth',
    });
    if (stretchHit && stretchHit.data && stretchHit.data.trim().length > 0) {
      return { payload: stretchHit.data.trim(), pass: 'jsqr_contrast_roi' };
    }
  }

  return null;
}

/**
 * Selects the best primary rear camera from enumerated video inputs on multi-lens
 * smartphones (e.g., Samsung Galaxy S25 Ultra exposing ultra-wide, main wide, 3x, 5x).
 * Returns `null` when no clear rear preference can be determined from labels.
 */
export function selectPreferredRearCameraId(
  devices: readonly VideoDeviceDescriptor[]
): string | null {
  const videoInputs = devices.filter((d) => (!d.kind || d.kind === 'videoinput') && d.deviceId);
  if (videoInputs.length === 0) return null;

  const backCameras = videoInputs.filter((d) =>
    /\b(back|rear|environment)\b/i.test(d.label || '')
  );
  if (backCameras.length === 0) return null;

  // Score back cameras: prefer main/wide (camera2 0) over telephoto, macro, ultra-wide, depth, infrared
  const scored = backCameras.map((d, index) => {
    const label = (d.label || '').toLowerCase();
    let score = 100 - index;
    if (/camera2\s*0\b/.test(label)) score += 40;
    if (/\bmain\b|\bprimary\b|\bstandard\b/.test(label)) score += 30;
    if (/\bwide\b/.test(label) && !/ultra/.test(label)) score += 20;
    if (/ultra[\s-]*wide|0\.5x|0\.6x/.test(label)) score -= 25;
    if (/tele|zoom|periscope|3x|5x|10x/.test(label)) score -= 45;
    if (/macro|depth|tof|ir\b|infrared/.test(label)) score -= 50;
    return { deviceId: d.deviceId, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.deviceId ?? null;
}

/**
 * Classifies whether a camera is rear (`environment`), front (`user`), or `unknown`
 * using live `MediaStreamTrack.getSettings().facingMode` first, then device labels.
 */
export function resolveCameraFacingMode(params: {
  trackFacingMode?: string | null;
  label?: string | null;
  fallbackFacingMode?: 'environment' | 'user' | null;
}): CameraFacingMode {
  const rawTrack = (params.trackFacingMode || '').trim().toLowerCase();
  if (rawTrack === 'environment' || rawTrack === 'back' || rawTrack === 'rear') {
    return 'environment';
  }
  if (rawTrack === 'user' || rawTrack === 'front') {
    return 'user';
  }
  const label = (params.label || '').toLowerCase();
  if (/\b(front|user|selfie|facetime)\b/i.test(label)) {
    return 'user';
  }
  if (/\b(back|rear|environment)\b/i.test(label)) {
    return 'environment';
  }
  if (params.fallbackFacingMode === 'environment' || params.fallbackFacingMode === 'user') {
    return params.fallbackFacingMode;
  }
  return 'unknown';
}

/**
 * Selects the best primary front-facing camera from enumerated video inputs.
 */
export function selectPreferredFrontCameraId(
  devices: readonly VideoDeviceDescriptor[]
): string | null {
  const videoInputs = devices.filter((d) => (!d.kind || d.kind === 'videoinput') && d.deviceId);
  if (videoInputs.length === 0) return null;

  const frontCameras = videoInputs.filter(
    (d) => resolveCameraFacingMode({ label: d.label }) === 'user'
  );
  if (frontCameras.length === 0) return null;

  const scored = frontCameras.map((d, index) => {
    const label = (d.label || '').toLowerCase();
    let score = 100 - index;
    if (/camera2\s*1\b/.test(label)) score += 30;
    if (/\bmain\b|\bprimary\b|\bstandard\b/.test(label)) score += 20;
    if (/depth|tof|ir\b|infrared/.test(label)) score -= 50;
    return { deviceId: d.deviceId, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.deviceId ?? null;
}

export interface NextSwitchCameraTarget {
  deviceId: string | null;
  targetFacingMode: 'environment' | 'user' | null;
  /** True when active facingMode is known on unlabeled cameras so opposite facingMode is requested first. */
  preferFacingModeFirst?: boolean;
  /** Distinct unlabeled deviceId fallback if opposite facingMode is unavailable on the device. */
  fallbackDeviceId?: string | null;
}

/**
 * Deterministically resolves the target camera for a single press of "Switch Camera" (Phase 3F.9.8 & 3F.9.9).
 *
 * - Case 1 (Labeled rear + front cameras, e.g. Samsung Galaxy S25 Ultra): 1 press flips directly
 *   between `selectPreferredRearCameraId()` (`environment`) and `selectPreferredFrontCameraId()` (`user`),
 *   avoiding secondary rear ultrawide/telephoto hops.
 * - Case 2 (Unlabeled / missing-label cameras with KNOWN active `facingMode`): prioritizes requesting
 *   the opposite `facingMode` FIRST (`preferFacingModeFirst: true`) rather than blindly stepping across
 *   multiple unlabeled rear camera IDs, while supplying a distinct `fallbackDeviceId` in case the
 *   opposite facing camera is unavailable.
 * - Case 3 (Unlabeled cameras with unknown facingMode): advances deterministically to a distinct
 *   `deviceId !== activeDeviceId` so Press #1 never wastes an action re-selecting the active camera.
 */
export function resolveNextSwitchCameraTarget(params: {
  devices: readonly VideoDeviceDescriptor[];
  activeDeviceId: string | null;
  activeFacingMode?: CameraFacingMode | null;
}): NextSwitchCameraTarget | null {
  const videoInputs = params.devices.filter(
    (d) => (!d.kind || d.kind === 'videoinput') && d.deviceId
  );

  const activeDevice = params.activeDeviceId
    ? videoInputs.find((d) => d.deviceId === params.activeDeviceId) ?? null
    : null;
  const currentFacing: CameraFacingMode =
    params.activeFacingMode && params.activeFacingMode !== 'unknown'
      ? params.activeFacingMode
      : resolveCameraFacingMode({ label: activeDevice?.label });

  const preferredRearId = selectPreferredRearCameraId(videoInputs);
  const preferredFrontId = selectPreferredFrontCameraId(videoInputs);

  // Case 1: Both labeled rear and labeled front cameras exist -> 1 press flips directly Rear <-> Front!
  if (preferredRearId && preferredFrontId && preferredRearId !== preferredFrontId) {
    if (currentFacing === 'user') {
      return { deviceId: preferredRearId, targetFacingMode: 'environment' };
    }
    if (currentFacing === 'environment') {
      return { deviceId: preferredFrontId, targetFacingMode: 'user' };
    }
    if (params.activeDeviceId === preferredFrontId) {
      return { deviceId: preferredRearId, targetFacingMode: 'environment' };
    }
    return { deviceId: preferredFrontId, targetFacingMode: 'user' };
  }

  // Compute next distinct unlabeled deviceId (for fallback or unknown-facing cycling)
  let nextDistinctDeviceId: string | null = null;
  let nextDistinctLabelFacing: CameraFacingMode = 'unknown';
  if (videoInputs.length >= 2) {
    const currentIdx = params.activeDeviceId
      ? videoInputs.findIndex((d) => d.deviceId === params.activeDeviceId)
      : -1;
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % videoInputs.length : 1;
    const nextDev = videoInputs[nextIdx];
    nextDistinctDeviceId = nextDev.deviceId;
    nextDistinctLabelFacing = resolveCameraFacingMode({ label: nextDev.label });
  }

  // Case 2: Active facingMode is KNOWN, but front/rear labels are missing/unlabeled ->
  // prioritize requesting the opposite facingMode FIRST before blindly cycling through unlabeled IDs!
  if (currentFacing === 'environment' || currentFacing === 'user') {
    const oppositeFacing: 'environment' | 'user' =
      currentFacing === 'environment' ? 'user' : 'environment';
    if (nextDistinctDeviceId) {
      return {
        deviceId: null,
        targetFacingMode: oppositeFacing,
        preferFacingModeFirst: true,
        fallbackDeviceId: nextDistinctDeviceId,
      };
    }
    return {
      deviceId: null,
      targetFacingMode: oppositeFacing,
    };
  }

  // Case 3: Active facingMode is unknown, >= 2 unlabeled cameras -> strictly pick a distinct deviceId
  if (nextDistinctDeviceId) {
    return {
      deviceId: nextDistinctDeviceId,
      targetFacingMode: nextDistinctLabelFacing !== 'unknown' ? nextDistinctLabelFacing : null,
    };
  }

  return null;
}

/**
 * Classifies browser camera startup errors into actionable cashier states.
 */
export function classifyCameraStartError(err: unknown): ClassifiedCameraError {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return {
      kind: 'permission_denied',
      title: 'Camera Permission Needed',
      message:
        'Camera permission was denied. Allow camera access in your browser site settings and tap Retry Camera, or enter the manual code below.',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      kind: 'unsupported',
      title: 'Camera Unavailable on This Device',
      message:
        'No camera was detected on this device. You can verify rewards immediately using Enter Code.',
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      kind: 'camera_in_use',
      title: 'Camera Busy in Another App',
      message:
        'Another app or browser tab is currently using the camera. Close other camera apps and tap Retry Camera, or enter the manual code below.',
    };
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return {
      kind: 'overconstrained',
      title: 'Camera Settings Incompatible',
      message:
        'This camera rejected the requested resolution. Tap Retry Camera to use standard settings, or enter the manual code below.',
    };
  }
  return {
    kind: 'error',
    title: 'Scanner Could Not Start',
    message:
      'Unable to start the camera scanner right now. Tap Retry Camera or enter the manual code instead.',
  };
}
