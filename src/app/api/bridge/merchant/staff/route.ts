import { NextResponse } from 'next/server';
import {
  BRIDGE_UUID_REGEX,
  parseJsonRequestBody,
  sanitizeBridgeApiError,
  validateOptionalUuid,
  validateRequiredUuid,
} from '@/lib/bridge/api-validation';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import { withBridgeTransaction } from '@/db/bridge-pool';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { manageMerchantStaffAccess } from '@/lib/bridge/operator-service';
import { BridgeAuthorizationError } from '@/lib/bridge/transactions';

export const dynamic = 'force-dynamic';

const UUID_REGEX = BRIDGE_UUID_REGEX;

/**
 * GET / POST /api/bridge/merchant/staff
 * Authorized staff management strictly limited to `merchant_owner` (own merchant)
 * and `baratrust_admin`. `merchant_manager` and `merchant_employee` receive 403.
 */
export async function GET(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  if (!session) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  }

  const url = new URL(req.url);
  const merchantId = url.searchParams.get('merchantId')?.trim() || session.activeMerchantId;
  if (!merchantId) {
    return NextResponse.json({ error: 'merchantId is required.' }, { status: 400 });
  }
  if (!UUID_REGEX.test(merchantId)) {
    return NextResponse.json({ error: 'Invalid merchantId format.' }, { status: 400 });
  }

  const requestedLocationId = url.searchParams.get('locationId')?.trim() || null;
  if (requestedLocationId && !UUID_REGEX.test(requestedLocationId)) {
    return NextResponse.json({ error: 'Invalid locationId format.' }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'staff:manage_own',
    targetMerchantId: merchantId,
    targetLocationId:
      requestedLocationId ??
      (merchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined),
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Staff management requires Merchant Owner or BaraTrust Operator role.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  try {
    const rows = await withBridgeTransaction(adapter, async (tx) => {
      const staffRes = await tx.query<{
        id: string;
        user_id: string;
        display_name: string;
        email: string;
        role: string;
        location_id: string | null;
        location_name: string | null;
        is_active: boolean;
        revoked_at: Date | string | null;
      }>(
        `SELECT sm.id, sm.user_id, u.display_name, u.email, sm.role,
                sm.location_id, l.name AS location_name, sm.is_active, sm.revoked_at
           FROM bridge_staff_memberships sm
           JOIN bridge_users u ON u.id = sm.user_id
           LEFT JOIN bridge_locations l ON l.id = sm.location_id AND l.merchant_id = sm.merchant_id
          WHERE sm.merchant_id = $1
            AND ($2::uuid IS NULL OR sm.location_id = $2::uuid)
          ORDER BY sm.role ASC, u.display_name ASC`,
        [merchantId, authz.scopedLocationId]
      );
      const locRes = await tx.query<{ id: string; name: string }>(
        `SELECT id, name
           FROM bridge_locations
          WHERE merchant_id = $1
            AND ($2::uuid IS NULL OR id = $2::uuid)
          ORDER BY created_at ASC`,
        [merchantId, authz.scopedLocationId]
      );
      return {
        locations: locRes.rows,
        staff: staffRes.rows.map((r) => ({
          id: r.id,
          userId: r.user_id,
          displayName: r.display_name,
          email: r.email,
          role: r.role,
          locationId: r.location_id,
          locationName: r.location_name,
          isActive: Boolean(r.is_active),
          revokedAtIso: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
        })),
      };
    });

    return NextResponse.json(rows, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
  } catch (err) {
    console.error('[BRIDGE_MERCHANT_STAFF_GET_ERROR]', err);
    return NextResponse.json({ error: 'Failed to load staff memberships.' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) {
    return NextResponse.json({ error: 'Bridge local database is not configured.' }, { status: 503 });
  }

  const session = await resolveServerBridgeStaffSession(adapter, req);
  if (!session) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  }

  const parsedBody = await parseJsonRequestBody(req);
  if (!parsedBody.ok) {
    return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  }
  const body = parsedBody.body;

  const merchantCheck = validateRequiredUuid(
    body.merchantId ?? session.activeMerchantId,
    'merchantId'
  );
  if (!merchantCheck.ok) {
    return NextResponse.json({ error: merchantCheck.error }, { status: 400 });
  }
  const merchantId = merchantCheck.value;

  const locCheck = validateOptionalUuid(body.locationId, 'locationId');
  if (!locCheck.ok) {
    return NextResponse.json({ error: locCheck.error }, { status: 400 });
  }

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'staff:manage_own',
    targetMerchantId: merchantId,
    targetLocationId:
      locCheck.value ??
      (merchantId === session.activeMerchantId
        ? (session.activeLocationId ?? undefined)
        : undefined),
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Staff management denied.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

  const action = body.action;
  if (
    action !== 'upsert_member' &&
    action !== 'revoke_member' &&
    action !== 'reactivate_member'
  ) {
    return NextResponse.json(
      { error: 'Invalid staff action.' },
      { status: 400 }
    );
  }

  let validatedMembershipId: string | undefined;
  if (action === 'revoke_member' || action === 'reactivate_member') {
    const memCheck = validateRequiredUuid(body.membershipId, 'membershipId');
    if (!memCheck.ok) {
      return NextResponse.json({ error: memCheck.error }, { status: 400 });
    }
    validatedMembershipId = memCheck.value;
  }

  if (
    action === 'upsert_member' &&
    body.role !== 'merchant_owner' &&
    body.role !== 'merchant_manager' &&
    body.role !== 'merchant_employee'
  ) {
    return NextResponse.json(
      { error: 'Invalid staff role.' },
      { status: 400 }
    );
  }

  try {
    const res = await manageMerchantStaffAccess(adapter, session.bridgeUserId, {
      merchantId,
      scopedLocationId: authz.scopedLocationId,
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
  } catch (err) {
    if (err instanceof BridgeAuthorizationError) {
      return NextResponse.json(
        { error: err.message, reason: 'cross_location_denied' },
        { status: 403 }
      );
    }
    const safe = sanitizeBridgeApiError(err, 'Staff update failed.', 'BRIDGE_MERCHANT_STAFF_POST');
    return NextResponse.json({ error: safe.error }, { status: safe.status });
  }
}
