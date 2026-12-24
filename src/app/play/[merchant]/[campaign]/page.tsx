import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isBridgeSyntheticPreviewsEnabled } from '@/lib/bridge/campaign-config';
import { findSyntheticCampaignBySlugs } from '@/lib/bridge/synthetic-merchants';
import { isBridgeLocalDbConfigured } from '@/lib/bridge/server-auth';
import MerchantCampaignPreviewClient from '@/components/bridge/MerchantCampaignPreviewClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Merchant Campaign',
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

  return (
    <MerchantCampaignPreviewClient
      config={config}
      serverBacked={isBridgeLocalDbConfigured()}
    />
  );
}
