import type { Metadata } from 'next';
import PublicDemoVerifyClient from '@/components/bridge/PublicDemoVerifyClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Simulated Merchant Verification (Demo Only)',
  alternates: {
    canonical: 'https://www.baratrust.com/bridge/demo',
  },
  robots: 'noindex, nofollow',
};

export default function PublicDemoVerifyPage({
  params,
  searchParams,
}: {
  params: { demoReference: string };
  searchParams?: { r?: string; c?: string };
}) {
  return (
    <PublicDemoVerifyClient
      demoReference={params.demoReference}
      rewardIdHint={searchParams?.r ?? null}
      codeHint={searchParams?.c ?? null}
    />
  );
}
