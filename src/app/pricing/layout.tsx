import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Pricing & Services — Business Pulse ($99/month) | BaraTrust',
  description:
    'Transparent BaraTrust pricing: Free Automated Reality Check ($0), human-researched Business Pulse ($99/month, cancel anytime), and BaraTrust Bridge (interactive demo available today; planned campaign pricing starting at $499, merchant campaigns coming soon).',
  alternates: {
    canonical: 'https://www.baratrust.com/pricing',
  },
  openGraph: {
    type: 'website',
    title: 'Pricing & Services — Business Pulse ($99/month) | BaraTrust',
    description:
      'Automated scan for free ($0), human-researched Business Pulse for $99/month, and standalone research or implementation projects with no subscription required.',
    url: 'https://www.baratrust.com/pricing',
    siteName: 'BaraTrust',
  },
};

export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
