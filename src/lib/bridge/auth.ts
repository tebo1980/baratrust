import {
  evaluateClerkOperatorIdentity,
  type ClerkLikeUser,
} from '@/lib/auth/operator';

/**
 * BaraTrust Bridge — Server-Enforced RBAC & Tenant Isolation Helpers (Phase 3B)
 *
 * Authentication model:
 * - Individual Clerk-authenticated accounts only (shared counter stations &
 *   standalone 4-digit PIN authentication are explicitly excluded).
 * - BaraTrust Administrators reuse `evaluateClerkOperatorIdentity()` from
 *   `@/lib/auth/operator`, which requires server-verified Clerk identity.
 * - Merchant Owners and Merchant Employees are bound to explicit DB membership
 *   records (`bridge_staff_memberships`) checked on EVERY protected server call.
 */

export type BridgeRole =
  | 'baratrust_admin'
  | 'merchant_owner'
  | 'merchant_manager'
  | 'merchant_employee';

export type BridgePermission =
  | 'merchant:manage_all'
  | 'campaign:configure'
  | 'campaign:pause_own'
  | 'campaign:view_own'
  | 'staff:manage_own'
  | 'operator:view_internal_economics'
  | 'report:view_financials'
  | 'report:approve_human_review'
  | 'redemption:verify_and_redeem'
  | 'transaction:record'
  | 'transaction:reverse';

export interface BridgeStaffMembershipRecord {
  id: string;
  merchantId: string;
  locationId: string | null; // null = merchant-wide access (typical for owner); non-null = location-scoped
  userId: string;
  role: 'merchant_owner' | 'merchant_manager' | 'merchant_employee';
  isActive: boolean;
  revokedAt: string | Date | null;
}

export interface BridgeAuthPrincipal {
  clerkUserId: string;
  email: string;
  displayName: string;
  isBaratrustAdmin: boolean;
  memberships: readonly BridgeStaffMembershipRecord[];
}

export interface BridgeAuthorizationRequest {
  principal: BridgeAuthPrincipal | null | undefined;
  permission: BridgePermission;
  targetMerchantId?: string;
  targetLocationId?: string;
}

export type BridgeAuthorizationDecision =
  | {
      allowed: true;
      effectiveRole: BridgeRole;
      scopedMerchantId: string | null;
      scopedLocationId: string | null;
    }
  | {
      allowed: false;
      httpStatus: 401 | 403;
      reason:
        | 'unauthenticated'
        | 'no_active_membership'
        | 'membership_revoked'
        | 'cross_merchant_denied'
        | 'cross_location_denied'
        | 'insufficient_role_permission';
    };

const ROLE_PERMISSIONS: Readonly<Record<BridgeRole, ReadonlySet<BridgePermission>>> = {
  baratrust_admin: new Set<BridgePermission>([
    'merchant:manage_all',
    'campaign:configure',
    'campaign:pause_own',
    'campaign:view_own',
    'staff:manage_own',
    'operator:view_internal_economics',
    'report:view_financials',
    'report:approve_human_review',
    'redemption:verify_and_redeem',
    'transaction:record',
    'transaction:reverse',
  ]),
  merchant_owner: new Set<BridgePermission>([
    'campaign:pause_own',
    'campaign:view_own',
    'staff:manage_own',
    'report:view_financials',
    'redemption:verify_and_redeem',
    'transaction:record',
    'transaction:reverse',
  ]),
  merchant_manager: new Set<BridgePermission>([
    'campaign:pause_own',
    'campaign:view_own',
    'report:view_financials',
    'redemption:verify_and_redeem',
    'transaction:record',
    'transaction:reverse',
  ]),
  merchant_employee: new Set<BridgePermission>([
    'redemption:verify_and_redeem',
    'transaction:record',
  ]),
};

