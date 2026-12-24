import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import {
  BRIDGE_GUEST_SESSION_COOKIE,
  verifySignedGuestSessionToken,
} from '@/lib/bridge/codes';
import { generateLocalQrDataUrl } from '@/lib/bridge/qr';
import {
  getBridgeActiveDbAdapter,
  resolveBridgeServerClock,
} from '@/lib/bridge/server-auth';
import { getCustomerCampaignSessionState } from '@/lib/bridge/transactions';

export const dynamic = 'force-dynamic';

export async function GET(
  req: Request,
  context: { params: { merchant: string; campaign: string } }
) {
  if (!isBridgeSyntheticPreviewsEnabled() && !process.env.BRIDGE_PRODUCTION_DB_ENABLED) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json(
      { error: 'Bridge local database is not configured.' },
      { status: 503 }
    );
  }

  const rawCookie = cookies().get(BRIDGE_GUEST_SESSION_COOKIE)?.value;
  const verified = verifySignedGuestSessionToken(rawCookie);
  const now = resolveBridgeServerClock(req);

  try {
    const state = await getCustomerCampaignSessionState(adapter, {
      merchantSlug: context.params.merchant,
      campaignSlug: context.params.campaign,
      sessionTokenHash: verified.valid ? verified.sessionTokenHash : null,
      now,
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

    return NextResponse.json(
      {
        serverNowIso: now.toISOString(),
        campaign: state.campaign,
        inventoryExhausted: state.inventoryExhausted,
        activeReward,
        existingRewards: enrichedRewards,
        cooldown: state.cooldown,
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'no-store, max-age=0' },
      }
    );
  } catch (error) {
    console.error('[Bridge session GET] Error:', error);
    return NextResponse.json(
      { error: 'Unable to load campaign status.' },
      { status: 500 }
    );
  }
}
