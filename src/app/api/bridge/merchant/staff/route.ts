import { NextResponse } from 'next/server';
import { authorizeBridgeOperation } from '@/lib/bridge/auth';
import { withBridgeTransaction } from '@/db/bridge-pool';
import {
  getBridgeActiveDbAdapter,
  resolveServerBridgeStaffSession,
} from '@/lib/bridge/server-auth';
import { manageMerchantStaffAccess } from '@/lib/bridge/operator-service';

export const dynamic = 'force-dynamic';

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

  const authz = authorizeBridgeOperation({
    principal: session.principal,
    permission: 'staff:manage_own',
    targetMerchantId: merchantId,
  });
  if (!authz.allowed) {
    return NextResponse.json(
      { error: 'Staff management requires Merchant Owner or BaraTrust Operator role.', reason: authz.reason },
      { status: authz.httpStatus }
    );
  }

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
        ORDER BY sm.role ASC, u.display_name ASC`,
      [merchantId]
    );
    const locRes = await tx.query<{ id: string; name: string }>(
      `SELECT id, name FROM bridge_locations WHERE merchant_id = $1 ORDER BY created_at ASC`,
      [merchantId]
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

  return NextResponse.json(rows);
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

  try {
    const body = await req.json();
    const merchantId = String(body.merchantId || session.activeMerchantId || '');
    const authz = authorizeBridgeOperation({
      principal: session.principal,
      permission: 'staff:manage_own',
      targetMerchantId: merchantId,
    });
    if (!authz.allowed) {
      return NextResponse.json(
        { error: 'Staff management denied.', reason: authz.reason },
        { status: authz.httpStatus }
      );
    }

    const res = await manageMerchantStaffAccess(adapter, session.bridgeUserId, {
      merchantId,
      action: body.action,
      membershipId: body.membershipId,
      email: body.email,
      displayName: body.displayName,
      role: body.role,
      locationId: body.locationId ?? null,
    });
    return NextResponse.json({ ok: true, result: res });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Staff update failed.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
