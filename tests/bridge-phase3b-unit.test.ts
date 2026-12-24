import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeBridgeOperation,
  resolveBridgePrincipalFromClerk,
  type BridgeAuthPrincipal,
  type BridgeStaffMembershipRecord,
} from '../src/lib/bridge/auth';
import {
  bridgeMerchantCampaignConfigSchema,
  canTransitionCampaignStatus,
  getLocalBusinessClock,
  isBridgeSyntheticPreviewsEnabled,
  isCampaignPubliclyAccessible,
  isWithinLocalBusinessWindow,
} from '../src/lib/bridge/campaign-config';
import {
  findPrimarySyntheticCampaign,
  findSyntheticCampaignBySlugs,
  listSyntheticPublicMerchants,
} from '../src/lib/bridge/synthetic-merchants';
import { withBridgeTransaction, type BridgeTransactionAdapter } from '../src/db/bridge-pool';

// =============================================================================
// UNIT & MOCKED TESTS — RBAC, ISOLATION, LIFECYCLE, TIMEZONES & FEATURE FLAGS
// =============================================================================

const MERCHANT_A = '11111111-1111-4111-8111-111111111111';
const MERCHANT_B = '22222222-2222-4222-8222-222222222222';
const LOC_A1 = 'aaaa1111-1111-4111-8111-111111111111';
const LOC_A2 = 'aaaa2222-2222-4222-8222-222222222222';

function makeMembership(overrides: Partial<BridgeStaffMembershipRecord>): BridgeStaffMembershipRecord {
  return {
    id: 'mem-1',
    merchantId: MERCHANT_A,
    locationId: null,
    userId: 'user-1',
    role: 'merchant_owner',
    isActive: true,
    revokedAt: null,
    ...overrides,
  };
}

test('Phase 3B Unit — Clerk identity resolution rejects unverified emails from BaraTrust Admin', () => {
  const unverifiedAdmin = resolveBridgePrincipalFromClerk(
    {
      id: 'user_fake_admin',
      firstName: 'Spoof',
      primaryEmailAddress: {
        emailAddress: 'todd@baratrust.com',
        verification: { status: 'unverified' },
      },
    },
    []
  );
  assert.ok(unverifiedAdmin);
  assert.equal(unverifiedAdmin.isBaratrustAdmin, false);

  const verifiedAdmin = resolveBridgePrincipalFromClerk(
    {
      id: 'user_todd_verified',
      firstName: 'Todd',
      lastName: 'Tebo',
      primaryEmailAddress: {
        emailAddress: 'todd@baratrust.com',
        verification: { status: 'verified' },
      },
    },
    []
  );
  assert.ok(verifiedAdmin);
  assert.equal(verifiedAdmin.isBaratrustAdmin, true);
});

