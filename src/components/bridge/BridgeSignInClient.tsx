'use client';

import React, { useMemo, useState } from 'react';
import { SignIn, useClerk } from '@clerk/nextjs';
import {
  buildSignInUrlWithRedirect,
  sanitizeBridgeSignInRedirectUrl,
} from '@/lib/bridge/auth-redirect';

interface BridgeSignInClientProps {
  isStaging: boolean;
  fallbackRedirectUrl: string;
  rawRedirectUrl?: string | null;
  initialSignedInEmail?: string | null;
}

export default function BridgeSignInClient({
  isStaging,
  fallbackRedirectUrl,
  rawRedirectUrl = null,
  initialSignedInEmail = null,
}: BridgeSignInClientProps) {
  const clerk = useClerk();
  const [signingOut, setSigningOut] = useState(false);

  const safeRedirectTarget = useMemo(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : null;
    return sanitizeBridgeSignInRedirectUrl(rawRedirectUrl, {
      isStaging,
      currentOrigin: origin,
    });
  }, [rawRedirectUrl, isStaging]);

  // Only show the already-signed-in account switcher when the user ARRIVED on /sign-in with an
  // existing server-verified Clerk session. Never unmount <SignIn /> mid-flow when a fresh sign-in
  // completes on the client, so Clerk can always finish its post-login redirect to redirect_url.
  const arrivedAlreadySignedIn = Boolean(initialSignedInEmail);
  const currentSignedInEmail = initialSignedInEmail;

  const handleSignOutAndSwitch = async () => {
    if (signingOut) return;
    setSigningOut(true);
    const nextSignInUrl = buildSignInUrlWithRedirect(safeRedirectTarget);
    try {
      await clerk.signOut({ redirectUrl: nextSignInUrl });
    } catch {
      window.location.assign(nextSignInUrl);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-gray-950 px-4 py-8">
      {arrivedAlreadySignedIn ? (
        <section
          data-testid="bridge-already-signed-in-card"
          className="w-full max-w-md rounded-2xl border border-gray-800 bg-gray-900 p-6 text-center shadow-2xl"
        >
          <p className="text-xs font-bold uppercase tracking-wider text-emerald-300">
            Active Session Detected
          </p>
          <h1 className="mt-2 font-fraunces text-2xl font-bold text-white">
            Already Signed In
          </h1>
          <p className="mt-2 text-sm text-gray-300">
            {currentSignedInEmail ? (
              <>
                You are currently signed in as{' '}
                <span className="font-semibold text-white">{currentSignedInEmail}</span>.
              </>
            ) : (
              'You already have an active account session in this browser.'
            )}
          </p>
          <p className="mt-2 text-xs text-gray-400">
            To sign in with a different cashier, merchant owner, or operator account, sign out
            first so the sign-in form can load cleanly.
          </p>
          <div className="mt-5 flex flex-col gap-3">
            <button
              type="button"
              onClick={handleSignOutAndSwitch}
              disabled={signingOut}
              data-testid="signin-page-switch-account-btn"
              className="inline-flex min-h-[46px] w-full items-center justify-center rounded-xl bg-emerald-400 px-4 py-2.5 text-sm font-extrabold text-gray-950 hover:bg-emerald-300 disabled:opacity-60"
            >
              {signingOut ? 'Signing Out...' : 'Sign Out & Switch Account'}
            </button>
            <a
              href={safeRedirectTarget}
              className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-gray-700 bg-gray-800 px-4 py-2 text-sm font-semibold text-gray-100 hover:bg-gray-700"
            >
              Continue with Current Account
            </a>
          </div>
        </section>
      ) : (
        <div className="flex w-full max-w-md flex-col items-center">
          <SignIn
            routing="path"
            path="/sign-in"
            fallbackRedirectUrl={fallbackRedirectUrl}
            appearance={{
              elements: {
                card: 'bg-gray-900 border border-gray-800 shadow-2xl',
                headerTitle: 'text-white font-fraunces text-2xl',
                headerSubtitle: 'text-gray-400',
                socialButtonsBlockButton:
                  'bg-gray-800 border-gray-700 text-white hover:bg-gray-700',
                formFieldLabel: 'text-gray-300',
                formFieldInput: 'bg-gray-800 border-gray-700 text-white focus:ring-white',
                footerActionLink: 'text-white hover:text-gray-300',
              },
            }}
          />
          {isStaging && (
            <p className="mt-4 max-w-sm text-center text-xs leading-relaxed text-gray-400">
              <strong className="text-gray-200">Bridge Staging:</strong> Use your assigned staging
              email and password (rather than personal Google sign-in).
            </p>
          )}
        </div>
      )}
    </div>
  );
}
