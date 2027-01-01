import { NextResponse } from 'next/server';
import {
  parseJsonRequestBody,
  sanitizeBridgeApiError,
  validateOptionalUuid,
  validateRequiredUuid,
} from '@/lib/bridge/api-validation';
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
  restoreStagingCooldownOverride,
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

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;

  try {
    if (body.action === 'duplicate') {
      const sourceCheck = validateRequiredUuid(body.sourceCampaignId, 'sourceCampaignId');
      if (!sourceCheck.ok) {
        return NextResponse.json({ error: sourceCheck.error }, { status: 400 });
      }
      const dup = await duplicateCampaignAsDraft(
        adapter,
        session.bridgeUserId,
        sourceCheck.value,
        String(body.newSlug || ''),
        String(body.newName || '')
      );
      return NextResponse.json({ ok: true, campaign: dup }, { status: 201 });
    }
    const merchantCheck = validateRequiredUuid(body.merchantId, 'merchantId');
    if (!merchantCheck.ok) {
      return NextResponse.json({ error: merchantCheck.error }, { status: 400 });
    }
    const locationCheck = validateRequiredUuid(body.locationId, 'locationId');
    if (!locationCheck.ok) {
      return NextResponse.json({ error: locationCheck.error }, { status: 400 });
    }
    const created = await createGuidedCampaign(
      adapter,
      session.bridgeUserId,
      body as Parameters<typeof createGuidedCampaign>[2]
    );
    return NextResponse.json({ ok: true, campaign: created }, { status: 201 });
  } catch (err) {
    const safe = sanitizeBridgeApiError(
      err,
      'Campaign creation failed.',
      'BRIDGE_OPERATOR_CAMPAIGNS_POST'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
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

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;
  const action = String(body.action || '');

  try {
    if (
      action === 'approve_and_activate' ||
      action === 'schedule' ||
      action === 'pause' ||
      action === 'resume' ||
      action === 'emergency_stop' ||
      action === 'end' ||
      action === 'archive'
    ) {
      const campCheck = validateRequiredUuid(body.campaignId, 'campaignId');
      if (!campCheck.ok) {
        return NextResponse.json({ error: campCheck.error }, { status: 400 });
      }
      const res = await transitionCampaignLifecycle(adapter, session.bridgeUserId, {
        campaignId: campCheck.value,
        action,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        existingRewardPolicyOnStop: body.existingRewardPolicyOnStop as
          | 'honor_issued_valid'
          | 'suspend_all_redemptions'
          | undefined,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'restore_staging_cooldown_override') {
      const campCheck = validateRequiredUuid(body.campaignId, 'campaignId');
      if (!campCheck.ok) {
        return NextResponse.json({ error: campCheck.error }, { status: 400 });
      }
      const res = await restoreStagingCooldownOverride(adapter, session.bridgeUserId, {
        campaignId: campCheck.value,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'update_inventory') {
      const rdCheck = validateRequiredUuid(body.rewardDefinitionId, 'rewardDefinitionId');
      if (!rdCheck.ok) {
        return NextResponse.json({ error: rdCheck.error }, { status: 400 });
      }
      const res = await updateRewardInventoryCap(adapter, session.bridgeUserId, {
        rewardDefinitionId: rdCheck.value,
        maxInventory: Number(body.maxInventory),
        maxPromotionalExposureCents:
          body.maxPromotionalExposureCents !== undefined
            ? Number(body.maxPromotionalExposureCents)
            : undefined,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'update_notes_and_pulse') {
      const campCheck = validateRequiredUuid(body.campaignId, 'campaignId');
      if (!campCheck.ok) {
        return NextResponse.json({ error: campCheck.error }, { status: 400 });
      }
      const res = await updateCampaignNotesAndPulseContext(adapter, session.bridgeUserId, {
        campaignId: campCheck.value,
        internalNotes: typeof body.internalNotes === 'string' ? body.internalNotes : undefined,
        additionalMerchantExpensesCents:
          body.additionalMerchantExpensesCents !== undefined
            ? Number(body.additionalMerchantExpensesCents)
            : undefined,
        pulseContext: body.pulseContext as Record<string, string> | undefined,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'log_delivery_time') {
      const merchCheck = validateRequiredUuid(body.merchantId, 'merchantId');
      if (!merchCheck.ok) {
        return NextResponse.json({ error: merchCheck.error }, { status: 400 });
      }
      const campCheck = validateRequiredUuid(body.campaignId, 'campaignId');
      if (!campCheck.ok) {
        return NextResponse.json({ error: campCheck.error }, { status: 400 });
      }
      const res = await logOperatorDeliveryTime(adapter, session.bridgeUserId, {
        merchantId: merchCheck.value,
        campaignId: campCheck.value,
        activityCategory: body.activityCategory as Parameters<
          typeof logOperatorDeliveryTime
        >[2]['activityCategory'],
        minutesSpent: Number(body.minutesSpent),
        note: typeof body.note === 'string' ? body.note : '',
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'resolve_review_flag') {
      const txCheck = validateRequiredUuid(body.transactionId, 'transactionId');
      if (!txCheck.ok) {
        return NextResponse.json({ error: txCheck.error }, { status: 400 });
      }
      const res = await resolveRedemptionReviewFlag(adapter, session.bridgeUserId, {
        transactionId: txCheck.value,
        resolutionNote: String(body.resolutionNote || 'Reviewed by BaraTrust operator'),
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'upsert_member' || action === 'revoke_member' || action === 'reactivate_member') {
      const merchCheck = validateRequiredUuid(body.merchantId, 'merchantId');
      if (!merchCheck.ok) {
        return NextResponse.json({ error: merchCheck.error }, { status: 400 });
      }
      let validatedMembershipId: string | undefined;
      if (action === 'revoke_member' || action === 'reactivate_member') {
        const memCheck = validateRequiredUuid(body.membershipId, 'membershipId');
        if (!memCheck.ok) {
          return NextResponse.json({ error: memCheck.error }, { status: 400 });
        }
        validatedMembershipId = memCheck.value;
      }
      const locCheck = validateOptionalUuid(body.locationId, 'locationId');
      if (!locCheck.ok) {
        return NextResponse.json({ error: locCheck.error }, { status: 400 });
      }
      const res = await manageMerchantStaffAccess(adapter, session.bridgeUserId, {
        merchantId: merchCheck.value,
        action,
        membershipId: validatedMembershipId,
        email: typeof body.email === 'string' ? body.email : undefined,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        role:
          body.role === 'merchant_owner' ||
          body.role === 'merchant_manager' ||
          body.role === 'merchant_employee'
            ? body.role
            : undefined,
        locationId: locCheck.value,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    return NextResponse.json({ error: 'Unsupported operator campaign action.' }, { status: 400 });
  } catch (err) {
    const safe = sanitizeBridgeApiError(
      err,
      'Operator update failed.',
      'BRIDGE_OPERATOR_CAMPAIGNS_PATCH'
    );
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}