test('Phase 3B Unit — Role permissions, merchant isolation, location isolation, and membership revocation', () => {
  // Unauthenticated blocked (401)
  const unauth = authorizeBridgeOperation({
    principal: null,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId: MERCHANT_A,
  });
  assert.equal(unauth.allowed, false);
  if (!unauth.allowed) assert.equal(unauth.httpStatus, 401);

  // BaraTrust Admin can configure campaigns across merchants
  const admin: BridgeAuthPrincipal = {
    clerkUserId: 'user_admin',
    email: 'todd@baratrust.com',
    displayName: 'Todd Tebo',
    isBaratrustAdmin: true,
    memberships: [],
  };
  const adminConfig = authorizeBridgeOperation({
    principal: admin,
    permission: 'campaign:configure',
    targetMerchantId: MERCHANT_A,
  });
  assert.equal(adminConfig.allowed, true);
  if (adminConfig.allowed) assert.equal(adminConfig.effectiveRole, 'baratrust_admin');

  // Merchant Owner — allowed own financial reports, denied campaign config, denied Merchant B
  const ownerA: BridgeAuthPrincipal = {
    clerkUserId: 'user_owner_a',
    email: 'owner@lanternlane.example',
    displayName: 'Owner A',
    isBaratrustAdmin: false,
    memberships: [makeMembership({ merchantId: MERCHANT_A, role: 'merchant_owner', locationId: null })],
  };
  assert.equal(
    authorizeBridgeOperation({
      principal: ownerA,
      permission: 'report:view_financials',
      targetMerchantId: MERCHANT_A,
    }).allowed,
    true
  );
  const ownerConfigAttempt = authorizeBridgeOperation({
    principal: ownerA,
    permission: 'campaign:configure',
    targetMerchantId: MERCHANT_A,
  });
  assert.equal(ownerConfigAttempt.allowed, false);
  if (!ownerConfigAttempt.allowed) assert.equal(ownerConfigAttempt.reason, 'insufficient_role_permission');

  const ownerCrossMerchant = authorizeBridgeOperation({
    principal: ownerA,
    permission: 'report:view_financials',
    targetMerchantId: MERCHANT_B,
  });
  assert.equal(ownerCrossMerchant.allowed, false);
  if (!ownerCrossMerchant.allowed) assert.equal(ownerCrossMerchant.reason, 'cross_merchant_denied');

  // Merchant Employee assigned to LOC_A1 — allowed redeem at LOC_A1, denied at LOC_A2, denied financial report
  const empA1: BridgeAuthPrincipal = {
    clerkUserId: 'user_emp_a1',
    email: 'cashier@lanternlane.example',
    displayName: 'Cashier A1',
    isBaratrustAdmin: false,
    memberships: [makeMembership({ merchantId: MERCHANT_A, role: 'merchant_employee', locationId: LOC_A1 })],
  };
  assert.equal(
    authorizeBridgeOperation({
      principal: empA1,
      permission: 'redemption:verify_and_redeem',
      targetMerchantId: MERCHANT_A,
      targetLocationId: LOC_A1,
    }).allowed,
    true
  );
  const empWrongLoc = authorizeBridgeOperation({
    principal: empA1,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId: MERCHANT_A,
    targetLocationId: LOC_A2,
  });
  assert.equal(empWrongLoc.allowed, false);
  if (!empWrongLoc.allowed) assert.equal(empWrongLoc.reason, 'cross_location_denied');

  const empFinancials = authorizeBridgeOperation({
    principal: empA1,
    permission: 'report:view_financials',
    targetMerchantId: MERCHANT_A,
    targetLocationId: LOC_A1,
  });
  assert.equal(empFinancials.allowed, false);
  if (!empFinancials.allowed) assert.equal(empFinancials.reason, 'insufficient_role_permission');

  // Revoked membership immediately denied
  const revokedStaff: BridgeAuthPrincipal = {
    clerkUserId: 'user_revoked',
    email: 'former@lanternlane.example',
    displayName: 'Former Staff',
    isBaratrustAdmin: false,
    memberships: [
      makeMembership({
        merchantId: MERCHANT_A,
        role: 'merchant_employee',
        locationId: LOC_A1,
        isActive: false,
        revokedAt: '2026-12-20T12:00:00Z',
      }),
    ],
  };
  const revokedRes = authorizeBridgeOperation({
    principal: revokedStaff,
    permission: 'redemption:verify_and_redeem',
    targetMerchantId: MERCHANT_A,
    targetLocationId: LOC_A1,
  });
  assert.equal(revokedRes.allowed, false);
  if (!revokedRes.allowed) assert.equal(revokedRes.reason, 'membership_revoked');
});

