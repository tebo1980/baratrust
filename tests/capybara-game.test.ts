import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import nextConfig from '../next.config.mjs';
import sitemap from '../src/app/sitemap';
import middleware, { config as middlewareConfig, isPublicGameRoute } from '../src/middleware';
import { ALLOWED_PUBLIC_ANALYTICS_EVENTS } from '../src/lib/analytics';
import { loadModule } from './helpers/publication-harness';

const ROOT = path.resolve(__dirname, '..');

test('Capybara Detective Game — Next.js Rewrite, Sitemap, Middleware & Security Headers', async () => {
  // 1. Rewrite maps /game -> /game-assets/index.html
  assert.equal(typeof nextConfig.rewrites, 'function');
  const rewrites = await nextConfig.rewrites!();
  assert.ok(Array.isArray(rewrites));
  assert.ok(
    rewrites.some((r: any) => r.source === '/game' && r.destination === '/game-assets/index.html'),
    'Next.js config must rewrite /game to /game-assets/index.html'
  );

  // 2. Site-wide security headers remain completely intact
  assert.equal(typeof nextConfig.headers, 'function');
  const headerRules = await nextConfig.headers!();
  const rootRule = headerRules.find((r: any) => r.source === '/:path*');
  assert.ok(rootRule, 'Global security header rule must remain intact');
  const headerMap = Object.fromEntries(rootRule.headers.map((h: any) => [h.key, h.value]));
  assert.equal(headerMap['X-Content-Type-Options'], 'nosniff');
  assert.equal(headerMap['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(headerMap['X-Frame-Options'], 'SAMEORIGIN');
  assert.equal(headerMap['Content-Security-Policy'], "frame-ancestors 'self'");

  // 3. Canonical sitemap includes https://www.baratrust.com/game
  const smUrls = sitemap().map((entry) => entry.url);
  assert.ok(smUrls.includes('https://www.baratrust.com/game'));

  // 4. Middleware matcher skips static asset extensions (.html, .css, .js, .woff2) and preserves protected routes
  assert.ok(Array.isArray(middlewareConfig.matcher));
  const middlewareSrc = fs.readFileSync(path.join(ROOT, 'src/middleware.ts'), 'utf8');
  for (const protectedPattern of [
    '/dashboard(.*)',
    '/internal(.*)',
    '/api/internal(.*)',
    '/leads(.*)',
    '/agents(.*)',
    '/pioneer(.*)',
  ]) {
    assert.ok(
      middlewareSrc.includes(protectedPattern),
      `Protected Clerk route pattern ${protectedPattern} must remain enforced`
    );
  }
  assert.equal(
    isPublicGameRoute('/game'),
    true,
    '/game must be explicitly classified as a public game route'
  );
  assert.equal(isPublicGameRoute('/game/'), true);
  assert.equal(isPublicGameRoute('/game-assets/index.html'), true);
  assert.equal(isPublicGameRoute('/game-assets/game.js'), true);
  assert.equal(isPublicGameRoute('/dashboard'), false);
  assert.equal(isPublicGameRoute('/internal/acquisition'), false);
  assert.equal(isPublicGameRoute('/api/internal/acquisition'), false);

  // Even under production env flags, /game bypasses Clerk middleware without redirect
  const prevNodeEnv = (process.env as any).NODE_ENV;
  const prevTestEnv = process.env.TEST_ENV;
  try {
    (process.env as any).NODE_ENV = 'production';
    delete process.env.TEST_ENV;
    const mwRes = await middleware({ nextUrl: { pathname: '/game' } }, {});
    assert.ok(mwRes && 'status' in mwRes);
    assert.equal(mwRes.status, 200);
  } finally {
    (process.env as any).NODE_ENV = prevNodeEnv;
    if (prevTestEnv !== undefined) process.env.TEST_ENV = prevTestEnv;
  }
});

test('Capybara Detective Game — Standalone Assets, Evergreen Copy, CSP Safety & Non-Conversion Analytics', () => {
  const htmlPath = path.join(ROOT, 'public/game-assets/index.html');
  const cssPath = path.join(ROOT, 'public/game-assets/game.css');
  const jsPath = path.join(ROOT, 'public/game-assets/game.js');
  const fontPath = path.join(ROOT, 'public/game-assets/inter-latin.woff2');
  const refPath = path.join(ROOT, 'docs/reference/capybara_detective_spot_the_5_leaks.original.html');

  assert.ok(fs.existsSync(htmlPath), 'public/game-assets/index.html must exist');
  assert.ok(fs.existsSync(cssPath), 'public/game-assets/game.css must exist');
  assert.ok(fs.existsSync(jsPath), 'public/game-assets/game.js must exist');
  assert.ok(fs.existsSync(fontPath), 'public/game-assets/inter-latin.woff2 must exist');
  assert.ok(fs.existsSync(refPath), 'Original supplied HTML must be preserved as reference');

  const html = fs.readFileSync(htmlPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');
  const js = fs.readFileSync(jsPath, 'utf8');

  // No runtime Tailwind CDN, Google Fonts CDN, or inline scripts
  assert.equal(/cdn\.tailwindcss\.com/i.test(html + js + css), false);
  assert.equal(/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(html + js + css), false);
  assert.match(html, /<link rel="stylesheet" href="\/game-assets\/game\.css"\s*\/>/);
  assert.match(html, /<script src="\/game-assets\/game\.js" defer><\/script>/);

  // Canonical SEO & Social Metadata
  assert.match(html, /<title>Capybara Detective: Spot the 5 Leaks \| BaraTrust<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.baratrust\.com\/game"\s*\/>/);
  assert.match(html, /property="og:url" content="https:\/\/www\.baratrust\.com\/game"/);
  assert.match(html, /property="og:image" content="https:\/\/www\.baratrust\.com\/og-image\.png"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);

  // Evergreen copy & approved BaraTrust positioning (no Q1, no 2027, no $10k-$15k grant, no 3-findings promise)
  const combinedCopy = html + '\n' + js;
  assert.equal(/\bQ1\b/i.test(combinedCopy), false, 'Seasonal Q1 reference must be removed');
  assert.equal(/\b2027\b/.test(combinedCopy), false, 'Specific year 2027 rate-hike claim must be removed');
  assert.equal(/\$10k|\$15k/i.test(combinedCopy), false, 'Specific unverified grant dollar amounts must be removed');
  assert.equal(/3 verified findings/i.test(combinedCopy), false, 'Legacy human-assessment victory promise must be replaced');

  assert.match(html, /You found all five leaks\. What might your real business be missing\?/);
  assert.match(
    html,
    /BaraTrust helps small businesses uncover overlooked problems, opportunities, and unnecessary expenses\./
  );
  assert.match(html, /Start with our free automated website check\. No credit card\. No obligation\./);
  assert.match(html, /id="victory-primary-cta" href="\/reality-check"/);
  assert.match(html, /Run a Free Website Check/);
  assert.match(html, /id="victory-home-link" href="\/"/);
  assert.match(html, /Learn More About BaraTrust/);

  // Canonical Share URL & all 6 lightweight non-PII game analytics events
  assert.match(js, /https:\/\/www\.baratrust\.com\/game/);
  for (const ev of [
    'game_view',
    'game_start',
    'game_complete',
    'game_share',
    'game_replay',
    'game_reality_check_click',
  ]) {
    assert.ok(js.includes(`'${ev}'`), `game.js must support ${ev} tracking`);
    assert.equal(
      (ALLOWED_PUBLIC_ANALYTICS_EVENTS as readonly string[]).includes(ev),
      false,
      `${ev} must never be counted as a paid/public customer conversion in public_conversion_events`
    );
  }
  assert.equal(
    js.includes('/api/conversion-event'),
    false,
    'Game analytics must not write to Neon public_conversion_events'
  );

  // Compiled CSS includes dynamic classes and reduced-motion rules
  for (const token of ['DCFCE7', '16A34A', '15803D', 'FBBF24', 'float-toast', 'hint-active', 'prefers-reduced-motion']) {
    assert.ok(css.includes(token), `Compiled game.css must include ${token}`);
  }
});

test('Capybara Detective Game — Homepage Subtle Promotional Card Integration', () => {
  const sampleCompMod = loadModule('src/components/SampleBusinessPulse.tsx', {});
  const contactLinksMod = loadModule('src/components/ContactLinks.tsx', {});
  const funnelMod = loadModule('src/components/RealityCheckFunnel.tsx', {
    '@/components/ContactLinks': contactLinksMod,
  });
  const homePageMod = loadModule<{ default: React.ComponentType }>('src/app/page.tsx', {
    './landing.css': {},
    './bridge/bridge.css': {},
    '@/components/RealityCheckFunnel': funnelMod,
    '@/components/ContactLinks': contactLinksMod,
    '@/components/SampleBusinessPulse': sampleCompMod,
  });

  const homeHtml = renderToStaticMarkup(React.createElement(homePageMod.default));
  assert.match(homeHtml, /Think you can spot five hidden business leaks\?/);
  assert.match(homeHtml, /Play our free 60-second Capybara Detective challenge\./);
  assert.match(homeHtml, /href="\/game"/);
  assert.match(homeHtml, /Play the Game/);
});
