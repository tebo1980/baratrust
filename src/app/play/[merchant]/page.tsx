import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import {
  findPrimarySyntheticCampaign,
  listSyntheticPublicMerchants,
} from '@/lib/bridge/synthetic-merchants';
import MerchantCampaignPreviewClient from '@/components/bridge/MerchantCampaignPreviewClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Local Campaign Preview',
  robots: 'noindex, nofollow',
};

export default function PlayMerchantPrimaryPage({
  params,
}: {
  params: { merchant: string };
}) {
  // Strictly fail-closed unless explicitly enabled in local non-production environments
  if (!isBridgeSyntheticPreviewsEnabled()) {
    notFound();
  }

  const config = findPrimarySyntheticCampaign(params.merchant);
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