test('Phase 3B Unit — Campaign lifecycle transitions, fail-closed public visibility, and IANA timezone windows', () => {
  assert.equal(canTransitionCampaignStatus('draft', 'scheduled'), true);
  assert.equal(canTransitionCampaignStatus('active', 'paused'), true);
  assert.equal(canTransitionCampaignStatus('archived', 'active'), false);
  assert.equal(canTransitionCampaignStatus('ended', 'active'), false);

  const now = new Date('2026-06-10T22:30:00Z'); // Wed 6:30 PM EDT (America/Kentucky/Louisville = UTC-4)
  assert.equal(
    isCampaignPubliclyAccessible(
      { status: 'draft', startsAtIso: '2026-06-01T00:00:00Z', endsAtIso: '2026-07-01T00:00:00Z' },
      now
    ).accessible,
    false
  );
  assert.equal(
    isCampaignPubliclyAccessible(
      { status: 'paused', startsAtIso: '2026-06-01T00:00:00Z', endsAtIso: '2026-07-01T00:00:00Z' },
      now
    ).accessible,
    false
  );
  assert.equal(
    isCampaignPubliclyAccessible(
      { status: 'active', startsAtIso: '2026-06-01T00:00:00Z', endsAtIso: '2026-07-01T00:00:00Z' },
      now
    ).accessible,
    true
  );
  assert.equal(
    isCampaignPubliclyAccessible(
      { status: 'active', startsAtIso: '2026-06-15T00:00:00Z', endsAtIso: '2026-07-01T00:00:00Z' },
      now
    ).reason,
    'before_start'
  );

  // Timezone evaluation: 2026-06-10T22:30:00Z is Wed 18:30 in Louisville (EDT) and Wed 15:30 in Los Angeles (PDT)
  const louClock = getLocalBusinessClock(now, 'America/Kentucky/Louisville');
  assert.equal(louClock.weekday, 3); // Wednesday
  assert.equal(louClock.hour, 18);
  assert.equal(louClock.minute, 30);

  const inLouisvilleWindow = isWithinLocalBusinessWindow({
    now,
    businessTimezone: 'America/Kentucky/Louisville',
    eligibleWeekdays: [3],
    windowStartMinute: 17 * 60, // 5:00 PM
    windowEndMinute: 21 * 60, // 9:00 PM
  });
  assert.equal(inLouisvilleWindow.eligible, true);

  // Same UTC instant is 3:30 PM in Los Angeles -> outside 5:00 PM – 9:00 PM window!
  const inLaWindow = isWithinLocalBusinessWindow({
    now,
    businessTimezone: 'America/Los_Angeles',
    eligibleWeekdays: [3],
    windowStartMinute: 17 * 60,
    windowEndMinute: 21 * 60,
  });
  assert.equal(inLaWindow.eligible, false);
});

test('Phase 3B Unit — Configuration validator blocks invalid money, dates, exposure caps, and unapproved randomized live campaigns', () => {
  const validLiveGuaranteed = {
    merchant: {
      id: MERCHANT_A,
      slug: 'fairway-pines',
      businessName: 'Fairway Pines Golf',
      tagline: 'Simulator Lounge',
      industryLabel: 'Golf Simulator',
      logoText: 'FP',
      colors: { primary: '#0F3D2E', accent: '#D4A12A', surface: '#F4F7F4', ink: '#10241D' },
    },
    location: {
      id: LOC_A1,
      name: 'Main Clubhouse',
      cityState: 'Louisville, KY',
      businessTimezone: 'America/Kentucky/Louisville',
    },
    campaign: {
      id: 'camp-1',
      slug: 'tuesday-bay-pass',
      name: 'Tuesday Bay Pass',
      experienceTemplate: 'guaranteed-offer',
      status: 'active',
      isPrimaryForMerchant: true,
      allowRandomizedLive: false,
      isSyntheticPreview: false,
      startsAtIso: '2026-07-01T00:00:00-04:00',
      endsAtIso: '2026-07-29T23:59:59-04:00',
      eligibleWeekdays: [2],
      windowStartMinute: 660,
      windowEndMinute: 960,
      windowSummaryLabel: 'Tuesdays, 11 AM – 4 PM',
      headline: 'Unlock 30 Bonus Minutes',
      subheadline: 'Guaranteed weekday pass.',
      ctaLabel: 'Unlock Pass',
      maxPromotionalExposureCents: 20000,
      serviceFeeCents: 49900,
      rewards: [
        {
          id: 'r1',
          codePrefix: 'FP',
          title: '30 Bonus Minutes',
          subtitle: 'With 1-hour bay booking',
          badgeLabel: 'Guaranteed',
          isPriceDiscount: false,
          retailValueCents: 2500,
          discountCents: 0,
          physicalCogsCents: 200,
          minSpendCents: 5000,
          distributionWeight: 100,
          maxInventory: 100,
          terms: ['One per visit.'],
        },
      ],
    },
  };

  assert.equal(bridgeMerchantCampaignConfigSchema.safeParse(validLiveGuaranteed).success, true);

  // Randomized live campaign blocked by default when allowRandomizedLive is false
  const unapprovedRandomLive = structuredClone(validLiveGuaranteed);
  unapprovedRandomLive.campaign.experienceTemplate = 'mystery-lantern';
  assert.equal(bridgeMerchantCampaignConfigSchema.safeParse(unapprovedRandomLive).success, false);

  // Price discount with non-zero physical COGS blocked (Refined Option A invariant)
  const doubleCountedDiscount = structuredClone(validLiveGuaranteed);
  doubleCountedDiscount.campaign.rewards[0].isPriceDiscount = true;
  doubleCountedDiscount.campaign.rewards[0].discountCents = 500;
  doubleCountedDiscount.campaign.rewards[0].physicalCogsCents = 500;
  assert.equal(bridgeMerchantCampaignConfigSchema.safeParse(doubleCountedDiscount).success, false);

  // Exposure overflow blocked
  const overExposure = structuredClone(validLiveGuaranteed);
  overExposure.campaign.maxPromotionalExposureCents = 1000; // < 200 * 100 = 20000
  assert.equal(bridgeMerchantCampaignConfigSchema.safeParse(overExposure).success, false);

  // Invalid date range blocked
  const badDates = structuredClone(validLiveGuaranteed);
  badDates.campaign.endsAtIso = '2026-06-01T00:00:00-04:00';
  assert.equal(bridgeMerchantCampaignConfigSchema.safeParse(badDates).success, false);
});

