import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import {
  BoundedNativeQrDetector,
  CameraSessionLifecycleGuard,
  decodeQrFromImageData,
  initializeCameraSession,
  stopMediaStreamTracks,
  type MinimalMediaStreamLike,
  type MinimalMediaTrackLike,
} from '@/lib/bridge/qr-scanner-engine';
import { generateOpaqueRewardReference } from '@/lib/bridge/codes';
import { buildIndividualRewardQrPayload, generateLocalQrPngBuffer } from '@/lib/bridge/qr';

interface TrackedMockStream extends MinimalMediaStreamLike {
  readonly id: string;
  readonly track: MinimalMediaTrackLike & { stopped: boolean; stopCount: number };
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTrackedStream(
  id: string,
  options?: {
    deviceId?: string;
    label?: string;
    supportsContinuousFocus?: boolean;
    onApplyConstraints?: () => Promise<void>;
  }
): TrackedMockStream {
  const track: MinimalMediaTrackLike & { stopped: boolean; stopCount: number } = {
    stopped: false,
    stopCount: 0,
    label: options?.label ?? `Camera ${id}`,
    stop() {
      this.stopped = true;
      this.stopCount += 1;
    },
    getSettings: () => ({ deviceId: options?.deviceId ?? id, width: 1280, height: 720 }),
    getCapabilities: () => ({
      focusMode: options?.supportsContinuousFocus ? ['continuous'] : [],
      torch: false,
    }),
    applyConstraints: async () => {
      if (options?.onApplyConstraints) {
        await options.onApplyConstraints();
      }
    },
  };
  return {
    id,
    track,
    getTracks: () => [track],
    getVideoTracks: () => [track],
  };
}

test('Phase 3F.9.1: Unmount during enumerateDevices() immediately stops acquired camera stream (0 abandoned tracks)', async () => {
  const guard = new CameraSessionLifecycleGuard();
  const gen = guard.beginSession();
  const enumDeferred = createDeferred<Array<{ deviceId: string; label: string }>>();
  const stream = createTrackedStream('s_enum', { deviceId: 'cam_0' });

  const initPromise = initializeCameraSession({
    generation: gen,
    guard,
    explicitDeviceId: null,
    acquireStream: async () => stream,
    enumerateVideoDevices: () => enumDeferred.promise,
  });

  // Yield until acquireStream completes and initializeCameraSession awaits enumerateDevices
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stream.track.stopped, false);

  // Component unmounts while enumerateDevices() is still pending
  guard.markUnmounted();
  enumDeferred.resolve([{ deviceId: 'cam_0', label: 'camera2 0, facing back' }]);

  const result = await initPromise;
  assert.equal(result.status, 'cancelled');
  assert.equal(stream.track.stopped, true);
  assert.equal(stream.track.stopCount, 1);
});

