import type { Metadata } from 'next'
import Script from 'next/script'
import { Fraunces, DM_Sans } from 'next/font/google'
import { ClerkProvider } from '@clerk/nextjs'
import { dark } from '@clerk/themes' // Import the dark theme
import { BARATRUST_STRUCTURED_DATA, serializeJsonLd } from '@/lib/seo/structured-data'
import './globals.css'

const GA_ID = 'G-YWB4NTYLR8'

const fraunces = Fraunces({
  subsets: ['latin'],
  weight: ['400', '600', '700', '900'],
  style: ['normal', 'italic'],
  variable: '--font-fraunces',
})

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['300', '400', '500', '600'],
  variable: '--font-dm-sans',
})

export const metadata: Metadata = {
  metadataBase: new URL('https://www.baratrust.com'),
  title: 'BaraTrust — Watches Your Business So You Don’t Have To',
  description: 'BaraTrust watches your business so you don’t have to — helping businesses uncover opportunities, solve everyday problems, and implement practical solutions. Business Pulse ($99/month), BaraTrust Bridge interactive demo available (planned campaign pricing starting at $499; merchant campaigns coming soon), custom research, websites, automation, and a free automated Website Check.',
  keywords: 'small business intelligence, Business Pulse, local business growth opportunities, vendor and supplier comparison, customer experience, business reality check, Southern Indiana, New Albany Indiana, Jeffersonville Indiana, Clarksville Indiana, Louisville Kentucky',
  alternates: {
    canonical: 'https://www.baratrust.com',
  },
  openGraph: {
    type: 'website',
    title: 'BaraTrust — Watches Your Business So You Don’t Have To',
    description: 'Real people. Real research. Practical solutions. Business Pulse ($99/month), BaraTrust Bridge interactive demo available (merchant campaigns coming soon, planned starting at $499), custom research, websites, CRM/automation, and a free automated Website Check.',
    url: 'https://www.baratrust.com',
    siteName: 'BaraTrust',
    images: [
      {
        url: '/og-image.png',
        width: 1200,
        height: 630,
        alt: 'BaraTrust — Watches your business so you don’t have to.',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'BaraTrust — Watches Your Business So You Don’t Have To',
    description: 'BaraTrust watches your business so you don’t have to — from research and recommendations to practical implementation.',
    images: ['/og-image.png'],
  },
  robots: {
    index: true,
    follow: true,
  },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <ClerkProvider
      signInUrl="/sign-in"
      signUpUrl="/sign-up"
      appearance={{
        baseTheme: dark,
        variables: { 
          colorPrimary: '#ffffff',
          colorTextOnPrimaryBackground: '#000000',
          // --- ADD THESE TWO LINES ---
          fontFamily: 'var(--font-dm-sans)',
          fontFamilyButtons: 'var(--font-dm-sans)',
        },
        // --- ADD THIS BLOCK ---
        elements: {
          headerTitle: 'font-fraunces',
        }
      }}
    >
      <html lang="en">
        <head>
          <script
            id="baratrust-structured-data"
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: serializeJsonLd(BARATRUST_STRUCTURED_DATA),
            }}
          />
          <script
            id="clerk-js-retry-guard"
            dangerouslySetInnerHTML={{
              __html: `(function(){function attach(s){if(!s||s.__clerkRetryAttached)return;s.__clerkRetryAttached=true;var settled=null,loads=[],errors=[],origAdd=s.addEventListener.bind(s);s.addEventListener=function(t,fn,o){if(t==='load'){if(settled==='loaded'){setTimeout(fn,0);}else{loads.push(fn);}return;}if(t==='error'){if(settled==='failed'){setTimeout(fn,0);}else{errors.push(fn);}return;}return origAdd(t,fn,o);};origAdd('load',function(ev){settled='loaded';for(var i=0;i<loads.length;i++)loads[i](ev);});origAdd('error',function(){var src=s.getAttribute('src'),key=s.getAttribute('data-clerk-publishable-key'),attempt=0;function retry(){attempt++;var r=document.createElement('script');r.async=true;r.crossOrigin='anonymous';if(key)r.setAttribute('data-clerk-publishable-key',key);r.src=src;r.onload=function(ev){settled='loaded';for(var i=0;i<loads.length;i++)loads[i](ev);};r.onerror=function(ev){if(r.parentNode)r.parentNode.removeChild(r);if(attempt<5){setTimeout(retry,125*Math.pow(2,attempt-1));}else{settled='failed';for(var i=0;i<errors.length;i++)errors[i](ev);}};document.head.appendChild(r);}setTimeout(retry,125);});}var existing=document.querySelector('script[data-clerk-js-script]');if(existing){attach(existing);}else{new MutationObserver(function(m,obs){var el=document.querySelector('script[data-clerk-js-script]');if(el){attach(el);obs.disconnect();}}).observe(document.documentElement,{childList:true,subtree:true});}})();`,
            }}
          />
          <Script
            src={`https://www.googletagmanager.com/gtag/js?id=${GA_ID}`}
            strategy="afterInteractive"
          />
          <Script id="ga-init" strategy="afterInteractive">
            {`
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', '${GA_ID}');
            `}
          </Script>
        </head>
        <body className={`${fraunces.variable} ${dmSans.variable} bg-[#050810] text-slate-200 antialiased`}>
          {children}
        </body>
      </html>
    </ClerkProvider>
  )
}
