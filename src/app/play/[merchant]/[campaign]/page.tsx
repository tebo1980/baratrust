import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import {
  findSyntheticCampaignBySlugs,
  listSyntheticPublicMerchants,
} from '@/lib/bridge/synthetic-merchants';
import MerchantCampaignPreviewClient from '@/components/bridge/MerchantCampaignPreviewClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Local Campaign Preview',
  robots: 'noindex, nofollow',
};

export default function PlayMerchantCampaignPage({
  params,
}: {
  params: { merchant: string; campaign: string };
}) {
  // Strictly fail-closed unless explicitly enabled in local non-production environments
  if (!isBridgeSyntheticPreviewsEnabled()) {
    notFound();
  }

  const config = findSyntheticCampaignBySlugs(params.merchant, params.campaign);
  if (!config) {
    notFound();
  }

  const availableSyntheticMerchants = listSyntheticPublicMerchants().map((m) => ({
    merchantSlug: m.merchant.slug,
    campaignSlug: m.campaign.slug,
    businessName: m.merchant.businessName,
    template: m.campaign.experienceTemplate,
  }));

  return (
    <MerchantCampaignPreviewClient
      config={config}
      availableSyntheticMerchants={availableSyntheticMerchants}
    />
  );
}
