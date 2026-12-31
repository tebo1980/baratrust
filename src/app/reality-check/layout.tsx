import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Free Automated Website & Reality Check ($0) | BaraTrust',
  description:
    'Run an instant, email-free automated scan on your website, Google Business profile, or Facebook page to review HTTPS, mobile readiness, contact paths, local discovery, and structured business schema.',
  alternates: {
    canonical: 'https://www.baratrust.com/reality-check',
  },
  openGraph: {
    type: 'website',
    title: 'Free Automated Website & Reality Check ($0) | BaraTrust',
    description:
      'Paste your business link for an instant automated check — 100% free with no email required.',
    url: 'https://www.baratrust.com/reality-check',
    siteName: 'BaraTrust',
  },
};

export default function RealityCheckLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
