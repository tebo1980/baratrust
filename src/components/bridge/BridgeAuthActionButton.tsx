'use client';

import React, { useState } from 'react';
import { useAuth, useClerk } from '@clerk/nextjs';
import { buildSignInUrlWithRedirect } from '@/lib/bridge/auth-redirect';

interface BridgeAuthActionButtonProps {
  /**
   * - `switch_account`: Terminates any active Clerk session FIRST (preventing the
   *   `/merchant/redeem` -> `/sign-in` -> `/merchant/redeem` loop for unmapped or wrong-role
   *   Clerk accounts), then navigates to `/sign-in?redirect_url=<returnTo>`.
   * - `sign_out`: Signs out the current staff member cleanly and returns them to
   *   `/sign-in?redirect_url=<returnTo>` ready for the next cashier or role.
   */
  mode: 'switch_account' | 'sign_out';
  /** Relative Bridge route to return to after signing in (e.g. `/merchant/redeem`). */
  returnTo: string;
  /** Visible button label. */
  label: string;
  /** Optional label shown while sign-out / redirect is in progress. */
  busyLabel?: string;
  /** Hint from server rendering when an active unmapped Clerk session was already detected. */
  hasActiveClerkSessionHint?: boolean;
  /** True when the current session is using a local non-production synthetic test actor cookie. */
  isLocalSyntheticSession?: boolean;
  className?: string;
  testId?: string;
}

export default function BridgeAuthActionButton({
  mode,
  returnTo,
  label,
  busyLabel,
  hasActiveClerkSessionHint = false,
  isLocalSyntheticSession = false,
  className = '',
  testId,
}: BridgeAuthActionButtonProps) {
  const clerk = useClerk();
  const { isSignedIn } = useAuth();
  const [busy, setBusy] = useState(false);

  const targetSignInUrl = buildSignInUrlWithRedirect(returnTo);

  const handleClick = async () => {
    if (busy) return;
    setBusy(true);

    try {
      if (isLocalSyntheticSession) {
        document.cookie = 'bt_local_staff_actor=; path=/; max-age=0; SameSite=Lax';
      }

      const shouldSignOutClerk =
        mode === 'sign_out' || Boolean(isSignedIn) || hasActiveClerkSessionHint;

      if (shouldSignOutClerk && clerk && typeof clerk.signOut === 'function') {
        // Always pass an explicit Bridge `/sign-in?redirect_url=...` destination so Clerk
        // never falls back to `/` (which is blocked with 503 on isolated Bridge staging).
        await clerk.signOut({ redirectUrl: targetSignInUrl });
        return;
      }

      window.location.assign(targetSignInUrl);
    } catch {
      // Fallback: force navigation to sign-in even if Clerk client state is partially initialized
      window.location.assign(targetSignInUrl);
    }
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={busy}
      data-testid={testId}
      className={className}
    >
      {busy ? busyLabel || (mode === 'sign_out' ? 'Signing Out...' : 'Opening Sign-In...') : label}
    </button>
  );
}
