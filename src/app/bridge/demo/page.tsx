import type { Metadata } from 'next';
import PublicBridgeDemoClient from '@/components/bridge/PublicBridgeDemoClient';

export const metadata: Metadata = {
  title: 'Interactive Demo — Lantern Lane Wednesday Mystery | BaraTrust Bridge',
  description:
    'Experience a fictional BaraTrust Bridge customer promotion firsthand: Lantern Lane Arcade & Kitchen — The Wednesday Mystery. Interactive demonstration with fictional rewards and no cash value.',
  alternates: {
    canonical: 'https://www.baratrust.com/bridge/demo',
  },
  openGraph: {
    type: 'website',
    title: 'Try the BaraTrust Bridge Interactive Demo — The Wednesday Mystery',
    description:
      'Interactive demonstration for fictional business Lantern Lane Arcade & Kitchen. Experience how BaraTrust Bridge turns online attention into in-store visits.',
    url: 'https://www.baratrust.com/bridge/demo',
    siteName: 'BaraTrust',
  },
};

export default function BridgeDemoPage() {
  return <PublicBridgeDemoClient />;
}
