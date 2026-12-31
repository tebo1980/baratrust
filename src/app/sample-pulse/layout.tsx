import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Sample Business Pulse Report ($99/month) | BaraTrust',
  description:
    'Preview an illustrative fictional Business Pulse report across Protect, Improve, Grow, and Save — showing how Todd & Noelah deliver human-reviewed business intelligence with clickable sources.',
  alternates: {
    canonical: 'https://www.baratrust.com/sample-pulse',
  },
  openGraph: {
    type: 'website',
    title: 'Sample Business Pulse Report ($99/month) | BaraTrust',
    description:
      'See how BaraTrust organizes Protect, Improve, Grow, and Save findings in a written monthly Business Pulse report.',
    url: 'https://www.baratrust.com/sample-pulse',
    siteName: 'BaraTrust',
  },
};

export default function SamplePulseLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
