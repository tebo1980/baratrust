/**
 * BaraTrust Bridge — Pure Client & Scope Safety Helpers (Phase 3F.3.1)
 *
 * Extracted pure behavioral helpers so security, hardware cleanup, clipboard honesty,
 * environment disclosure, and operator merchant-scope decisions are verified both
 * by deterministic behavioral unit tests and live browser E2E checks.
 */

export interface ClipboardLike {
  writeText?: (text: string) => Promise<void>;
}

/**
 * DEF-007: Never falsely reports 'copied' when the Clipboard API is missing or rejects.
 */
export async function copyTextToClipboard(
  clipboard: ClipboardLike | null | undefined,
  text: string
): Promise<'copied' | 'failed'> {
  try {
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text);
      return 'copied';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}

export interface MediaTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaTrackLike[];
}

/**
 * DEF-010: Immediately stops all resolved hardware camera tracks if QrCameraScanner
 * unmounted while `getUserMedia()` was still awaiting permission.
 */
export function guardPendingCameraStream(
  stream: MediaStreamLike,
  isMounted: boolean
): { attached: boolean; stoppedTracksCount: number } {
  if (!isMounted) {
    const tracks = stream.getTracks();
    for (const track of tracks) {
      track.stop();
    }
    return { attached: false, stoppedTracksCount: tracks.length };
  }
  return { attached: true, stoppedTracksCount: 0 };
}

/**
 * DEF-008: Computes environment-accurate preview disclosure gating so production
 * campaigns never render synthetic/staging test footers or stale Phase 3C text.
 */
export function resolveCampaignPreviewContext(input: {
  isStagingOrPreview: boolean;
  isLocalSandbox: boolean;
}): {
  isSyntheticPreview: boolean;
  previewEnvironment: 'production' | 'staging' | 'local';
} {
  if (input.isStagingOrPreview) {
    return { isSyntheticPreview: true, previewEnvironment: 'staging' };
  }
  if (input.isLocalSandbox) {
    return { isSyntheticPreview: true, previewEnvironment: 'local' };
  }
  return { isSyntheticPreview: false, previewEnvironment: 'production' };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * DEF-002 / AUD-003: Resolves target merchant scope for `/api/bridge/merchant/recent`.
 * - Rejects malformed non-UUID `merchantId` parameters with HTTP 400 instead of silently ignoring them.
 * - Non-admin staff can access their active merchant or any additional active merchant membership
 *   passed in `authorizedMerchantIds`; any other merchant is rejected with HTTP 403.
 * - Verified BaraTrust Operators (`isBaratrustAdmin === true`) can scope to any valid UUID `?merchantId=`.
 */
export function resolveMerchantRecentScope(input: {
  isBaratrustAdmin: boolean;
  activeMerchantId: string | null;
  authorizedMerchantIds?: readonly string[];
  requestedMerchantIdRaw: string | null | undefined;
}):
  | { ok: true; targetMerchantId: string }
  | { ok: false; status: 400 | 403; error: string } {
  const trimmed = input.requestedMerchantIdRaw?.trim() || null;
  if (trimmed && !UUID_PATTERN.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid merchantId format.',
    };
  }
  const requestedMerchantId = trimmed;

  const isAuthorizedForRequested =
    !requestedMerchantId ||
    input.isBaratrustAdmin ||
    requestedMerchantId === input.activeMerchantId ||
    Boolean(input.authorizedMerchantIds?.includes(requestedMerchantId));

  if (!isAuthorizedForRequested) {
    return {
      ok: false,
      status: 403,
      error: 'Cross-merchant access is forbidden.',
    };
  }

  const targetMerchantId = requestedMerchantId ?? input.activeMerchantId;
  if (!targetMerchantId) {
    return {
      ok: false,
      status: 403,
      error: 'No active merchant assignment found for this staff account.',
    };
  }

  return { ok: true, targetMerchantId };
}