test('Phase 3F.9.1: Unmount during focus configuration (applyConstraints) stops active stream cleanly (0 abandoned tracks)', async () => {
  const guard = new CameraSessionLifecycleGuard();
  const gen = guard.beginSession();
  const focusDeferred = createDeferred<void>();
  const stream = createTrackedStream('s_focus', {
    deviceId: 'cam_main',
    supportsContinuousFocus: true,
    onApplyConstraints: () => focusDeferred.promise,
  });

  const initPromise = initializeCameraSession({
    generation: gen,
    guard,
    explicitDeviceId: 'cam_main',
    acquireStream: async () => stream,
    enumerateVideoDevices: async () => [{ deviceId: 'cam_main', label: 'camera2 0, facing back' }],
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stream.track.stopped, false);

  // Component unmounts while applyConstraints(focusMode: continuous) is still pending
  guard.markUnmounted();
  focusDeferred.resolve();

  const result = await initPromise;
  assert.equal(result.status, 'cancelled');
  assert.equal(stream.track.stopped, true);
  assert.equal(stream.track.stopCount, 1);
});

test('Phase 3F.9.1: Camera switching during initialization stops stale stream and never clobbers newer session', async () => {
  const guard = new CameraSessionLifecycleGuard();
  const gen1 = guard.beginSession();

  const s1Deferred = createDeferred<TrackedMockStream>();
  const s1 = createTrackedStream('s1_old', { deviceId: 'cam_uw', label: 'camera2 2, facing back ultra-wide' });
  const s2 = createTrackedStream('s2_new', { deviceId: 'cam_main', label: 'camera2 0, facing back' });

  // Session 1 starts and blocks inside getUserMedia
  const init1Promise = initializeCameraSession({
    generation: gen1,
    guard,
    explicitDeviceId: 'cam_uw',
    acquireStream: () => s1Deferred.promise,
    enumerateVideoDevices: async () => [
      { deviceId: 'cam_uw', label: 'camera2 2, facing back ultra-wide' },
      { deviceId: 'cam_main', label: 'camera2 0, facing back' },
    ],
  });

  // User taps Switch Camera while Session 1 is still initializing -> Session 2 begins!
  const gen2 = guard.beginSession();
  const init2Result = await initializeCameraSession({
    generation: gen2,
    guard,
    explicitDeviceId: 'cam_main',
    acquireStream: async () => s2,
    enumerateVideoDevices: async () => [
      { deviceId: 'cam_uw', label: 'camera2 2, facing back ultra-wide' },
      { deviceId: 'cam_main', label: 'camera2 0, facing back' },
    ],
  });

  assert.equal(init2Result.status, 'ready');
  assert.equal(s2.track.stopped, false);
  assert.equal(guard.isCurrent(gen2), true);
  assert.equal(guard.isCurrent(gen1), false);

  // Now Session 1's stale getUserMedia finally resolves -> MUST stop s1 and leave s2 untouched!
  s1Deferred.resolve(s1);
  const init1Result = await init1Promise;

  assert.equal(init1Result.status, 'cancelled');
  assert.equal(s1.track.stopped, true);
  assert.equal(s1.track.stopCount, 1);
  assert.equal(s2.track.stopped, false);
  assert.equal(guard.isCurrent(gen2), true);

  // Clean up Session 2
  guard.invalidate();
  stopMediaStreamTracks(s2);
  assert.equal(s2.track.stopped, true);
});

test('Phase 3F.9.1: Unmount during secondary rear lens switch stops BOTH initial and secondary streams (0 abandoned tracks)', async () => {
  const guard = new CameraSessionLifecycleGuard();
  const gen = guard.beginSession();
  const secondStreamDeferred = createDeferred<TrackedMockStream>();
  const sInitial = createTrackedStream('s_tele', { deviceId: 'cam_tele', label: 'camera2 3, facing back telephoto' });
  const sPreferred = createTrackedStream('s_main', { deviceId: 'cam_main', label: 'camera2 0, facing back' });
  let acquireCount = 0;

  const initPromise = initializeCameraSession({
    generation: gen,
    guard,
    explicitDeviceId: null,
    acquireStream: async () => {
      acquireCount += 1;
      return acquireCount === 1 ? sInitial : secondStreamDeferred.promise;
    },
    enumerateVideoDevices: async () => [
      { deviceId: 'cam_tele', label: 'camera2 3, facing back telephoto' },
      { deviceId: 'cam_main', label: 'camera2 0, facing back' },
    ],
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(acquireCount, 2);

  // Unmount mid-lens-switch before secondary getUserMedia settles
  guard.markUnmounted();
  secondStreamDeferred.resolve(sPreferred);

  const result = await initPromise;
  assert.equal(result.status, 'cancelled');
  assert.equal(sInitial.track.stopped, true);
  assert.equal(sPreferred.track.stopped, true);
});

test('Phase 3F.9.1: Never-resolving BarcodeDetector times out cleanly, stops accumulating calls, falls back to real Bridge QR decode, and ignores late native results across sessions', async () => {
  const guard = new CameraSessionLifecycleGuard();
  const gen1 = guard.beginSession();

  const lateNativeDeferred = createDeferred<Array<{ rawValue?: string }>>();
  let nativeCalls = 0;
  const hungDetector = new BoundedNativeQrDetector(
    {
      detect: () => {
        nativeCalls += 1;
        return lateNativeDeferred.promise;
      },
    },
    40 // 40ms deterministic test timeout
  );

  // Tick 1: Native detector hangs -> times out after ~40ms and disables itself!
  const outcome1 = await hungDetector.detectOnce({});
  assert.equal(outcome1.status, 'timeout');
  assert.equal(hungDetector.isEnabled(), false);
  assert.equal(nativeCalls, 1);

  // Tick 2+: No additional unresolved native detection requests ever accumulate!
  const outcome2 = await hungDetector.detectOnce({});
  assert.equal(outcome2.status, 'disabled');
  assert.equal(nativeCalls, 1);

  // Fallback real Bridge QR image decoding succeeds on the very same session
  const ref1 = generateOpaqueRewardReference();
  const payload1 = buildIndividualRewardQrPayload(ref1);
  const qrPng = PNG.sync.read(await generateLocalQrPngBuffer(payload1, { width: 360 }));
  const decoded = decodeQrFromImageData(new Uint8ClampedArray(qrPng.data), qrPng.width, qrPng.height);
  assert.ok(decoded);
  assert.equal(decoded.payload, payload1);

  // Emit callback for Session 1 via single-emit guard
  const emitted: Array<{ session: number; payload: string }> = [];
  if (guard.tryClaimDecodeCallback(gen1)) {
    emitted.push({ session: 1, payload: decoded.payload });
  }
  // Duplicate fallback emission attempt for same session is blocked
  if (guard.tryClaimDecodeCallback(gen1)) {
    emitted.push({ session: 1, payload: 'DUPLICATE_MUST_NOT_FIRE' });
  }
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].payload, payload1);

  // Start a subsequent Session 2 BEFORE Session 1's hung native promise finally settles!
  const gen2 = guard.beginSession();
  lateNativeDeferred.resolve([{ rawValue: 'BTR:bt_r_LATE_STALE_PAYLOAD_123456' }]);
  await Promise.resolve();
  // Even if late code tried to claim Session 1's decode callback now, it is strictly rejected!
  assert.equal(guard.tryClaimDecodeCallback(gen1), false);
  // And Session 2 remains completely healthy and can emit its own decode exactly once!
  assert.equal(guard.isCurrent(gen2), true);
  if (guard.tryClaimDecodeCallback(gen2)) {
    emitted.push({ session: 2, payload: 'BTR:bt_r_SESSION2_VALID_123456' });
  }
  assert.equal(guard.tryClaimDecodeCallback(gen2), false);
  assert.deepEqual(emitted, [
    { session: 1, payload: payload1 },
    { session: 2, payload: 'BTR:bt_r_SESSION2_VALID_123456' },
  ]);
});
