import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import {
  BRIDGE_PRIVATE_ACCESS_COOKIE,
  evaluateProductionCustomerCampaignAccess,
} from '@/lib/bridge/production-access';
import {
  isBridgeSyntheticPreviewsEnabled,
  type BridgeMerchantCampaignConfig,
} from '@/lib/bridge/campaign-config';
import { findSyntheticCampaignBySlugs } from '@/lib/bridge/synthetic-merchants';
import {
  getBridgeActiveDbAdapter,
  isBridgeCustomerCampaignAccessEnabled,
  isBridgeLocalTestAuthEnabled,
  isBridgeServerBackedDbAvailable,
} from '@/lib/bridge/server-auth';
import { isBridgeStagingOrPreviewDeployment } from '@/lib/bridge/staging-guard';
import { resolveCampaignPreviewContext } from '@/lib/bridge/client-safety';
import { withBridgeTransaction } from '@/db/bridge-pool';
import MerchantCampaignPreviewClient from '@/components/bridge/MerchantCampaignPreviewClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Merchant Campaign',
  robots: 'noindex, nofollow',
};

function formatMinute(m: number): string {
  const h = Math.floor(m / 60) % 24;
  const min = m % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(min).padStart(2, '0')} ${ampm}`;
}

async function loadCampaignConfigFromLocalDb(
  merchantSlug: string,
  campaignSlug: string
): Promise<BridgeMerchantCampaignConfig | null> {
  const adapter = getBridgeActiveDbAdapter();
  if (!adapter) return null;

  return withBridgeTransaction(adapter, async (tx) => {
    const campRes = await tx.query<{
      merchant_id: string;
      merchant_slug: string;
      business_name: string;
      tagline: string;
      industry_label: string;
      logo_url: string | null;
      primary_color: string;
      accent_color: string;
      surface_color: string;
      location_id: string;
      location_name: string;
      city: string;
      state: string;
      business_timezone: string;
      campaign_id: string;
      campaign_slug: string;
      campaign_name: string;
      experience_template: 'guaranteed-offer' | 'mystery-lantern';
      status: 'draft' | 'scheduled' | 'active' | 'paused' | 'ended' | 'archived';
      is_primary_for_merchant: boolean;
      allow_randomized_live: boolean;
      starts_at: Date | string;
      ends_at: Date | string;
      max_promotional_exposure_cents: number;
      eligible_weekdays: number[];
      window_start_minute: number;
      window_end_minute: number;
      headline: string;
      subheadline: string;
      cta_label: string;
      service_fee_cents: number;
    }>(
      `SELECT m.id AS merchant_id, m.slug AS merchant_slug, m.business_name, m.tagline,
              m.industry_label, m.logo_url, m.primary_color, m.accent_color, m.surface_color,
              l.id AS location_id, l.name AS location_name, l.city, l.state, l.business_timezone,
              c.id AS campaign_id, c.slug AS campaign_slug, c.name AS campaign_name,
              c.experience_template, c.status, c.is_primary_for_merchant, c.allow_randomized_live,
              c.starts_at, c.ends_at, c.max_promotional_exposure_cents,
              cfg.eligible_weekdays, cfg.window_start_minute, cfg.window_end_minute,
              cfg.headline, cfg.subheadline, cfg.cta_label, cfg.service_fee_cents
         FROM bridge_campaigns c
         JOIN bridge_merchants m ON m.id = c.merchant_id
         JOIN bridge_locations l ON l.id = c.location_id AND l.merchant_id = c.merchant_id
         JOIN bridge_campaign_configs cfg ON cfg.campaign_id = c.id AND cfg.merchant_id = c.merchant_id
        WHERE m.slug = $1
          AND c.slug = $2
          AND c.status IN ('active', 'paused', 'ended')
          AND m.status = 'active'
          AND l.is_active = true
        LIMIT 1`,
      [merchantSlug, campaignSlug]
    );
    const row = campRes.rows[0];
    if (!row) return null;

    const rewardsRes = await tx.query<{
      id: string;
      code_prefix: string;
      title: string;
      subtitle: string;
      badge_label: string;
      is_price_discount: boolean;
      retail_value_cents: number;
      discount_cents: number;
      physical_cogs_cents: number;
      min_spend_cents: number;
      distribution_weight: number;
      max_inventory: number;
      terms_json: string[];
    }>(
      `SELECT id, code_prefix, title, subtitle, badge_label, is_price_discount,
              retail_value_cents, discount_cents, physical_cogs_cents, min_spend_cents,
              distribution_weight, max_inventory, terms_json
         FROM bridge_reward_definitions
        WHERE campaign_id = $1 AND merchant_id = $2 AND is_active = true
        ORDER BY created_at ASC`,
      [row.campaign_id, row.merchant_id]
    );
    if (rewardsRes.rows.length === 0) return null;

    const initials = row.business_name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() || '')
      .join('') || 'BT';

    const weekdays = Array.isArray(row.eligible_weekdays) ? row.eligible_weekdays : [2, 3, 4];
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const daySummary = weekdays.map((d) => dayNames[d] || 'Day').join(', ');

    const { isSyntheticPreview } = resolveCampaignPreviewContext({
      isStagingOrPreview: isBridgeStagingOrPreviewDeployment(process.env),
      isLocalSandbox: isBridgeLocalTestAuthEnabled(process.env),
    });

    return {
      merchant: {
        id: row.merchant_id,
        slug: row.merchant_slug,
        businessName: row.business_name,
        tagline: row.tagline || row.industry_label || 'Local Merchant',
        industryLabel: row.industry_label || 'Local Business',
        logoText: initials,
        ...(row.logo_url ? { logoUrl: row.logo_url } : {}),
        colors: {
          primary: row.primary_color || '#143B2E',
          accent: row.accent_color || '#D97706',
          surface: row.surface_color || '#FAF7F0',
          ink: '#10241D',
        },
      },
      location: {
        id: row.location_id,
        name: row.location_name,
        cityState: [row.city, row.state].filter(Boolean).join(', ') || 'Local Area',
        businessTimezone: row.business_timezone || 'America/Kentucky/Louisville',
      },
      campaign: {
        id: row.campaign_id,
        slug: row.campaign_slug,
        name: row.campaign_name,
        experienceTemplate: row.experience_template,
        status: row.status,
        isPrimaryForMerchant: Boolean(row.is_primary_for_merchant),
        allowRandomizedLive: Boolean(row.allow_randomized_live),
        isSyntheticPreview,
        startsAtIso: new Date(row.starts_at).toISOString(),
        endsAtIso: new Date(row.ends_at).toISOString(),
        eligibleWeekdays: weekdays,
        windowStartMinute: Number(row.window_start_minute),
        windowEndMinute: Number(row.window_end_minute),
        windowSummaryLabel: `${daySummary}, ${formatMinute(Number(row.window_start_minute))} – ${formatMinute(Number(row.window_end_minute))}`,
        headline: row.headline,
        subheadline: row.subheadline || '',
        ctaLabel: row.cta_label || 'Claim Offer',
        maxPromotionalExposureCents: Number(row.max_promotional_exposure_cents),
        serviceFeeCents: Number(row.service_fee_cents ?? 49900),
        rewards: rewardsRes.rows.map((r) => ({
          id: r.id,
          codePrefix: r.code_prefix,
          title: r.title,
          subtitle: r.subtitle || '',
          badgeLabel: r.badge_label || 'Featured Offer',
          isPriceDiscount: Boolean(r.is_price_discount),
          retailValueCents: Number(r.retail_value_cents),
          discountCents: Number(r.discount_cents),
          physicalCogsCents: Number(r.physical_cogs_cents),
          minSpendCents: Number(r.min_spend_cents),
          distributionWeight: Number(r.distribution_weight),
          maxInventory: Number(r.max_inventory),
          terms: Array.isArray(r.terms_json) && r.terms_json.length > 0 ? r.terms_json : ['Single-use verified reward.'],
        })),
      },
    };
  });
}

export default async function PlayMerchantCampaignPage({
  params,
}: {
  params: { merchant: string; campaign: string };
}) {
  // Strictly fail-closed on production and on any misconfigured staging deployment
  if (!isBridgeCustomerCampaignAccessEnabled()) {
    notFound();
  }

  const privateAccessCookie = cookies().get(BRIDGE_PRIVATE_ACCESS_COOKIE)?.value;
  const prodAccess = evaluateProductionCustomerCampaignAccess({
    merchantSlug: params.merchant,
    campaignSlug: params.campaign,
    privateInviteToken: privateAccessCookie,
  });
  if (!prodAccess.allowed) {
    notFound();
  }

  const serverBacked = isBridgeServerBackedDbAvailable();
  const dbConfig = serverBacked
    ? await loadCampaignConfigFromLocalDb(params.merchant, params.campaign)
    : null;
  const config =
    dbConfig ??
    (isBridgeSyntheticPreviewsEnabled()
      ? findSyntheticCampaignBySlugs(params.merchant, params.campaign)
      : null);
  if (!config) {
    notFound();
  }

  const { previewEnvironment } = resolveCampaignPreviewContext({
    isStagingOrPreview: isBridgeStagingOrPreviewDeployment(process.env),
    isLocalSandbox: isBridgeLocalTestAuthEnabled(process.env),
  });

  return (
    <MerchantCampaignPreviewClient
      config={config}
      serverBacked={serverBacked}
      previewEnvironment={previewEnvironment}
    />
  );
}
