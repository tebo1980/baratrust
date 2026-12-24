import { withBridgeTransaction, type BridgeTransactionAdapter } from '@/db/bridge-pool';
import { SYNTHETIC_MERCHANT_CAMPAIGNS } from '@/lib/bridge/synthetic-merchants';

/**
 * Deterministic UUIDs for disposable local PostgreSQL synthetic fixtures.
 * Strictly fictional test entities — NEVER applied to production Neon.
 */
export const LOCAL_SYNTHETIC_IDS = {
  merchants: {
    lanternLane: '11111111-1111-4111-8111-111111111101',
    fairwayPines: '11111111-1111-4111-8111-111111111102',
    riverbendGoods: '11111111-1111-4111-8111-111111111103',
  },
  locations: {
    lanternMain: '22222222-2222-4222-8222-222222222201',
    fairwayEast: '22222222-2222-4222-8222-222222222202',
    riverbendDowntown: '22222222-2222-4222-8222-222222222203',
  },
  campaigns: {
    lanternWednesday: '33333333-3333-4333-8333-333333333301',
    lanternDraft: '33333333-3333-4333-8333-333333333304',
    lanternRefundsCompleted: '33333333-3333-4333-8333-333333333305',
    fairwayTuesday: '33333333-3333-4333-8333-333333333302',
    fairwayExhausted: '33333333-3333-4333-8333-333333333306',
    fairwayPaused: '33333333-3333-4333-8333-333333333307',
    riverbendMidweek: '33333333-3333-4333-8333-333333333303',
    riverbendZeroTx: '33333333-3333-4333-8333-333333333308',
  },
  users: {
    baratrustAdmin: '44444444-4444-4444-8444-444444444401',
    fairwayOwner: '44444444-4444-4444-8444-444444444402',
    fairwayEmployeeA: '44444444-4444-4444-8444-444444444403',
    fairwayEmployeeB: '44444444-4444-4444-8444-444444444404',
    riverbendEmployee: '44444444-4444-4444-8444-444444444405',
    fairwayRevoked: '44444444-4444-4444-8444-444444444406',
    lanternEmployee: '44444444-4444-4444-8444-444444444407',
    fairwayManager: '44444444-4444-4444-8444-444444444408',
    lanternOwner: '44444444-4444-4444-8444-444444444409',
    riverbendOwner: '44444444-4444-4444-8444-444444444410',
  },
} as const;

