'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { guardPendingCameraStream } from '@/lib/bridge/client-safety';
import {
  classifyCameraStartError,
  decodeQrFromImageData,
  selectPreferredRearCameraId,
  type CameraErrorKind,
  type QrDecodePass,
} from '@/lib/bridge/qr-scanner-engine';

interface QrCameraScannerProps {
  onDecoded: (rawPayload: string) => void;
  onSwitchToManual: () => void;
  autoStart?: boolean;
}

type CameraState =
  | 'idle'
  | 'requesting'
  | 'scanning'
  | 'permission_denied'
  | 'unsupported'
  | 'error';

interface BrowserBarcodeDetector {
  detect: (source: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>;
}

interface BrowserBarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BrowserBarcodeDetector;
  getSupportedFormats?: () => Promise<string[]>;
}

interface ScannerDiagnostics {
  engine: string;
  resolution: string;
  cameraLabel: string;
  framesChecked: number;
  lastError: string | null;
  lastPass: QrDecodePass | null;
}

const SCAN_INTERVAL_MS = 140;
const STALL_WARNING_MS = 4000;
const COACHING_HINT_MS = 5000;
const MAX_CONSECUTIVE_DECODE_ERRORS = 12;

async function createNativeQrDetector(): Promise<BrowserBarcodeDetector | null> {
  if (typeof window === 'undefined') return null;
  const ctor = (window as unknown as { BarcodeDetector?: BrowserBarcodeDetectorCtor })
    .BarcodeDetector;
  if (!ctor) return null;
  try {
    if (typeof ctor.getSupportedFormats === 'function') {
      const formats = await ctor.getSupportedFormats();
      if (!Array.isArray(formats) || !formats.includes('qr_code')) {
        return null;
      }
    }
    return new ctor({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

async function acquireCameraStreamWithFallback(
  preferredDeviceId: string | null
): Promise<MediaStream> {
  const attempts: MediaStreamConstraints[] = preferredDeviceId
    ? [
        {
          video: {
            deviceId: { exact: preferredDeviceId },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        },
        { video: { deviceId: { exact: preferredDeviceId } }, audio: false },
      ]
    : [
        {
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        },
        { video: { facingMode: 'environment' }, audio: false },
        { video: true, audio: false },
      ];

  let lastErr: unknown = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      const name = err instanceof Error ? err.name : '';
      // Do not retry if the user explicitly denied permission or no device exists
      if (
        name === 'NotAllowedError' ||
        name === 'PermissionDeniedError' ||
        name === 'NotFoundError' ||
        name === 'DevicesNotFoundError'
      ) {
        throw err;
      }
    }
  }
  throw lastErr;
}

/**
 * Local browser camera QR scanner for merchant checkout (`/merchant/redeem`).
 *
 * Privacy & reliability guarantees (Phase 3F.9):
 * - Requests camera permission ONLY when the employee explicitly taps Start Camera.
 * - Uses native hardware-accelerated `BarcodeDetector` (`qr_code`) on Android Chrome
 *   when supported, automatically falling back to multi-pass `jsQR` (center ROI +
 *   downscaled full frame + contrast stretch) for universal browser compatibility.
 * - Attaches MediaStream inside a post-render React effect (eliminating mount races),
 *   applies best-effort continuous autofocus, and exposes Switch Camera on multi-lens
 *   devices (e.g., Samsung Galaxy S25 Ultra).
 * - Processes video frames 100% locally with zero camera recording or external calls.
 */
export default function QrCameraScanner({
  onDecoded,
  onSwitchToManual,
  autoStart = false,
}: QrCameraScannerProps) {
  const [cameraState, setCameraState] = useState<CameraState>('idle');
  const [errorTitle, setErrorTitle] = useState<string>('Scanner Could Not Start');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [streamReady, setStreamReady] = useState<boolean>(false);
  const [previewStalled, setPreviewStalled] = useState<boolean>(false);
  const [scanHint, setScanHint] = useState<string>(
    'Point the camera at the customer’s QR reward ticket.'
  );
  const [videoDevices, setVideoDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<ScannerDiagnostics>({
    engine: 'Initializing…',
    resolution: 'Waiting for preview…',
    cameraLabel: 'Default rear camera',
    framesChecked: 0,
    lastError: null,
    lastPass: null,
  });

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const coachingTimerRef = useRef<number | null>(null);
  const detectorRef = useRef<BrowserBarcodeDetector | null>(null);
  const activeRef = useRef(false);
  const scanningTickBusyRef = useRef(false);
  const requestingRef = useRef(false);
  const mountedRef = useRef(true);
  const frameCountRef = useRef(0);
  const consecutiveErrorsRef = useRef(0);
  const onDecodedRef = useRef(onDecoded);

  useEffect(() => {
    onDecodedRef.current = onDecoded;
  }, [onDecoded]);

  const stopCamera = useCallback(() => {
    activeRef.current = false;
    scanningTickBusyRef.current = false;
    if (scanTimerRef.current !== null) {
      window.clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    if (coachingTimerRef.current !== null) {
      window.clearTimeout(coachingTimerRef.current);
      coachingTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setStreamReady(false);
    setPreviewStalled(false);
    setTorchOn(false);
    setTorchSupported(false);
    setCameraState((prev) => (prev === 'scanning' || prev === 'requesting' ? 'idle' : prev));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
    };
  }, [stopCamera]);

  const scheduleNextTick = useCallback((fn: () => void) => {
    if (!activeRef.current || !mountedRef.current) return;
    scanTimerRef.current = window.setTimeout(() => {
      scanTimerRef.current = null;
      fn();
    }, SCAN_INTERVAL_MS);
  }, []);

  const runDecodeTick = useCallback(async () => {
    if (!activeRef.current || !mountedRef.current) return;
    if (scanningTickBusyRef.current) {
      scheduleNextTick(() => {
        void runDecodeTick();
      });
      return;
    }

    scanningTickBusyRef.current = true;
    try {
      const video = videoRef.current;
      const canvas = canvasRef.current;

      if (video && canvas && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        const width = video.videoWidth;
        const height = video.videoHeight;

        frameCountRef.current += 1;
        const count = frameCountRef.current;

        if (count === 1 || count % 8 === 0) {
          setStreamReady(true);
          setPreviewStalled(false);
          setDiagnostics((prev) => ({
            ...prev,
            resolution: `${width}×${height}`,
            framesChecked: count,
          }));
        }

        // 1. Primary path: Native hardware-accelerated BarcodeDetector (Android Chrome / ML Kit)
        if (detectorRef.current) {
          try {
            const barcodes = await detectorRef.current.detect(video);
            if (!activeRef.current || !mountedRef.current) return;
            const match = barcodes.find((b) => typeof b.rawValue === 'string' && b.rawValue.trim().length > 0);
            if (match && match.rawValue) {
              const payload = match.rawValue.trim();
              setDiagnostics((prev) => ({
                ...prev,
                framesChecked: count,
                lastPass: 'native_barcode_detector',
              }));
              stopCamera();
              onDecodedRef.current(payload);
              return;
            }
          } catch (detErr) {
            // Disable broken native detector cleanly and continue immediately with jsQR multi-pass
            detectorRef.current = null;
            const msg = detErr instanceof Error ? detErr.message : 'Native detector unavailable';
            setDiagnostics((prev) => ({
              ...prev,
              engine: 'jsQR multi-pass (fallback)',
              lastError: msg,
            }));
          }
        }

        // 2. Universal multi-pass jsQR fallback (center ROI -> downscaled full frame -> contrast ROI)
        const maxCaptureDim = 960;
        const scale = Math.max(width, height) > maxCaptureDim ? maxCaptureDim / Math.max(width, height) : 1;
        const drawW = Math.max(64, Math.round(width * scale));
        const drawH = Math.max(64, Math.round(height * scale));
        if (canvas.width !== drawW || canvas.height !== drawH) {
          canvas.width = drawW;
          canvas.height = drawH;
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, drawW, drawH);
          const imageData = ctx.getImageData(0, 0, drawW, drawH);
          const decoded = decodeQrFromImageData(imageData.data, drawW, drawH, {
            includeContrastPass: count % 2 === 0,
          });
          if (decoded && activeRef.current && mountedRef.current) {
            setDiagnostics((prev) => ({
              ...prev,
              framesChecked: count,
              lastPass: decoded.pass,
            }));
            stopCamera();
            onDecodedRef.current(decoded.payload);
            return;
          }
        }
        consecutiveErrorsRef.current = 0;
      }
    } catch (frameErr) {
      consecutiveErrorsRef.current += 1;
      const errMsg = frameErr instanceof Error ? frameErr.message : 'Frame decode error';
      setDiagnostics((prev) => ({ ...prev, lastError: errMsg }));
      if (consecutiveErrorsRef.current >= MAX_CONSECUTIVE_DECODE_ERRORS && mountedRef.current) {
        stopCamera();
        setCameraState('error');
        setErrorTitle('Camera Frame Reading Interrupted');
        setErrorMessage(
          'Your browser encountered repeated errors reading camera frames. Tap Retry Camera, Switch Camera, or enter the manual code instead.'
        );
        return;
      }
    } finally {
      scanningTickBusyRef.current = false;
    }

    scheduleNextTick(() => {
      void runDecodeTick();
    });
  }, [scheduleNextTick, stopCamera]);

  const startCamera = useCallback(
    async (explicitDeviceId?: string | null) => {
      if (requestingRef.current) return;
      stopCamera();
      setErrorMessage(null);
      setPreviewStalled(false);
      setStreamReady(false);
      setScanHint('Point the camera at the customer’s QR reward ticket.');
      frameCountRef.current = 0;
      consecutiveErrorsRef.current = 0;

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        setCameraState('unsupported');
        setErrorTitle('Camera Unavailable on This Device');
        setErrorMessage(
          'Camera scanning is not supported in this browser or context. Use Enter Code instead.'
        );
        return;
      }

      requestingRef.current = true;
      setCameraState('requesting');

      try {
        const nativeDetector = await createNativeQrDetector();
        detectorRef.current = nativeDetector;

        const targetDeviceId = explicitDeviceId ?? null;
        let stream = await acquireCameraStreamWithFallback(targetDeviceId);

        // Prevent hardware camera track leak if scanner unmounted while permission prompt was open (DEF-010)
        if (!guardPendingCameraStream(stream, mountedRef.current).attached) {
          return;
        }

        // Enumerate devices post-permission so labels are available for multi-lens smartphones (e.g., Galaxy S25 Ultra)
        let enumerated: Array<{ deviceId: string; label: string }> = [];
        try {
          if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
            const all = await navigator.mediaDevices.enumerateDevices();
            enumerated = all
              .filter((d) => d.kind === 'videoinput' && d.deviceId)
              .map((d, i) => ({
                deviceId: d.deviceId,
                label: d.label || `Camera ${i + 1}`,
              }));
            if (mountedRef.current) {
              setVideoDevices(enumerated);
            }
          }
        } catch {
          // Non-fatal if enumerateDevices is restricted
        }

        // On initial auto-selection, if Android Chrome picked a secondary rear lens (e.g., telephoto/macro)
        // when a better primary rear wide camera is available, switch to it cleanly once.
        const currentTrack = stream.getVideoTracks()[0];
        const currentSettings = currentTrack?.getSettings?.();
        const currentDevId = currentSettings?.deviceId || null;
        if (!explicitDeviceId && enumerated.length > 1) {
          const preferredId = selectPreferredRearCameraId(enumerated);
          if (preferredId && currentDevId && preferredId !== currentDevId) {
            try {
              const betterStream = await acquireCameraStreamWithFallback(preferredId);
              if (!guardPendingCameraStream(betterStream, mountedRef.current).attached) {
                stream.getTracks().forEach((t) => t.stop());
                return;
              }
              stream.getTracks().forEach((t) => t.stop());
              stream = betterStream;
            } catch {
              // Keep initial working stream if switching fails
            }
          }
        }

        const activeTrack = stream.getVideoTracks()[0];
        const activeSettings = activeTrack?.getSettings?.();
        const resolvedDevId = activeSettings?.deviceId || targetDeviceId || null;
        const resolvedLabel =
          activeTrack?.label ||
          enumerated.find((d) => d.deviceId === resolvedDevId)?.label ||
          'Rear camera';

        // Best-effort continuous autofocus and torch detection (non-fatal on browsers without support)
        let hasTorch = false;
        try {
          const caps = activeTrack?.getCapabilities?.() as
            | (MediaTrackCapabilities & { focusMode?: string[]; torch?: boolean })
            | undefined;
          if (caps?.torch) hasTorch = true;
          if (caps?.focusMode?.includes('continuous') && typeof activeTrack.applyConstraints === 'function') {
            await activeTrack.applyConstraints({
              advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
            });
          }
        } catch {
          // Ignore unsupported advanced camera constraints
        }

        if (activeTrack) {
          activeTrack.onended = () => {
            if (!activeRef.current || !mountedRef.current) return;
            stopCamera();
            setCameraState('error');
            setErrorTitle('Camera Stream Disconnected');
            setErrorMessage(
              'The camera preview stopped unexpectedly. Tap Retry Camera or enter the manual code below.'
            );
          };
        }

        streamRef.current = stream;
        activeRef.current = true;
        setActiveDeviceId(resolvedDevId);
        setTorchSupported(hasTorch);
        setTorchOn(false);
        setDiagnostics({
          engine: nativeDetector ? 'Native BarcodeDetector + jsQR fallback' : 'jsQR multi-pass',
          resolution:
            activeSettings?.width && activeSettings?.height
              ? `${activeSettings.width}×${activeSettings.height}`
              : 'Waiting for preview…',
          cameraLabel: resolvedLabel,
          framesChecked: 0,
          lastError: null,
          lastPass: null,
        });
        setCameraState('scanning');
      } catch (err) {
        if (!mountedRef.current) return;
        const classified = classifyCameraStartError(err);
        const mappedState: CameraState =
          classified.kind === 'permission_denied'
            ? 'permission_denied'
            : classified.kind === 'unsupported'
              ? 'unsupported'
              : 'error';
        setCameraState(mappedState);
        setErrorTitle(classified.title);
        setErrorMessage(classified.message);
        setDiagnostics((prev) => ({
          ...prev,
          lastError: `${classified.kind as CameraErrorKind}: ${err instanceof Error ? err.message : String(err)}`,
        }));
      } finally {
        requestingRef.current = false;
      }
    },
    [stopCamera]
  );

  // Guaranteed post-DOM-commit stream attachment whenever cameraState transitions to 'scanning'
  useEffect(() => {
    if (cameraState !== 'scanning') return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream || !activeRef.current) return;

    let cancelled = false;
    video.srcObject = stream;

    const beginLoop = () => {
      if (cancelled || !activeRef.current || !mountedRef.current) return;
      if (scanTimerRef.current === null) {
        void runDecodeTick();
      }
    };

    const handleLoadedMetadata = () => {
      if (cancelled) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setStreamReady(true);
        setPreviewStalled(false);
      }
      beginLoop();
    };

    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('playing', handleLoadedMetadata);

    video
      .play()
      .then(() => {
        beginLoop();
      })
      .catch(() => {
        // Autoplay promise may reject on strict policies even while frames arrive; loop still inspects readyState
        beginLoop();
      });

    // Detect stalled preview where permission succeeded but zero frames arrived
    stallTimerRef.current = window.setTimeout(() => {
      if (!cancelled && activeRef.current && frameCountRef.current === 0) {
        setPreviewStalled(true);
        setScanHint(
          'Camera preview is slow to start. Tap Retry Camera, Switch Camera, or Type Code Instead.'
        );
      }
    }, STALL_WARNING_MS);

    // Helpful coaching if scanning actively without a match after 5 seconds
    coachingTimerRef.current = window.setTimeout(() => {
      if (!cancelled && activeRef.current && frameCountRef.current > 0) {
        setScanHint(
          'Hold 6–10 inches away, tilt slightly to reduce screen glare, or tap Switch Camera / Type Code Instead.'
        );
      }
    }, COACHING_HINT_MS);

    return () => {
      cancelled = true;
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('playing', handleLoadedMetadata);
    };
  }, [cameraState, activeDeviceId, runDecodeTick]);

  const handleSwitchCamera = () => {
    if (videoDevices.length < 2) return;
    const currentIdx = videoDevices.findIndex((d) => d.deviceId === activeDeviceId);
    const nextIdx = (currentIdx + 1) % videoDevices.length;
    const nextDevice = videoDevices[nextIdx];
    if (nextDevice) {
      void startCamera(nextDevice.deviceId);
    }
  };

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  useEffect(() => {
    if (autoStart) {
      void startCamera();
    }
  }, [autoStart, startCamera]);

  return (
    <div
      data-testid="bridge-qr-scanner-panel"
      className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5"
    >
      {/* Hidden offscreen canvas used strictly for local frame decoding */}
      <canvas ref={canvasRef} className="hidden" aria-hidden="true" />

      {cameraState === 'idle' && (
        <div className="flex flex-col items-center py-6 text-center">
          <div
            className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[#E8F3EE] text-2xl text-[#143B2E]"
            aria-hidden="true"
          >
            📷
          </div>
          <h2 className="mt-3 text-lg font-bold text-slate-900">Ready to Scan Customer Reward</h2>
          <p className="mt-1 max-w-sm text-sm text-slate-600">
            Uses your rear camera locally to read the customer’s QR ticket. No camera footage is
            recorded or stored.
          </p>
          <div className="mt-5 flex w-full max-w-xs flex-col gap-2.5">
            <button
              type="button"
              onClick={() => void startCamera()}
              data-testid="bridge-start-camera-btn"
              className="min-h-[48px] w-full rounded-xl bg-[#143B2E] px-5 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-[#1B4D3C]"
            >
              Start Camera Scanner
            </button>
            <button
              type="button"
              onClick={onSwitchToManual}
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50"
            >
              Enter Code Manually Instead
            </button>
          </div>
        </div>
      )}

      {cameraState === 'requesting' && (
        <div className="py-10 text-center" role="status">
          <p className="text-sm font-bold text-[#143B2E]">Requesting camera permission…</p>
          <p className="mt-1 text-xs text-slate-600">
            Approve camera access in your browser prompt to begin scanning.
          </p>
        </div>
      )}

      {cameraState === 'scanning' && (
        <div>
          <div className="relative overflow-hidden rounded-2xl bg-slate-950">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              data-testid="bridge-camera-video"
              className="h-[280px] w-full object-cover sm:h-[320px]"
            />
            {/* Scanning reticle overlay */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
            >
              <div className="h-48 w-48 rounded-2xl border-2 border-emerald-400 shadow-[0_0_0_9999px_rgba(15,23,42,0.45)]" />
            </div>

            {/* Live non-obstructive scanning status indicator */}
            <div className="pointer-events-none absolute left-3 top-3">
              <span
                data-testid="bridge-scanner-status"
                role="status"
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold shadow-sm ${
                  previewStalled
                    ? 'bg-amber-100 text-amber-950'
                    : streamReady
                      ? 'bg-emerald-950/85 text-emerald-100'
                      : 'bg-slate-900/85 text-slate-100'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 rounded-full ${
                    previewStalled
                      ? 'bg-amber-500'
                      : streamReady
                        ? 'animate-pulse bg-emerald-400'
                        : 'bg-slate-400'
                  }`}
                />
                {previewStalled
                  ? 'Preview stalled'
                  : streamReady
                    ? 'Scanning for QR…'
                    : 'Starting camera…'}
              </span>
            </div>
          </div>

          <p className="mt-3 text-center text-xs font-medium text-slate-700" role="status">
            {scanHint}
          </p>

          <div className="mt-3 flex flex-wrap gap-2">
            {videoDevices.length > 1 && (
              <button
                type="button"
                data-testid="bridge-switch-camera-btn"
                onClick={handleSwitchCamera}
                className="min-h-[44px] flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 hover:bg-slate-50"
              >
                Switch Camera
              </button>
            )}
            {torchSupported && (
              <button
                type="button"
                data-testid="bridge-torch-btn"
                onClick={() => void handleToggleTorch()}
                className="min-h-[44px] rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 hover:bg-slate-50"
              >
                {torchOn ? 'Light Off' : 'Light On'}
              </button>
            )}
            <button
              type="button"
              onClick={stopCamera}
              className="min-h-[44px] flex-1 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-800 hover:bg-slate-50"
            >
              Stop Camera
            </button>
            <button
              type="button"
              onClick={() => {
                stopCamera();
                onSwitchToManual();
              }}
              className="min-h-[44px] flex-1 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800"
            >
              Type Code Instead
            </button>
          </div>

          {previewStalled && (
            <div className="mt-2.5 flex justify-center">
              <button
                type="button"
                onClick={() => void startCamera(activeDeviceId)}
                className="min-h-[40px] rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1B4D3C]"
              >
                Retry Camera
              </button>
            </div>
          )}

          <details
            data-testid="bridge-scanner-diagnostics"
            className="mt-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600"
          >
            <summary className="cursor-pointer font-semibold text-slate-700">
              Scanner status &amp; camera details
            </summary>
            <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
              <div>
                <dt className="font-semibold text-slate-500">Decoder</dt>
                <dd className="text-slate-800">{diagnostics.engine}</dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-500">Camera</dt>
                <dd className="truncate text-slate-800">{diagnostics.cameraLabel}</dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-500">Preview</dt>
                <dd className="text-slate-800">{diagnostics.resolution}</dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-500">Frames checked</dt>
                <dd className="text-slate-800">{diagnostics.framesChecked}</dd>
              </div>
              {diagnostics.lastError && (
                <div className="col-span-2">
                  <dt className="font-semibold text-amber-700">Last note</dt>
                  <dd className="text-amber-900">{diagnostics.lastError}</dd>
                </div>
              )}
            </dl>
          </details>
        </div>
      )}

      {(cameraState === 'permission_denied' ||
        cameraState === 'unsupported' ||
        cameraState === 'error') && (
        <div
          role="alert"
          data-testid={`bridge-camera-state-${cameraState}`}
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-left"
        >
          <p className="text-sm font-bold text-amber-950">{errorTitle}</p>
          <p className="mt-1 text-xs leading-relaxed text-amber-900">{errorMessage}</p>
          <div className="mt-3.5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void startCamera()}
              className="min-h-[42px] rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1B4D3C]"
            >
              Retry Camera
            </button>
            <button
              type="button"
              onClick={onSwitchToManual}
              className="min-h-[42px] rounded-xl border border-amber-400 bg-white px-4 py-2 text-xs font-bold text-amber-950 hover:bg-amber-100"
            >
              Enter Manual Code
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