export function roleHasBridgePermission(role: BridgeRole, permission: BridgePermission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/**
 * Resolves a server-verified Clerk user + active DB memberships into a BridgeAuthPrincipal.
 * Reuses `evaluateClerkOperatorIdentity()` so unverified Clerk emails never grant admin access.
 */
export function resolveBridgePrincipalFromClerk(
  clerkUser: ClerkLikeUser | null | undefined,
  memberships: readonly BridgeStaffMembershipRecord[]
): BridgeAuthPrincipal | null {
  const evaluated = evaluateClerkOperatorIdentity(clerkUser);
  if (!evaluated) return null;

  return {
    clerkUserId: evaluated.id,
    email: evaluated.email,
    displayName: evaluated.name,
    isBaratrustAdmin: evaluated.isOperator,
    memberships,
  };
}

/**
 * Pure server-side authorization evaluator enforcing:
 * 1. Authentication required (401)
 * 2. BaraTrust Administrators have full cross-merchant operational/config permissions
 * 3. Merchant Owners & Employees are strictly isolated to their own active `merchantId`
 * 4. Revoked memberships (`isActive === false` or `revokedAt !== null`) are immediately rejected
 * 5. Location-scoped employees (`membership.locationId !== null`) cannot operate on another location
 * 6. Role-based least-privilege permissions (`merchant_employee` has ZERO financial reporting or config access)
 */
export function authorizeBridgeOperation(
  req: BridgeAuthorizationRequest
): BridgeAuthorizationDecision {
  const { principal, permission, targetMerchantId, targetLocationId } = req;

  if (!principal || !principal.clerkUserId) {
    return { allowed: false, httpStatus: 401, reason: 'unauthenticated' };
  }

  // BaraTrust Administrators (verified via Clerk operator allowlist)
  if (principal.isBaratrustAdmin) {
    if (!roleHasBridgePermission('baratrust_admin', permission)) {
      return { allowed: false, httpStatus: 403, reason: 'insufficient_role_permission' };
    }
    return {
      allowed: true,
      effectiveRole: 'baratrust_admin',
      scopedMerchantId: targetMerchantId ?? null,
      scopedLocationId: targetLocationId ?? null,
    };
  }

  // Non-admins can NEVER invoke platform-wide admin operations without a merchant scope
  if (!targetMerchantId) {
    return { allowed: false, httpStatus: 403, reason: 'insufficient_role_permission' };
  }

  // Check if user has any membership for the target merchant
  const matchingMerchantMemberships = principal.memberships.filter(
    (m) => m.merchantId === targetMerchantId
  );

  if (matchingMerchantMemberships.length === 0) {
    // Distinguish whether they have another merchant membership (cross-merchant probe)
    const hasOtherMerchant = principal.memberships.some((m) => m.isActive && !m.revokedAt);
    return {
      allowed: false,
      httpStatus: 403,
      reason: hasOtherMerchant ? 'cross_merchant_denied' : 'no_active_membership',
    };
  }

  const activeMemberships = matchingMerchantMemberships.filter(
    (m) => m.isActive && m.revokedAt === null
  );
  if (activeMemberships.length === 0) {
    return { allowed: false, httpStatus: 403, reason: 'membership_revoked' };
  }

  // Enforce role permission matrix across all active memberships for this merchant
  const permittedMemberships = activeMemberships.filter((m) =>
    roleHasBridgePermission(m.role, permission)
  );
  if (permittedMemberships.length === 0) {
    return { allowed: false, httpStatus: 403, reason: 'insufficient_role_permission' };
  }

  // Enforce location isolation across all permitted memberships (merchant-wide null or matching locationId).
  // When no specific targetLocationId is requested, prefer a merchant-wide membership if present
  // and otherwise fall back to the first permitted location-scoped membership (returning its locationId).
  const matchingLocationMembership = targetLocationId
    ? permittedMemberships.find(
        (m) => m.locationId === null || m.locationId === targetLocationId
      )
    : permittedMemberships.find((m) => m.locationId === null) ?? permittedMemberships[0];
  if (!matchingLocationMembership) {
    return { allowed: false, httpStatus: 403, reason: 'cross_location_denied' };
  }

  return {
    allowed: true,
    effectiveRole: matchingLocationMembership.role,
    scopedMerchantId: matchingLocationMembership.merchantId,
    scopedLocationId: matchingLocationMembership.locationId ?? targetLocationId ?? null,
  };
}
