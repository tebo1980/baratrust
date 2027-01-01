import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import {
  evaluateBridgeStagingSafety,
  isAllowedBridgeStagingRoute,
  isBridgeStagingOrPreviewDeployment,
} from '@/lib/bridge/staging-guard';

// 1. Define the VIP area (customer dashboard, merchant staff routes, operator workspace, and internal APIs)
const isProtectedRoute = createRouteMatcher([
  '/dashboard(.*)',
  '/internal(.*)',
  '/api/internal(.*)',
  '/merchant(.*)',
  '/leads(.*)',
  '/agents(.*)',
  '/pioneer(.*)',
]);

export function isPublicGameRoute(pathname: string): boolean {
  return (
    pathname === '/game' ||
    pathname === '/game/' ||
    pathname.startsWith('/game-assets/')
  );
}

/**
 * Anonymous customer campaign pages and APIs never require Clerk authentication.
 * Bypassing clerkMiddleware here guarantees zero auth interference on customer QR flows
 * while all `/merchant/*`, `/internal/*`, and merchant/operator APIs remain Clerk-protected.
 */
export function isAnonymousBridgeCustomerRoute(pathname: string): boolean {
  return (
    pathname === '/play' ||
    pathname.startsWith('/play/') ||
    pathname.startsWith('/api/bridge/play/') ||
    pathname === '/api/bridge/health'
  );
}

/**
 * Automated readiness probes supplying the `x-bridge-readiness-token` header do not need
 * Clerk session cookies and must bypass `clerkMiddleware` cleanly, while Operator requests
 * without the header token pass through `clerkMiddleware` so `currentUser()` works.
 */
export function shouldBypassClerkForBridgeReadinessProbe(
  pathname: string,
  headers: { get: (name: string) => string | null } | undefined
): boolean {
  if (pathname !== '/api/bridge/health/ready') return false;
  return Boolean(headers?.get('x-bridge-readiness-token')?.trim());
}

const clerkHandler = clerkMiddleware(
  (auth, req) => {
    // 2. If they try to enter the VIP area, demand to see their ID
    if (isProtectedRoute(req)) {
      auth().protect();
    }
  },
  {
    signInUrl: '/sign-in',
    signUpUrl: '/sign-up',
  }
);

export default function middleware(req: any, evt: any) {
  const pathname = req?.nextUrl?.pathname || '';
  const isStagingOrPreview = isBridgeStagingOrPreviewDeployment(process.env);

  const attachStagingHeaders = (res: any) => {
    if (isStagingOrPreview && res?.headers?.set) {
      res.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
      res.headers.set('X-Bridge-Staging-Isolated', 'true');
    }
    return res;
  };

  // Phase 3E.2 Hard Staging Isolation:
  // On any staging/preview deployment, fail CLOSED if staging config is incomplete/invalid
  // AND block all non-Bridge routes/APIs so nothing can touch inherited production services.
  if (isStagingOrPreview) {
    if (!isAllowedBridgeStagingRoute(pathname)) {
      const isApi = pathname.startsWith('/api/');
      const blockedRes = isApi
        ? NextResponse.json(
            {
              error:
                'Non-Bridge route disabled on isolated Bridge staging deployment to prevent any production database, Stripe, or email access.',
              code: 'STAGING_ROUTE_ISOLATED',
            },
            { status: 503 }
          )
        : new NextResponse(
            'Non-Bridge route is disabled on this isolated BaraTrust Bridge staging environment.',
            { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }
          );
      return attachStagingHeaders(blockedRes);
    }

    const safety = evaluateBridgeStagingSafety(process.env);
    if (!safety.safeToServeStaging) {
      const isApi = pathname.startsWith('/api/');
      const failClosedRes = isApi
        ? NextResponse.json(
            {
              error:
                'Bridge staging environment failed mandatory fail-closed isolation checks. Serving is blocked.',
              code: 'STAGING_SAFETY_BLOCKED',
              blockingIssueCount: safety.blockingIssues.length,
            },
            { status: 503 }
          )
        : new NextResponse(
            'BaraTrust Bridge staging is unavailable: mandatory staging isolation configuration checks failed (fail-closed).',
            { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }
          );
      return attachStagingHeaders(failClosedRes);
    }
  }

  if (
    isPublicGameRoute(pathname) ||
    isAnonymousBridgeCustomerRoute(pathname) ||
    shouldBypassClerkForBridgeReadinessProbe(pathname, req?.headers)
  ) {
    return attachStagingHeaders(NextResponse.next());
  }

  const isProdRuntime =
    process.env.VERCEL_ENV === 'production' || process.env.BRIDGE_RUNTIME_ENV === 'production';
  if (
    !isProdRuntime &&
    !isStagingOrPreview &&
    (process.env.NODE_ENV === 'test' || process.env.TEST_ENV === 'true')
  ) {
    return attachStagingHeaders(NextResponse.next());
  }
  return clerkHandler(req, evt);
}

// 3. Keep the static files and API routes fast and accessible
export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
