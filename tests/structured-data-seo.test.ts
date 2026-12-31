import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BARATRUST_CANONICAL_URL,
  BARATRUST_STRUCTURED_DATA,
  serializeJsonLd,
} from '../src/lib/seo/structured-data';
import { parseHtmlForBusinessSignals } from '../src/lib/scanner/parser';
import sitemap from '../src/app/sitemap';

const ROOT = path.resolve(__dirname, '..');

test('Structured Data — Valid Organization, LocalBusiness, and WebSite JSON-LD with XSS-Safe Serialization', () => {
  // 1. Safe serialization escapes script breakout characters
  const dangerous = serializeJsonLd({ note: '</script><script>alert(1)&</script>' });
  assert.equal(dangerous.includes('</script>'), false);
  assert.equal(dangerous.includes('<'), false);
  assert.equal(dangerous.includes('>'), false);
  assert.equal(dangerous.includes('&'), false);
  assert.deepEqual(JSON.parse(dangerous), { note: '</script><script>alert(1)&</script>' });

  // 2. BARATRUST_STRUCTURED_DATA parses cleanly and contains required Schema.org nodes
  const serialized = serializeJsonLd(BARATRUST_STRUCTURED_DATA);
  const parsed = JSON.parse(serialized) as {
    '@context': string;
    '@graph': Array<Record<string, any>>;
  };

  assert.equal(parsed['@context'], 'https://schema.org');
  assert.ok(Array.isArray(parsed['@graph']) && parsed['@graph'].length === 3);

  const org = parsed['@graph'].find((n) => n['@type'] === 'Organization');
  assert.ok(org, 'Must include Organization node');
  assert.equal(org.name, 'BaraTrust');
  assert.equal(org.url, BARATRUST_CANONICAL_URL);
  assert.equal(org.email, 'mailto:todd@baratrust.com');
  assert.equal(org.telephone, '+1-502-418-2431');
  assert.equal(org.logo?.url, `${BARATRUST_CANONICAL_URL}/og-image.png`);
  assert.equal(org.contactPoint?.url, `${BARATRUST_CANONICAL_URL}/contact`);

  const localBiz = parsed['@graph'].find(
    (n) => Array.isArray(n['@type']) && n['@type'].includes('LocalBusiness')
  );
  assert.ok(localBiz, 'Must include LocalBusiness node');
  assert.ok(localBiz['@type'].includes('ProfessionalService'));
  assert.equal(localBiz.name, 'BaraTrust');
  assert.equal(localBiz.url, BARATRUST_CANONICAL_URL);
  assert.equal(localBiz.address?.addressLocality, 'New Albany');
  assert.equal(localBiz.address?.addressRegion, 'IN');
  assert.equal(localBiz.address?.addressCountry, 'US');
  assert.equal(localBiz.address?.streetAddress, undefined, 'Must not fabricate unpublished streetAddress');
  assert.equal(localBiz.aggregateRating, undefined, 'Must not fabricate aggregateRating');
  assert.ok(Array.isArray(localBiz.areaServed) && localBiz.areaServed.length >= 4);

  const website = parsed['@graph'].find((n) => n['@type'] === 'WebSite');
  assert.ok(website, 'Must include WebSite node');
  assert.equal(website.url, BARATRUST_CANONICAL_URL);

  // 3. BaraTrust's own scanner parser recognizes Organization + LocalBusiness + New Albany, IN
  const sampleHtml = `<!DOCTYPE html>
    <html lang="en">
      <head>
        <title>BaraTrust</title>
        <script id="baratrust-structured-data" type="application/ld+json">${serialized}</script>
      </head>
      <body><h1>BaraTrust</h1></body>
    </html>`;
  const scanned = parseHtmlForBusinessSignals(sampleHtml, 'New Albany, IN');
  assert.equal(scanned.hasOrganizationSchema, true);
  assert.equal(scanned.hasLocalBusinessSchema, true);
  assert.equal(scanned.derivedBusinessName, 'BaraTrust');
  assert.equal(scanned.derivedCityState, 'New Albany, IN');
});

test('SEO & Error Scan Regressions — Root JSON-LD Injection, Icon, Canonical Route Layouts, and Sitemap Hygiene', () => {
  // 1. Root layout emits the structured data script tag
  const layoutSrc = fs.readFileSync(path.join(ROOT, 'src/app/layout.tsx'), 'utf8');
  assert.match(layoutSrc, /id="baratrust-structured-data"/);
  assert.match(layoutSrc, /type="application\/ld\+json"/);
  assert.match(layoutSrc, /serializeJsonLd\(BARATRUST_STRUCTURED_DATA\)/);

  // 2. Site icon exists (prevents /favicon.ico 404)
  const iconPath = path.join(ROOT, 'src/app/icon.svg');
  assert.ok(fs.existsSync(iconPath), 'src/app/icon.svg must exist');
  assert.match(fs.readFileSync(iconPath, 'utf8'), /<svg\b/);

  // 3. Sitemap excludes noindex /terms, includes /contact, and uses canonical www host everywhere
  const smUrls = sitemap().map((e) => e.url);
  assert.ok(smUrls.every((u) => u.startsWith('https://www.baratrust.com/')));
  assert.equal(smUrls.includes('https://www.baratrust.com/terms'), false, 'noindex /terms must not be submitted in sitemap.xml');
  assert.ok(smUrls.includes('https://www.baratrust.com/contact'), '/contact must be in sitemap.xml');

  // 4. Child public route layouts declare canonical https://www.baratrust.com URLs
  const routeLayouts = [
    ['src/app/pricing/layout.tsx', 'https://www.baratrust.com/pricing'],
    ['src/app/contact/layout.tsx', 'https://www.baratrust.com/contact'],
    ['src/app/sample-pulse/layout.tsx', 'https://www.baratrust.com/sample-pulse'],
    ['src/app/reality-check/layout.tsx', 'https://www.baratrust.com/reality-check'],
    ['src/app/terms/page.tsx', 'https://www.baratrust.com/terms'],
    ['src/app/electrician-marketing-new-albany/layout.tsx', 'https://www.baratrust.com/electrician-marketing-new-albany'],
    ['src/app/hvac-marketing-louisville/layout.tsx', 'https://www.baratrust.com/hvac-marketing-louisville'],
    ['src/app/roofing-contractor-marketing-louisville/layout.tsx', 'https://www.baratrust.com/roofing-contractor-marketing-louisville'],
  ] as const;

  for (const [rel, expectedCanonical] of routeLayouts) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(
      src.includes(`canonical: '${expectedCanonical}'`),
      `${rel} must declare canonical '${expectedCanonical}'`
    );
    assert.equal(
      src.includes('https://baratrust.com/'),
      false,
      `${rel} must not use non-canonical apex https://baratrust.com/ URL`
    );
  }
});
