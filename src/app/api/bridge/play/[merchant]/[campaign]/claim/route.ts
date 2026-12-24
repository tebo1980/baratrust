import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import {
  BRIDGE_GUEST_SESSION_COOKIE,
  createSignedGuestSessionToken,
  verifySignedGuestSessionToken,
} from '@/lib/bridge/codes';
import { generateLocalQrDataUrl } from '@/lib/bridge/qr';
import {
  getBridgeActiveDbAdapter,
  isBridgeCustomerCampaignAccessEnabled,
  resolveBridgeServerClock,
} from '@/lib/bridge/server-auth';
import { issueServerReward } from '@/lib/bridge/transactions';
import {
  checkPublicRateLimit,
  getClientIpKey,
  readBoundedJsonBody,
} from '@/lib/security/public-guard';

export const dynamic = 'force-dynamic';

const claimBodySchema = z
  .object({
    usedAccessibleBypass: z.boolean().optional(),
    referrerChannel: z.string().max(64).optional(),
  })
  .strict();

export async function POST(
  req: Request,
  context: { params: { merchant: string; campaign: string } }
) {
  if (!isBridgeCustomerCampaignAccessEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json(
      { error: 'Bridge local database is not configured.' },
      { status: 503 }
    );
  }

  const rateLimit = checkPublicRateLimit({
    scope: `bridge-claim:${context.params.merchant}:${context.params.campaign}`,
    ipKey: getClientIpKey(req),
    maxRequests: 30,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please try again in a moment.' },
      {
        status: rateLimit.statusCode,
        headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  let parsedBody: z.infer<typeof claimBodySchema> = {};
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const bounded = await readBoundedJsonBody(req, 4_096);
    if (!bounded.ok) {
      return NextResponse.json({ error: bounded.error }, { status: bounded.status });
    }
    const validation = claimBodySchema.safeParse(bounded.body);
    if (!validation.success) {
      return NextResponse.json(
        { error: 'Invalid claim request payload.' },
        { status: 400 }
      );
    }
    parsedBody = validation.data;
  }

  // Verify existing signed guest cookie or mint a new cryptographic session token
  const existingCookie = cookies().get(BRIDGE_GUEST_SESSION_COOKIE)?.value;
  const verified = verifySignedGuestSessionToken(existingCookie);
  let sessionTokenHash: string;
  let newCookieToSet: string | null = null;

  if (verified.valid) {
    sessionTokenHash = verified.sessionTokenHash;
  } else {
    const minted = createSignedGuestSessionToken();
    sessionTokenHash = minted.sessionTokenHash;
    newCookieToSet = minted.cookieValue;
  }

  const now = resolveBridgeServerClock(req);

  try {
    const result = await issueServerReward(adapter, {
      merchantSlug: context.params.merchant,
      campaignSlug: context.params.campaign,
      sessionTokenHash,
      usedAccessibleBypass: parsedBody.usedAccessibleBypass ?? false,
      referrerChannel: parsedBody.referrerChannel ?? 'direct',
      now,
      allowSyntheticPreview: isBridgeSyntheticPreviewsEnabled(),
    });

    if (!result.ok) {
      const statusMap: Record<typeof result.reason, number> = {
        campaign_not_found: 404,
        campaign_paused: 423,
        campaign_inactive: 410,
        campaign_not_in_date_range: 410,
        randomized_disabled: 403,
        inventory_exhausted: 409,
        exposure_limit_reached: 409,
      };
      return NextResponse.json(
        { ok: false, reason: result.reason, error: result.message },
        { status: statusMap[result.reason] ?? 400 }
      );
    }

    const enrichedRewards = await Promise.all(
      result.existingRewards.map(async (ticket) => ({
        ...ticket,
        qrDataUrl: await generateLocalQrDataUrl(ticket.qrPayload, { width: 320 }),
      }))
    );

    const activeReward =
      enrichedRewards.find((r) => r.issuedRewardId === result.reward.issuedRewardId) ??
      enrichedRewards[0];

    const res = NextResponse.json(
      {
        ok: true,
        serverNowIso: now.toISOString(),
        newlyIssued: result.newlyIssued,
        restoredReason: result.restoredReason,
        reward: activeReward,
        existingRewards: enrichedRewards,
        cooldown: result.cooldown,
        campaign: result.campaign,
      },
      {
        status: result.newlyIssued ? 201 : 200,
        headers: { 'Cache-Control': 'no-store, max-age=0' },
      }
    );

    if (newCookieToSet) {
      res.cookies.set(BRIDGE_GUEST_SESSION_COOKIE, newCookieToSet, {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production' && process.env.VERCEL_ENV === 'production',
        path: '/',
        maxAge: 60 * 60 * 24 * 365,
      });
    }

    return res;
  } catch (error) {
    console.error('[Bridge claim POST] Error:', error);
    return NextResponse.json(
      { error: 'Unable to process reward claim right now.' },
      { status: 500 }
    );
  }
}
