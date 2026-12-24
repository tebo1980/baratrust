import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from 'next/server';

// 1. Define the VIP area (customer dashboard, merchant staff routes, operator workspace, and internal APIs)
const isProtectedRoute = createRouteMatcher([
  "/dashboard(.*)",
  "/internal(.*)",
  "/api/internal(.*)",
  "/merchant(.*)",
  "/leads(.*)",
  "/agents(.*)",
  "/pioneer(.*)",
]);

export function isPublicGameRoute(pathname: string): boolean {
  return (
    pathname === "/game" ||
    pathname === "/game/" ||
    pathname.startsWith("/game-assets/")
  );
}

const clerkHandler = clerkMiddleware(
  (auth, req) => {
    // 2. If they try to enter the VIP area, demand to see their ID
    if (isProtectedRoute(req)) {
      auth().protect();
    }
  },
  {
    signInUrl: "/sign-in",
    signUpUrl: "/sign-up",
  }
);

export default function middleware(req: any, evt: any) {
  const pathname = req?.nextUrl?.pathname || "";
  const isStagingOrPreview =
    process.env.BRIDGE_RUNTIME_ENV === 'staging' || process.env.VERCEL_ENV === 'preview';

  const attachNoIndexIfStaging = (res: any) => {
    if (isStagingOrPreview && res?.headers?.set) {
      res.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }
    return res;
  };

  if (isPublicGameRoute(pathname)) {
    return attachNoIndexIfStaging(NextResponse.next());
  }
  const isProdRuntime =
    process.env.VERCEL_ENV === 'production' || process.env.BRIDGE_RUNTIME_ENV === 'production';
  if (!isProdRuntime && (process.env.NODE_ENV === 'test' || process.env.TEST_ENV === 'true')) {
    return attachNoIndexIfStaging(NextResponse.next());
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
