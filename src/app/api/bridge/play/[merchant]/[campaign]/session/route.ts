import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import {
  BRIDGE_GUEST_SESSION_COOKIE,
  createSignedGuestSessionToken,
  resolveGuestSessionCookieOptions,
  verifySignedGuestSessionToken,
} from '@/lib/bridge/codes';
import {
  BRIDGE_PRIVATE_ACCESS_COOKIE,
  evaluateProductionCustomerCampaignAccess,
} from '@/lib/bridge/production-access';
import { generateLocalQrDataUrl } from '@/lib/bridge/qr';
import {
  getBridgeActiveDbAdapter,
  isBridgeCustomerCampaignAccessEnabled,
  resolveBridgeServerClock,
} from '@/lib/bridge/server-auth';
import { getCustomerCampaignSessionState } from '@/lib/bridge/transactions';

export const dynamic = 'force-dynamic';

export async function GET(
  req: Request,
  context: { params: { merchant: string; campaign: string } }
) {
  if (!isBridgeCustomerCampaignAccessEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const privateAccessCookie = cookies().get(BRIDGE_PRIVATE_ACCESS_COOKIE)?.value;
  const prodAccess = evaluateProductionCustomerCampaignAccess({
    merchantSlug: context.params.merchant,
    campaignSlug: context.params.campaign,
    privateInviteToken: privateAccessCookie,
  });
  if (!prodAccess.allowed) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json(
      { error: 'Bridge local database is not configured.' },
      { status: 503 }
    );
  }

  const url = new URL(req.url);
  const isReadOnlyCheck = url.searchParams.get('readonly') === '1';

  const rawCookie = cookies().get(BRIDGE_GUEST_SESSION_COOKIE)?.value;
  const now = resolveBridgeServerClock(req);
  const verified = verifySignedGuestSessionToken(rawCookie, { now });

  // Pre-mint an anonymous signed httpOnly guest cookie on initial visit (without writing any DB row)
  // so multiple tabs opened in the same browser share one guest session before clicking Claim (DEF-001).
  // When `readonly=1` is passed (passive polls, pre-claim cookie verification probes, post-contention checks),
  // NEVER send Set-Cookie so delayed or background checks can never overwrite an active guest cookie.
  let newCookieToSet: string | null = null;
  if (!verified.valid && !isReadOnlyCheck) {
    newCookieToSet = createSignedGuestSessionToken({ now }).cookieValue;
  }

  try {
    const state = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: context.params.merchant,
      campaignSlug: context.params.campaign,
      sessionTokenHash: verified.valid ? verified.sessionTokenHash : null,
      now,
      allowSyntheticPreview: isBridgeSyntheticPreviewsEnabled(),
    });

    if (!state.found) {
      return NextResponse.json({ error: 'Campaign not found.' }, { status: 404 });
    }

    const enrichedRewards = await Promise.all(
      state.existingRewards.map(async (ticket) => ({
        ...ticket,
        qrDataUrl: await generateLocalQrDataUrl(ticket.qrPayload, { width: 320 }),
      }))
    );

    const activeReward = state.activeReward
      ? enrichedRewards.find((r) => r.issuedRewardId === state.activeReward?.issuedRewardId) ??
        enrichedRewards[0] ??
        null
      : null;

    const res = NextResponse.json(
      {
        serverNowIso: now.toISOString(),
        guestCookieEstablished: verified.valid,
        guestSessionStatus: verified.valid ? 'established' : verified.reason,
        campaign: state.campaign,
        inventoryExhausted: state.inventoryExhausted,
        activeReward,
        existingRewards: enrichedRewards,
        cooldown: state.cooldown,
        claimAvailability: state.claimAvailability,
        stagingCooldownOverride: state.stagingCooldownOverride,
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'no-store, max-age=0' },
      }
    );

    if (newCookieToSet) {
      res.cookies.set(
        BRIDGE_GUEST_SESSION_COOKIE,
        newCookieToSet,
        resolveGuestSessionCookieOptions()
      );
    }

    return res;
  } catch (error) {
    console.error('[Bridge session GET] Error:', error);
    return NextResponse.json(
      { error: 'Unable to load campaign status.' },
      { status: 500 }
    );
  }
}
