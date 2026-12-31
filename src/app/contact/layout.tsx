import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Contact Todd & Noelah — Direct Inquiry | BaraTrust',
  description:
    'Reach Todd & Noelah at BaraTrust for Business Pulse ($99/month), custom business research, website or automation implementation, BaraTrust Bridge early merchant interest, or personal research questions.',
  alternates: {
    canonical: 'https://www.baratrust.com/contact',
  },
  openGraph: {
    type: 'website',
    title: 'Contact Todd & Noelah — Direct Inquiry | BaraTrust',
    description:
      'Send a direct business or research inquiry to Todd & Noelah at BaraTrust — reviewed personally by a real person.',
    url: 'https://www.baratrust.com/contact',
    siteName: 'BaraTrust',
  },
};

export default function ContactLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
