import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import {
  createGuidedCampaign,
  duplicateCampaignAsDraft,
  logOperatorDeliveryTime,
  manageMerchantStaffAccess,
  resolveRedemptionReviewFlag,
  transitionCampaignLifecycle,
  updateCampaignNotesAndPulseContext,
  updateRewardInventoryCap,
} from '@/lib/bridge/operator-service';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'campaign:configure',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'BaraTrust operator authorization required.' },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  try {
    const body = await req.json();
    if (body?.action === 'duplicate') {
      const dup = await duplicateCampaignAsDraft(
        adapter,
        session.bridgeUserId,
        String(body.sourceCampaignId || ''),
        String(body.newSlug || ''),
        String(body.newName || '')
      );
      return NextResponse.json({ ok: true, campaign: dup }, { status: 201 });
    }
    const created = await createGuidedCampaign(adapter, session.bridgeUserId, body);
    return NextResponse.json({ ok: true, campaign: created }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Campaign creation failed.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function PATCH(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  const authz = authorizeBridgeOperation({
    principal: session?.principal,
    permission: 'campaign:configure',
  });
  if (!authz.allowed || !session) {
    return NextResponse.json(
      { error: 'BaraTrust operator authorization required.' },
      { status: authz.allowed ? 401 : authz.httpStatus }
    );
  }

  try {
    const body = await req.json();
    const action = String(body?.action || '');

    if (
      action === 'approve_and_activate' ||
      action === 'schedule' ||
      action === 'pause' ||
      action === 'resume' ||
      action === 'emergency_stop' ||
      action === 'end' ||
      action === 'archive'
    ) {
      const res = await transitionCampaignLifecycle(adapter, session.bridgeUserId, {
        campaignId: String(body.campaignId || ''),
        action,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        existingRewardPolicyOnStop: body.existingRewardPolicyOnStop,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'update_inventory') {
      const res = await updateRewardInventoryCap(adapter, session.bridgeUserId, {
        rewardDefinitionId: String(body.rewardDefinitionId || ''),
        maxInventory: Number(body.maxInventory),
        maxPromotionalExposureCents:
          body.maxPromotionalExposureCents !== undefined
            ? Number(body.maxPromotionalExposureCents)
            : undefined,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'update_notes_and_pulse') {
      const res = await updateCampaignNotesAndPulseContext(adapter, session.bridgeUserId, {
        campaignId: String(body.campaignId || ''),
        internalNotes: typeof body.internalNotes === 'string' ? body.internalNotes : undefined,
        additionalMerchantExpensesCents:
          body.additionalMerchantExpensesCents !== undefined
            ? Number(body.additionalMerchantExpensesCents)
            : undefined,
        pulseContext: body.pulseContext,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'log_delivery_time') {
      const res = await logOperatorDeliveryTime(adapter, session.bridgeUserId, {
        merchantId: String(body.merchantId || ''),
        campaignId: String(body.campaignId || ''),
        activityCategory: body.activityCategory,
        minutesSpent: Number(body.minutesSpent),
        note: typeof body.note === 'string' ? body.note : '',
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'resolve_review_flag') {
      const res = await resolveRedemptionReviewFlag(adapter, session.bridgeUserId, {
        transactionId: String(body.transactionId || ''),
        resolutionNote: String(body.resolutionNote || 'Reviewed by BaraTrust operator'),
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'upsert_member' || action === 'revoke_member' || action === 'reactivate_member') {
      const res = await manageMerchantStaffAccess(adapter, session.bridgeUserId, {
        merchantId: String(body.merchantId || ''),
        action,
        membershipId: body.membershipId,
        email: body.email,
        displayName: body.displayName,
        role: body.role,
        locationId: body.locationId ?? null,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    return NextResponse.json({ error: `Unsupported action: ${action}` }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Operator update failed.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
