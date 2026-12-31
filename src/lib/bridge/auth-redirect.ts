import { isAllowedBridgeStagingRoute } from '@/lib/bridge/staging-guard';

/**
 * Pure redirect-URL validation helpers for BaraTrust Bridge staff authentication.
 *
 * Guarantees:
 * - Relative internal paths (e.g. `/merchant/redeem`, `/merchant/dashboard`, `/internal/bridge`)
 *   are preserved cleanly across sign-in and account switching.
 * - Same-origin absolute URLs (which Clerk middleware passes in `?redirect_url=https://...`)
 *   are normalized back to safe relative paths.
 * - External hosts, protocol-relative URLs (`//evil.com`), and non-HTTP schemes (`javascript:`)
 *   are rejected to prevent open redirects.
 * - On Bridge staging deployments, fallback targets default to `/merchant/redeem` (never `/dashboard`
 *   or `/`, which staging middleware blocks with HTTP 503 to guarantee production isolation).
 */

export function resolveSignInFallbackUrl(isStaging: boolean): string {
  return isStaging ? '/merchant/redeem' : '/dashboard';
}

export function sanitizeBridgeSignInRedirectUrl(
  rawRedirectUrl: string | null | undefined,
  options: { isStaging: boolean; currentOrigin?: string | null }
): string {
  const fallback = resolveSignInFallbackUrl(options.isStaging);
  if (!rawRedirectUrl) return fallback;

  const trimmed = rawRedirectUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return fallback;

  let candidatePath: string | null = null;

  if (trimmed.startsWith('/')) {
    // Reject protocol-relative open redirects like `//evil.example.com` or `/\evil`
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return fallback;
    }
    candidatePath = trimmed;
  } else {
    // Accept same-origin absolute URLs only (e.g., Clerk middleware `redirect_url=https://<host>/merchant/redeem`)
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return fallback;
      }
      if (options.currentOrigin) {
        const expected = new URL(options.currentOrigin);
        if (parsed.origin !== expected.origin) {
          return fallback;
        }
        candidatePath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      } else {
        // Without a known origin on the server, never trust arbitrary absolute URLs unless they
        // match allowed relative path extraction for staging Bridge routes only when explicitly safe.
        return fallback;
      }
    } catch {
      return fallback;
    }
  }

  if (!candidatePath || !candidatePath.startsWith('/') || candidatePath.startsWith('//')) {
    return fallback;
  }

  // Strip pathname for route checks (ignore query/hash)
  const pathnameOnly = candidatePath.split(/[?#]/)[0] || '/';

  // Avoid redirecting back to /sign-in or /sign-up in a loop
  if (
    pathnameOnly === '/sign-in' ||
    pathnameOnly.startsWith('/sign-in/') ||
    pathnameOnly === '/sign-up' ||
    pathnameOnly.startsWith('/sign-up/')
  ) {
    return fallback;
  }

  // In staging mode, never redirect to a non-Bridge route that middleware blocks with 503
  if (options.isStaging && !isAllowedBridgeStagingRoute(pathnameOnly)) {
    return fallback;
  }

  return candidatePath;
}

export function buildSignInUrlWithRedirect(targetPath: string): string {
  const safePath =
    targetPath.startsWith('/') &&
    !targetPath.startsWith('//') &&
    !targetPath.startsWith('/\\') &&
    !/[\u0000-\u001F\u007F]/.test(targetPath)
      ? targetPath
      : '/merchant/redeem';
  return `/sign-in?redirect_url=${encodeURIComponent(safePath)}`;
}
