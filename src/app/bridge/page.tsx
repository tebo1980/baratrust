import type { Metadata } from 'next';
import BridgeLandingClient from '@/components/bridge/BridgeLandingClient';

export const metadata: Metadata = {
  title: 'BaraTrust Bridge — Turn Online Engagement Into Measurable In-Store Visits',
  description:
    'Interactive demo available today; merchant campaigns coming soon. BaraTrust Bridge connects online engagement with measurable in-store visits, rewards, and repeat business. Planned campaign pricing starting at $499.',
  alternates: {
    canonical: 'https://www.baratrust.com/bridge',
  },
  openGraph: {
    type: 'website',
    title: 'BaraTrust Bridge — Interactive Demo Available · Merchant Campaigns Coming Soon',
    description:
      'Turn online engagement into measurable in-store visits. Try the interactive demo today. Planned campaign pricing starting at $499; merchant campaigns coming soon.',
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