test('Phase 3B Unit — Synthetic preview catalog, template switching, and fail-closed production flag', () => {
  // Default-off when env unset
  assert.equal(isBridgeSyntheticPreviewsEnabled({}), false);
  // Enabled only when explicitly true in non-production
  assert.equal(
    isBridgeSyntheticPreviewsEnabled({ BRIDGE_SYNTHETIC_PREVIEWS_ENABLED: 'true', VERCEL_ENV: 'development' }),
    true
  );
  // STRICT FAIL-CLOSED in Vercel production even if flag is set!
  assert.equal(
    isBridgeSyntheticPreviewsEnabled({ BRIDGE_SYNTHETIC_PREVIEWS_ENABLED: 'true', VERCEL_ENV: 'production' }),
    false
  );

  // Three visibly distinct fictional merchants across both templates
  const publicMerchants = listSyntheticPublicMerchants();
  assert.equal(publicMerchants.length, 3);
  const templates = new Set(publicMerchants.map((m) => m.campaign.experienceTemplate));
  assert.equal(templates.has('mystery-lantern'), true);
  assert.equal(templates.has('guaranteed-offer'), true);

  // Active merchants resolve; unpublished draft returns null (404)
  assert.ok(findPrimarySyntheticCampaign('lantern-lane'));
  assert.ok(findPrimarySyntheticCampaign('fairway-pines-golf'));
  assert.ok(findPrimarySyntheticCampaign('riverbend-goods'));
  assert.equal(findSyntheticCampaignBySlugs('lantern-lane', 'unpublished-spring-draft'), null);
});

test('Phase 3B Mocked — Transaction helper retries PostgreSQL 40001 serialization errors but never retries 23505 unique violations', async () => {
  let attempts = 0;
  const retryAdapter: BridgeTransactionAdapter = {
    async executeInTransaction<T>(fn: Parameters<BridgeTransactionAdapter['executeInTransaction']>[0]): Promise<T> {
      attempts += 1;
      if (attempts < 2) {
        const err = Object.assign(new Error('could not serialize access'), { code: '40001' });
        throw err;
      }
      return (await fn({ query: async () => ({ rows: [] }) })) as T;
    },
  };
  const out = await withBridgeTransaction(retryAdapter, async () => 'recovered', {
    maxAttempts: 3,
    retryDelayMs: 1,
  });
  assert.equal(out, 'recovered');
  assert.equal(attempts, 2);

  let uniqueAttempts = 0;
  const uniqueFailAdapter: BridgeTransactionAdapter = {
    async executeInTransaction() {
      uniqueAttempts += 1;
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    },
  };
  await assert.rejects(
    () => withBridgeTransaction(uniqueFailAdapter, async () => 'ok', { maxAttempts: 3, retryDelayMs: 1 }),
    /duplicate key/
  );
  assert.equal(uniqueAttempts, 1);
});
