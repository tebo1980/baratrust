'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { guardPendingCameraStream } from '@/lib/bridge/client-safety';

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

/**
 * Local browser camera QR scanner for merchant checkout (`/merchant/redeem`).
 *
 * Privacy & security guarantees:
 * - Requests camera permission ONLY when the employee explicitly taps Start Camera.
 * - Prefers rear-facing smartphone camera (`facingMode: { ideal: 'environment' }`).
 * - Processes video frames 100% locally onto an offscreen <canvas> using `jsQR`.
 * - Retains ZERO camera footage and transmits ONLY the decoded reward reference.
 */
export default function QrCameraScanner({
  onDecoded,
  onSwitchToManual,
  autoStart = false,
}: QrCameraScannerProps) {
  const [cameraState, setCameraState] = useState<CameraState>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [scanHint, setScanHint] = useState<string>(
    'Point the camera at the customer’s QR reward ticket.'
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const attachTimerRef = useRef<number | null>(null);
  const unreadableTimerRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  const requestingRef = useRef(false);
  const mountedRef = useRef(true);

  const stopCamera = useCallback(() => {
    activeRef.current = false;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (attachTimerRef.current !== null) {
      window.clearTimeout(attachTimerRef.current);
      attachTimerRef.current = null;
    }
    if (unreadableTimerRef.current !== null) {
      window.clearTimeout(unreadableTimerRef.current);
      unreadableTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraState((prev) => (prev === 'scanning' || prev === 'requesting' ? 'idle' : prev));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
    };
  }, [stopCamera]);

  const scanFrame = useCallback(() => {
    if (!activeRef.current) return;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) {
      rafRef.current = window.requestAnimationFrame(scanFrame);
      return;
    }

    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      const width = video.videoWidth;
      const height = video.videoHeight;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(video, 0, 0, width, height);
        const imageData = ctx.getImageData(0, 0, width, height);
        const decoded = jsQR(imageData.data, width, height, {
          inversionAttempts: 'attemptBoth',
        });
        if (decoded && decoded.data && decoded.data.trim().length > 0) {
          const payload = decoded.data.trim();
          stopCamera();
          onDecoded(payload);
          return;
        }
      }
    }

    rafRef.current = window.requestAnimationFrame(scanFrame);
  }, [onDecoded, stopCamera]);

  const startCamera = useCallback(async () => {
    if (requestingRef.current) return;
    stopCamera();
    setErrorMessage(null);
    setScanHint('Point the camera at the customer’s QR reward ticket.');

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setCameraState('unsupported');
      setErrorMessage(
        'Camera scanning is not supported in this browser or context. Use Enter Code instead.'
      );
      return;
    }

    requestingRef.current = true;
    setCameraState('requesting');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      // Prevent hardware camera track leak if scanner unmounted while permission prompt was open (DEF-010)
      if (!guardPendingCameraStream(stream, mountedRef.current).attached) {
        return;
      }

      streamRef.current = stream;
      activeRef.current = true;
      setCameraState('scanning');

      // Attach stream after render ticks
      attachTimerRef.current = window.setTimeout(async () => {
        attachTimerRef.current = null;
        if (!videoRef.current || !activeRef.current || !mountedRef.current) return;
        videoRef.current.srcObject = stream;
        try {
          await videoRef.current.play();
        } catch {
          // Some browsers require explicit play; frames still arrive if autoplay allowed
        }
        if (!activeRef.current || !mountedRef.current) return;
        rafRef.current = window.requestAnimationFrame(scanFrame);
      }, 30);

      // Gentle unreadable-QR coaching after 6 seconds of scanning
      unreadableTimerRef.current = window.setTimeout(() => {
        if (activeRef.current) {
          setScanHint(
            'Having trouble reading the QR? Hold 6–10 inches away, reduce glare, or switch to Enter Code.'
          );
        }
      }, 6000);
    } catch (err) {
      if (!mountedRef.current) return;
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setCameraState('permission_denied');
        setErrorMessage(
          'Camera permission was denied. Allow camera access in your browser settings or enter the manual code below.'
        );
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        setCameraState('unsupported');
        setErrorMessage(
          'No camera was detected on this device. You can verify rewards instantly using Enter Code.'
        );
      } else {
        setCameraState('error');
        setErrorMessage(
          'Unable to start the camera scanner right now. Retry or enter the manual code instead.'
        );
      }
    } finally {
      requestingRef.current = false;
    }
  }, [scanFrame, stopCamera]);

  useEffect(() => {
    if (autoStart) {
      startCamera();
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
              onClick={startCamera}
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
          </div>

          <p className="mt-3 text-center text-xs font-medium text-slate-700" role="status">
            {scanHint}
          </p>

          <div className="mt-3 flex gap-2">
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
          <p className="text-sm font-bold text-amber-950">
            {cameraState === 'permission_denied'
              ? 'Camera Permission Needed'
              : cameraState === 'unsupported'
                ? 'Camera Unavailable on This Device'
                : 'Scanner Could Not Start'}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-amber-900">{errorMessage}</p>
          <div className="mt-3.5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={startCamera}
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