export const LOCAL_TEST_STAFF_ACTORS = [
  {
    actorKey: 'owner_fairway',
    userId: LOCAL_SYNTHETIC_IDS.users.fairwayOwner,
    clerkUserId: 'clerk_syn_owner_fairway',
    email: 'owner@fairwaypines.example',
    displayName: 'Alex Morgan (Fairway Pines Owner)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
    locationId: null as string | null,
    role: 'merchant_owner' as const,
    isActive: true,
  },
  {
    actorKey: 'emp_fairway_a',
    userId: LOCAL_SYNTHETIC_IDS.users.fairwayEmployeeA,
    clerkUserId: 'clerk_syn_emp_fairway_a',
    email: 'cashier-a@fairwaypines.example',
    displayName: 'Jamie Chen (Fairway Pines Cashier A)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
    locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
    role: 'merchant_employee' as const,
    isActive: true,
  },
  {
    actorKey: 'emp_fairway_b',
    userId: LOCAL_SYNTHETIC_IDS.users.fairwayEmployeeB,
    clerkUserId: 'clerk_syn_emp_fairway_b',
    email: 'cashier-b@fairwaypines.example',
    displayName: 'Taylor Brooks (Fairway Pines Cashier B)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
    locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
    role: 'merchant_employee' as const,
    isActive: true,
  },
  {
    actorKey: 'emp_riverbend_a',
    userId: LOCAL_SYNTHETIC_IDS.users.riverbendEmployee,
    clerkUserId: 'clerk_syn_emp_riverbend_a',
    email: 'register@riverbendgoods.example',
    displayName: 'Casey Miller (Riverbend Goods Register)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.riverbendGoods,
    locationId: LOCAL_SYNTHETIC_IDS.locations.riverbendDowntown,
    role: 'merchant_employee' as const,
    isActive: true,
  },
  {
    actorKey: 'emp_lantern_a',
    userId: LOCAL_SYNTHETIC_IDS.users.lanternEmployee,
    clerkUserId: 'clerk_syn_emp_lantern_a',
    email: 'host@lanternlane.example',
    displayName: 'Riley Park (Lantern Lane Host)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.lanternLane,
    locationId: LOCAL_SYNTHETIC_IDS.locations.lanternMain,
    role: 'merchant_employee' as const,
    isActive: true,
  },
  {
    actorKey: 'emp_fairway_revoked',
    userId: LOCAL_SYNTHETIC_IDS.users.fairwayRevoked,
    clerkUserId: 'clerk_syn_emp_fairway_revoked',
    email: 'former@fairwaypines.example',
    displayName: 'Former Staff (Revoked)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
    locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
    role: 'merchant_employee' as const,
    isActive: false,
  },
  {
    actorKey: 'mgr_fairway',
    userId: LOCAL_SYNTHETIC_IDS.users.fairwayManager,
    clerkUserId: 'clerk_syn_mgr_fairway',
    email: 'manager@fairwaypines.example',
    displayName: 'Jordan Ellis (Fairway Pines Manager)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.fairwayPines,
    locationId: LOCAL_SYNTHETIC_IDS.locations.fairwayEast,
    role: 'merchant_manager' as const,
    isActive: true,
  },
  {
    actorKey: 'owner_lantern',
    userId: LOCAL_SYNTHETIC_IDS.users.lanternOwner,
    clerkUserId: 'clerk_syn_owner_lantern',
    email: 'owner@lanternlane.example',
    displayName: 'Elena Vance (Lantern Lane Owner)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.lanternLane,
    locationId: null as string | null,
    role: 'merchant_owner' as const,
    isActive: true,
  },
  {
    actorKey: 'owner_riverbend',
    userId: LOCAL_SYNTHETIC_IDS.users.riverbendOwner,
    clerkUserId: 'clerk_syn_owner_riverbend',
    email: 'owner@riverbendgoods.example',
    displayName: 'Samira Patel (Riverbend Goods Owner)',
    isBaratrustAdmin: false,
    merchantId: LOCAL_SYNTHETIC_IDS.merchants.riverbendGoods,
    locationId: null as string | null,
    role: 'merchant_owner' as const,
    isActive: true,
  },
  {
    actorKey: 'admin_baratrust',
    userId: LOCAL_SYNTHETIC_IDS.users.baratrustAdmin,
    clerkUserId: 'clerk_syn_admin_baratrust',
    email: 'admin@baratrust.example',
    displayName: 'BaraTrust Local Admin',
    isBaratrustAdmin: true,
    merchantId: null as string | null,
    locationId: null as string | null,
    role: null,
    isActive: true,
  },
] as const;

function resolveMerchantUuid(slug: string): string {
  if (slug === 'lantern-lane') return LOCAL_SYNTHETIC_IDS.merchants.lanternLane;
  if (slug === 'fairway-pines-golf') return LOCAL_SYNTHETIC_IDS.merchants.fairwayPines;
  return LOCAL_SYNTHETIC_IDS.merchants.riverbendGoods;
}

function resolveLocationUuid(slug: string): string {
  if (slug === 'lantern-lane') return LOCAL_SYNTHETIC_IDS.locations.lanternMain;
  if (slug === 'fairway-pines-golf') return LOCAL_SYNTHETIC_IDS.locations.fairwayEast;
  return LOCAL_SYNTHETIC_IDS.locations.riverbendDowntown;
}

