import type { Metadata } from 'next';
import BridgeLandingClient from '@/components/bridge/BridgeLandingClient';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Turn Online Attention Into Real-World Customers',
  description:
    'BaraTrust Bridge builds branded interactive promotions that connect online engagement with in-store visits, purchases, and repeat business. Campaigns starting at $499. No Business Pulse subscription required.',
  alternates: {
    canonical: 'https://www.baratrust.com/bridge',
  },
  openGraph: {
    type: 'website',
    title: 'BaraTrust Bridge — Give Customers a Reason to Walk Through Your Door',
    description:
      'Find the opportunity. Build the bridge. Measure the results. Campaigns starting at $499, with no Business Pulse subscription required.',
    url: 'https://www.baratrust.com/bridge',
    siteName: 'BaraTrust',
    images: [
      {
        url: '/og-image.png',
        width: 1200,
        height: 630,
        alt: 'BaraTrust Bridge — Interactive customer engagement and measurable promotions',
      },
    ],
  },
};

export default function BridgeLandingPage() {
  return <BridgeLandingClient />;
}
