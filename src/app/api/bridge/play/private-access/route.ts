import { NextResponse } from 'next/server';
import {
  BRIDGE_PRIVATE_ACCESS_COOKIE,
  evaluateProductionCustomerCampaignAccess,
  resolvePrivateAccessCookieOptions,
  verifySignedPrivateCampaignInviteToken,
} from '@/lib/bridge/production-access';

export const dynamic = 'force-dynamic';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Controlled-distribution private production invite handoff (`GET /api/bridge/play/private-access`).
 *
 * Verifies a signed HMAC-SHA256 invite token server-side, sets an HttpOnly/Secure/SameSite=Lax
 * `bt_bridge_private_access` cookie, and redirects (`307`) to the clean `/play/[merchant]/[campaign]`
 * URL so the signed invite token is stripped from browser history and Referer headers.
 *
 * Returns HTTP 404 (default-closed) for invalid, expired, or non-allowlisted tokens.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const merchant = (url.searchParams.get('merchant') ?? '').trim().toLowerCase();
  const campaign = (url.searchParams.get('campaign') ?? '').trim().toLowerCase();
  const invite = (url.searchParams.get('invite') ?? '').trim();

  if (!SLUG_RE.test(merchant) || (campaign && !SLUG_RE.test(campaign))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const gate = evaluateProductionCustomerCampaignAccess({
    merchantSlug: merchant,
    campaignSlug: campaign || null,
    privateInviteToken: invite,
  });
  if (!gate.allowed) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const verified = verifySignedPrivateCampaignInviteToken(invite, {
    merchantSlug: merchant,
    campaignSlug: campaign || null,
  });
  if (!verified.valid || !verified.claims) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const destPath = campaign
    ? `/play/${encodeURIComponent(merchant)}/${encodeURIComponent(campaign)}`
    : `/play/${encodeURIComponent(merchant)}`;
  const destUrl = new URL(destPath, url.origin);

  const res = NextResponse.redirect(destUrl, { status: 307 });
  res.headers.set('Cache-Control', 'no-store, max-age=0');
  res.cookies.set(
    BRIDGE_PRIVATE_ACCESS_COOKIE,
    invite,
    resolvePrivateAccessCookieOptions(verified.claims.exp)
  );
  return res;
}