function resolveCampaignUuid(slug: string): string {
  if (slug === 'wednesday-mystery') return LOCAL_SYNTHETIC_IDS.campaigns.lanternWednesday;
  if (slug === 'unpublished-spring-draft') return LOCAL_SYNTHETIC_IDS.campaigns.lanternDraft;
  if (slug === 'tuesday-bay-pass') return LOCAL_SYNTHETIC_IDS.campaigns.fairwayTuesday;
  return LOCAL_SYNTHETIC_IDS.campaigns.riverbendMidweek;
}

/**
 * Idempotently seeds disposable local PostgreSQL with the three synthetic fictional merchants,
 * locations, campaigns, reward definitions, and synthetic staff accounts for Phase 3C local QA.
 */
export async function seedLocalSyntheticBridgeData(
  adapter: BridgeTransactionAdapter
): Promise<{ merchantsSeeded: number; campaignsSeeded: number; staffSeeded: number }> {
  return withBridgeTransaction(adapter, async (tx) => {
    const seenMerchants = new Set<string>();
    const seenLocations = new Set<string>();
    let campaignsSeeded = 0;

    for (const cfg of SYNTHETIC_MERCHANT_CAMPAIGNS) {
      const merchantId = resolveMerchantUuid(cfg.merchant.slug);
      const locationId = resolveLocationUuid(cfg.merchant.slug);
      const campaignId = resolveCampaignUuid(cfg.campaign.slug);

      if (!seenMerchants.has(merchantId)) {
        seenMerchants.add(merchantId);
        await tx.query(
          `INSERT INTO bridge_merchants (
             id, slug, business_name, tagline, logo_url, primary_color, accent_color, surface_color, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')
           ON CONFLICT (slug) DO UPDATE SET
             business_name = EXCLUDED.business_name,
             tagline = EXCLUDED.tagline,
             primary_color = EXCLUDED.primary_color,
             accent_color = EXCLUDED.accent_color,
             surface_color = EXCLUDED.surface_color,
             status = 'active',
             updated_at = NOW()`,
          [
            merchantId,
            cfg.merchant.slug,
            cfg.merchant.businessName,
            cfg.merchant.tagline,
            cfg.merchant.logoUrl ?? null,
            cfg.merchant.colors.primary,
            cfg.merchant.colors.accent,
            cfg.merchant.colors.surface,
          ]
        );
      }

      if (!seenLocations.has(locationId)) {
        seenLocations.add(locationId);
        const [city, state] = cfg.location.cityState.split(',').map((s) => s.trim());
        await tx.query(
          `INSERT INTO bridge_locations (
             id, merchant_id, name, city, state, business_timezone, is_active
           )
           VALUES ($1, $2, $3, $4, $5, $6, true)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             business_timezone = EXCLUDED.business_timezone,
             is_active = true,
             updated_at = NOW()`,
          [
            locationId,
            merchantId,
            cfg.location.name,
            city ?? '',
            state ?? '',
            cfg.location.businessTimezone,
          ]
        );
      }

      await tx.query(
        `INSERT INTO bridge_campaigns (
           id, merchant_id, location_id, slug, name, experience_template, status,
           is_primary_for_merchant, allow_randomized_live, business_timezone,
           starts_at, ends_at, max_promotional_exposure_cents
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13)
         ON CONFLICT (merchant_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           status = EXCLUDED.status,
           starts_at = EXCLUDED.starts_at,
           ends_at = EXCLUDED.ends_at,
           max_promotional_exposure_cents = EXCLUDED.max_promotional_exposure_cents,
           updated_at = NOW()`,
        [
          campaignId,
          merchantId,
          locationId,
          cfg.campaign.slug,
          cfg.campaign.name,
          cfg.campaign.experienceTemplate,
          cfg.campaign.status,
          cfg.campaign.isPrimaryForMerchant,
          cfg.campaign.allowRandomizedLive,
          cfg.location.businessTimezone,
          cfg.campaign.startsAtIso,
          cfg.campaign.endsAtIso,
          cfg.campaign.maxPromotionalExposureCents,
        ]
      );

      await tx.query(
        `INSERT INTO bridge_campaign_configs (
           campaign_id, merchant_id, eligible_weekdays, window_start_minute, window_end_minute,
           headline, subheadline, cta_label, service_fee_cents,
           participation_policy, cooldown_seconds, allow_multiple_outstanding
         )
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, 'rolling_24h', 86400, false)
         ON CONFLICT (campaign_id) DO UPDATE SET
           eligible_weekdays = EXCLUDED.eligible_weekdays,
           window_start_minute = EXCLUDED.window_start_minute,
           window_end_minute = EXCLUDED.window_end_minute,
           headline = EXCLUDED.headline,
           subheadline = EXCLUDED.subheadline,
           cta_label = EXCLUDED.cta_label,
           updated_at = NOW()`,
        [
          campaignId,
          merchantId,
          JSON.stringify(cfg.campaign.eligibleWeekdays),
          cfg.campaign.windowStartMinute,
          cfg.campaign.windowEndMinute,
          cfg.campaign.headline,
          cfg.campaign.subheadline,
          cfg.campaign.ctaLabel,
          cfg.campaign.serviceFeeCents,
        ]
      );

      // Seed reward definitions only if campaign doesn't already have definitions
      const existingDefs = await tx.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM bridge_reward_definitions WHERE campaign_id = $1`,
        [campaignId]
      );
      if (Number(existingDefs.rows[0]?.cnt ?? 0) === 0) {
        for (const r of cfg.campaign.rewards) {
          await tx.query(
            `INSERT INTO bridge_reward_definitions (
               campaign_id, merchant_id, code_prefix, title, subtitle, badge_label,
               is_price_discount, retail_value_cents, discount_cents, physical_cogs_cents,
               min_spend_cents, distribution_weight, max_inventory, terms_json, is_active
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, true)`,
            [
              campaignId,
              merchantId,
              r.codePrefix,
              r.title,
              r.subtitle,
              r.badgeLabel,
              r.isPriceDiscount,
              r.retailValueCents,
              r.discountCents,
              r.physicalCogsCents,
              r.minSpendCents,
              r.distributionWeight,
              r.maxInventory,
              JSON.stringify(r.terms),
            ]
          );
        }
      }

      campaignsSeeded += 1;
    }

    // Seed synthetic staff users + memberships
    for (const actor of LOCAL_TEST_STAFF_ACTORS) {
      await tx.query(
        `INSERT INTO bridge_users (id, clerk_user_id, email, display_name, is_baratrust_admin)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (clerk_user_id) DO UPDATE SET
           email = EXCLUDED.email,
           display_name = EXCLUDED.display_name,
           is_baratrust_admin = EXCLUDED.is_baratrust_admin,
           updated_at = NOW()`,
        [
          actor.userId,
          actor.clerkUserId,
          actor.email,
          actor.displayName,
          actor.isBaratrustAdmin,
        ]
      );

      if (actor.merchantId && actor.role) {
        await tx.query(
          `INSERT INTO bridge_staff_memberships (
             merchant_id, location_id, user_id, role, is_active, revoked_at
           )
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (merchant_id, user_id) DO UPDATE SET
             location_id = EXCLUDED.location_id,
             role = EXCLUDED.role,
             is_active = EXCLUDED.is_active,
             revoked_at = EXCLUDED.revoked_at,
             updated_at = NOW()`,
          [
            actor.merchantId,
            actor.locationId,
            actor.userId,
            actor.role,
            actor.isActive,
            actor.isActive ? null : new Date().toISOString(),
          ]
        );
      }
    }

    return {
      merchantsSeeded: seenMerchants.size,
      campaignsSeeded,
      staffSeeded: LOCAL_TEST_STAFF_ACTORS.length,
    };
  });
}
