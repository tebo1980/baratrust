export const BARATRUST_CANONICAL_URL = 'https://www.baratrust.com';

export interface StructuredDataGraph {
  '@context': 'https://schema.org';
  '@graph': ReadonlyArray<Record<string, unknown>>;
}

/**
 * Basic Organization, LocalBusiness (ProfessionalService), and WebSite JSON-LD
 * structured data for BaraTrust. Uses only verified public business details
 * published on baratrust.com (no fabricated street address, hours, or ratings).
 */
export const BARATRUST_STRUCTURED_DATA: StructuredDataGraph = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${BARATRUST_CANONICAL_URL}/#organization`,
      name: 'BaraTrust',
      url: BARATRUST_CANONICAL_URL,
      logo: {
        '@type': 'ImageObject',
        url: `${BARATRUST_CANONICAL_URL}/og-image.png`,
        width: 1200,
        height: 630,
      },
      description:
        "BaraTrust watches your business so you don't have to — helping businesses uncover overlooked opportunities, solve everyday problems, and implement practical solutions.",
      email: 'mailto:todd@baratrust.com',
      telephone: '+1-502-418-2431',
      contactPoint: {
        '@type': 'ContactPoint',
        contactType: 'customer support',
        email: 'todd@baratrust.com',
        telephone: '+1-502-418-2431',
        url: `${BARATRUST_CANONICAL_URL}/contact`,
        areaServed: 'US',
        availableLanguage: ['English'],
      },
    },
    {
      '@type': ['LocalBusiness', 'ProfessionalService'],
      '@id': `${BARATRUST_CANONICAL_URL}/#localbusiness`,
      name: 'BaraTrust',
      url: BARATRUST_CANONICAL_URL,
      image: `${BARATRUST_CANONICAL_URL}/og-image.png`,
      description:
        'Human-led small business intelligence, ongoing Business Pulse monitoring, custom research, and practical technical implementation serving Southern Indiana and Greater Louisville.',
      email: 'mailto:todd@baratrust.com',
      telephone: '+1-502-418-2431',
      priceRange: '$$',
      address: {
        '@type': 'PostalAddress',
        addressLocality: 'New Albany',
        addressRegion: 'IN',
        addressCountry: 'US',
      },
      areaServed: [
        { '@type': 'City', name: 'New Albany, IN' },
        { '@type': 'City', name: 'Jeffersonville, IN' },
        { '@type': 'City', name: 'Clarksville, IN' },
        { '@type': 'City', name: 'Louisville, KY' },
        { '@type': 'AdministrativeArea', name: 'Southern Indiana' },
      ],
      parentOrganization: {
        '@id': `${BARATRUST_CANONICAL_URL}/#organization`,
      },
    },
    {
      '@type': 'WebSite',
      '@id': `${BARATRUST_CANONICAL_URL}/#website`,
      name: 'BaraTrust',
      url: BARATRUST_CANONICAL_URL,
      publisher: {
        '@id': `${BARATRUST_CANONICAL_URL}/#organization`,
      },
    },
  ],
};

/**
 * Safely serializes a JSON-LD object for inline `<script type="application/ld+json">`
 * rendering, escaping `<`, `>`, `&`, and Unicode line separators to prevent script breakout.
 */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
