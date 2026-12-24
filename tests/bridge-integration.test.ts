import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  generatePublicDemoCode,
  LANTERN_LANE_PUBLIC_DEMO,
  PUBLIC_DEMO_DISCLOSURE,
  RECONCILED_PHASE_21_DEMO_METRICS,
  selectWeightedPublicDemoReward,
} from '../src/lib/bridge/public-demo-config';
import {
  buildSafeAnalyticsPayload,
  isLiveProductionAnalyticsHost,
} from '../src/lib/analytics';
import { SubmitWebsiteInquirySchema } from '../src/lib/customer-intake/service';
import sitemap from '../src/app/sitemap';
import { loadModule } from './helpers/publication-harness';

const ROOT = path.resolve(__dirname, '..');

test('Bridge Integration — Reconciled Phase 2.1 Accounting & Public Demo Selector Integrity', () => {
  const m = RECONCILED_PHASE_21_DEMO_METRICS;
  assert.equal(m.rewardsIssued, 200);
  assert.equal(m.qualifyingVisits, 40);
  assert.equal(m.redemptionRatePercent, 20);
  assert.equal(m.preDiscountTransactionValue, 1760);
  assert.equal(m.customerDiscounts, 35);
  assert.equal(m.customerPayments, 1725);
  assert.equal(m.physicalFulfillmentCosts, 64.5);
  assert.equal(m.combinedPromotionalCosts, 99.5);
  assert.equal(m.modeledCampaignFee, 499);
  assert.equal(m.totalCampaignInvestment, 598.5);
  assert.equal(m.incrementalityAssumptionPercent, 60);
  assert.equal(m.contributionMarginPercent, 65);
  assert.equal(m.estimatedIncrementalRevenue, 1056);
  assert.equal(m.estimatedIncrementalContribution, 686.4);
  assert.equal(m.estimatedProfit, 87.9);
  assert.equal(m.estimatedRoiPercent, 14.69);

  // Verify accounting identities hold mathematically
  assert.equal(m.preDiscountTransactionValue - m.customerDiscounts, m.customerPayments);
  assert.equal(m.customerDiscounts + m.physicalFulfillmentCosts, m.combinedPromotionalCosts);
  assert.equal(m.modeledCampaignFee + m.combinedPromotionalCosts, m.totalCampaignInvestment);
  assert.equal(
    Number((m.estimatedIncrementalContribution - m.totalCampaignInvestment).toFixed(2)),
    m.estimatedProfit
  );

  // Public demo code format & reward weighting
  const code = generatePublicDemoCode('LL-WED', () => 0.25);
  assert.match(code, /^LL-WED-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-DEMO$/);

  const firstReward = selectWeightedPublicDemoReward(() => 0.01);
  const grandReward = selectWeightedPublicDemoReward(() => 0.99);
  assert.equal(firstReward.id, 'loaded-tater-tots');
  assert.equal(grandReward.id, 'grand-skillet-brownie');
  assert.equal(LANTERN_LANE_PUBLIC_DEMO.rewards.length, 5);
});

test('Bridge Integration — /bridge Commercial Landing Page, Distribution, Merchant Objections & Finalized Pricing', () => {
  const contactLinksMod = loadModule('src/components/ContactLinks.tsx', {});
  const bridgeLandingMod = loadModule<{ default: React.ComponentType }>(
    'src/components/bridge/BridgeLandingClient.tsx',
    {
      '@/components/ContactLinks': contactLinksMod,
      '@/app/landing.css': {},
      '@/app/bridge/bridge.css': {},
    }
  );
  const html = renderToStaticMarkup(React.createElement(bridgeLandingMod.default));

  // Section A — Hero & Finalized Pricing Copy
  assert.match(html, /Give customers a reason to walk through your door\./);
  assert.match(html, /Try the Interactive Demo/);
  assert.match(html, /Let’s Talk About Your Business/);
  assert.match(html, /href="\/bridge\/demo"/);
  assert.match(html, /href="\/contact\?interest=bridge"/);
  assert.match(html, /Campaigns starting at \$499\./);
  assert.match(html, /Includes campaign planning, a branded interactive experience, reward configuration, redemption setup and a campaign performance review\./);
  assert.match(html, /No Business Pulse subscription required\./);
  assert.match(html, /Merchant-funded rewards, advertising, specialized integrations and third-party costs may be additional\. Your complete scope and pricing are agreed upon before work begins\./);

  // Section B — How It Works
  assert.match(html, /Find the opportunity\./);
  assert.match(html, /Build the bridge\./);
  assert.match(html, /Measure the results\./);

  // Phase 1.1 Campaign Distribution Section — placed AFTER How It Works and BEFORE Analytics Preview
  const howIdx = html.indexOf('id="how-bridge-works"');
  const distIdx = html.indexOf('id="distribution"');
  const measureIdx = html.indexOf('id="measure"');
  assert.ok(howIdx > -1 && distIdx > howIdx && measureIdx > distIdx, '#distribution must sit after #how-bridge-works and before #measure');

  assert.match(html, /How do customers find your promotion\?/);
  assert.match(html, /A great experience starts with getting it in front of the right people\. Bridge campaigns can be shared through the channels your customers already use\./);
  for (const channel of [
    'Facebook and Instagram',
    'Existing business websites',
    'Email newsletters',
    'Printed QR codes',
    'Restaurant table tents',
    'Customer receipts',
    'In-store signage',
    'Community promotions',
    'Optional paid advertising',
  ]) {
    assert.ok(html.includes(channel), `/bridge #distribution must include "${channel}"`);
  }
  assert.match(html, /We’ll help you determine where your promotion makes the most sense\. Distribution support, advertising management and printed materials can be scoped separately when needed\./);

  // Section C — More Than Games (all 10 concepts)
  for (const concept of [
    'Interactive games',
    'Trivia challenges',
    'Mystery rewards',
    'Educational experiences',
    'Digital coupons',
    'Customer appreciation campaigns',
    'Loyalty enrollment experiences',
    'Seasonal promotions',
    'Video-based engagement',
    'Return-visit incentives',
  ]) {
    assert.ok(html.includes(concept), `/bridge must include concept "${concept}"`);
  }

  // Section D — All 6 illustrative industries + explicit non-case-study disclosure
  for (const ind of [
    'Restaurants and cafés',
    'Arcades and entertainment venues',
    'Retail stores',
    'Salons and appointment-based businesses',
    'Golf simulators and recreation businesses',
    'Local service businesses',
  ]) {
    assert.ok(html.includes(ind), `/bridge must include industry "${ind}"`);
  }
  assert.match(html, /do not represent existing clients or completed case studies/i);

  // Section E — Interactive Demo showcase
  assert.match(html, /Lantern Lane Arcade &amp; Kitchen/);
  assert.match(html, /The Wednesday Mystery/);
  assert.match(html, /Experience It as a Customer/);

  // Section F — Reconciled Phase 2.1 read-only analytics figures & disclosures
  for (const figure of [
    '200',
    '40 visits',
    '20%',
    '$1,760',
    '$35',
    '$1,725',
    '$64.50',
    '$99.50',
    '$499',
    '$598.50',
    '60%',
    '65%',
    '$87.90',
    '14.69%',
  ]) {
    assert.ok(html.includes(figure), `/bridge analytics preview must include "${figure}"`);
  }
  assert.match(html, /Fictional Demonstration Data/i);

  // Section G — Business Pulse connection & optionality
  assert.match(html, /One service can lead naturally to the other\./);
  assert.match(html, /Purchasing Business Pulse is completely optional/i);

  // Section H — All Merchant Purchase Objections (A–F) + Core FAQs
  for (const q of [
    'Do I need Business Pulse first?',
    'How much does a campaign cost?',
    'How much work will this create for my employees?',
    'Can I control how much the promotion costs me?',
    'How long does a campaign run?',
    'How will customers discover my campaign?',
    'What happens if the promotion performs poorly?',
    'Can you guarantee additional revenue?',
    'Does the experience have to be a game?',
    'Can it match my business branding?',
    'Can it work with my existing loyalty program?',
    'How do you measure campaign results?',
  ]) {
    assert.ok(html.includes(q), `/bridge FAQ must include "${q}"`);
  }
  assert.match(html, /href="#distribution"/, 'Discovery FAQ must reference the distribution section');
  assert.match(html, /no automatic renewal/i);
  assert.match(html, /associated customer purchases from estimated incremental revenue/i);

  // Section I — Final CTA
  assert.match(html, /What would you like more customers to do\?/);
  assert.match(html, /Let’s Build Your Bridge/);

  // Strict safeguards — zero internal review or unapproved pricing wording
  assert.equal(/proposed introductory pricing|proposed bridge campaign scope|pending approval|provisional pricing/i.test(html), false, 'Internal review phrasing must never appear publicly');
  assert.equal(/arcade harbor/i.test(html), false, 'Internal working name must never appear');
  assert.equal(/\$349/.test(html), false, 'Unapproved $349 recurring tier must never appear');
});

test('Bridge Integration — /bridge/demo Post-Reveal Order, Consultation Copy & Zero Admin Exposure', () => {
  const demoMod = loadModule<{ default: React.ComponentType }>(
    'src/components/bridge/PublicBridgeDemoClient.tsx',
    {
      '@/app/bridge/bridge.css': {},
    }
  );
  const html = renderToStaticMarkup(React.createElement(demoMod.default));

  // Initial customer stage requirements
  assert.ok(html.includes(PUBLIC_DEMO_DISCLOSURE), 'Demo must display concise public disclosure');
  assert.match(html, /Back to BaraTrust Bridge/);
  assert.match(html, /href="\/bridge"/);
  assert.match(html, /Lantern Lane Arcade &amp; Kitchen/);
  assert.match(html, /The Wednesday Mystery/);
  assert.match(html, /Reveal My Mystery/);
  assert.match(html, /Instant Reveal \(No Animation\)/);
  assert.match(html, /Audio: Off/);
  assert.match(html, /hosting logs/i, 'Demo disclosures must accurately reflect standard hosting logs / site analytics');
  assert.match(html, /href="\/terms#privacy"/);

  // Verify Phase 1.1 post-reveal DOM ordering in PublicBridgeDemoClient source:
  // 1. reward-ticket -> 2. consultation-cta -> 3. simulated-loyalty -> 4. disclosures
  const demoSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/bridge/PublicBridgeDemoClient.tsx'),
    'utf8'
  );
  const ticketIdx = demoSrc.indexOf('data-demo-section="reward-ticket"');
  const consultIdx = demoSrc.indexOf('data-demo-section="consultation-cta"');
  const loyaltyIdx = demoSrc.indexOf('data-demo-section="simulated-loyalty"');
  const disclosuresIdx = demoSrc.indexOf('data-demo-section="disclosures"');
  assert.ok(
    ticketIdx > -1 && consultIdx > ticketIdx && loyaltyIdx > consultIdx && disclosuresIdx > loyaltyIdx,
    'Post-reveal order must be Reward Ticket -> Consultation Invitation -> Optional Loyalty -> Disclosures'
  );
  assert.match(demoSrc, /Imagine this experience with your business\./);
  assert.match(
    demoSrc,
    /Your branding\. Your customers\. Your goals\. We can build an interactive promotion around what you want your customers to do next\./
  );
  assert.match(demoSrc, /href="\/contact\?interest=bridge"/);
  assert.match(demoSrc, /href="\/bridge#measure"/);
  assert.match(demoSrc, /Try the Demo Again/);

  // Strict zero-admin & zero-PII isolation in rendered HTML and source bundle
  assert.equal(/<input/i.test(html), false, 'Public demo must not render personal data inputs');
  assert.equal(/MerchantVerificationConsole|RewardsInventoryManager|DemoControlsPanel|Presenter menu|Transaction Ledger/i.test(html), false);

  const bridgeFiles = [
    'src/app/bridge/page.tsx',
    'src/app/bridge/demo/page.tsx',
    'src/components/bridge/BridgeLandingClient.tsx',
    'src/components/bridge/PublicBridgeDemoClient.tsx',
    'src/components/bridge/LanternArtwork.tsx',
    'src/lib/bridge/public-demo-config.ts',
    'src/lib/bridge/sound-engine.ts',
  ];
  for (const rel of bridgeFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      /MerchantVerificationConsole|RewardsInventoryManager|DemoControlsPanel|demoStore|baratrust-bridge/i.test(src),
      false,
      `${rel} must never import or reference merchant admin code`
    );
  }

  // Confirm no merchant admin routes exist under src/app/bridge
  const bridgeRouteDirs = fs.readdirSync(path.join(ROOT, 'src/app/bridge'));
  for (const forbidden of ['merchant', 'controls', 'rewards', 'dashboard', 'insights', 'intelligence', 'loyalty', 'review']) {
    assert.equal(
      bridgeRouteDirs.includes(forbidden),
      false,
      `Forbidden admin route /bridge/${forbidden} must not exist`
    );
  }
});

test('Bridge Integration — Consistent Public Pricing Language & Verified Privacy Disclosures (/pricing, /contact, /terms)', () => {
  const contactLinksMod = loadModule('src/components/ContactLinks.tsx', {});
  const sampleCompMod = loadModule('src/components/SampleBusinessPulse.tsx', {});

  const pricingMod = loadModule<{ default: React.ComponentType }>('src/app/pricing/page.tsx', {
    '@/components/SampleBusinessPulse': sampleCompMod,
    '@/components/ContactLinks': contactLinksMod,
  });
  const pricingHtml = renderToStaticMarkup(React.createElement(pricingMod.default));
  assert.match(pricingHtml, /Campaigns starting at \$499\./);
  assert.match(pricingHtml, /No Business Pulse subscription required\./);
  assert.match(pricingHtml, /Merchant-funded rewards, advertising, specialized integrations and third-party costs may be additional\. Your complete scope and pricing are agreed upon before work begins\./);
  assert.equal(/proposed introductory|pending approval|provisional pricing|bridge pilot/i.test(pricingHtml), false);

  const inquiryFormMod = loadModule('src/components/CustomerInquiryForm.tsx', {
    '@/components/ContactLinks': contactLinksMod,
  });
  const contactMod = loadModule<{ default: React.ComponentType }>('src/app/contact/page.tsx', {
    '../landing.css': {},
    '@/components/CustomerInquiryForm': inquiryFormMod,
    '@/components/ContactLinks': contactLinksMod,
  });
  const contactHtml = renderToStaticMarkup(React.createElement(contactMod.default));
  assert.match(contactHtml, /BaraTrust Bridge \(from \$499\)/);
  assert.match(contactHtml, /Campaigns starting at \$499/);
  assert.equal(/proposed introductory|pending approval|provisional pricing|currently in development|bridge pilot/i.test(contactHtml), false);

  const termsMod = loadModule<{ default: React.ComponentType }>('src/app/terms/page.tsx', {
    '@/components/ContactLinks': contactLinksMod,
  });
  const termsHtml = renderToStaticMarkup(React.createElement(termsMod.default));
  assert.match(termsHtml, /id="privacy"/);
  assert.match(termsHtml, /Fictional Public BaraTrust Bridge Demonstration/);
  assert.match(termsHtml, /Voluntary Consultation Inquiries/);
  assert.match(termsHtml, /Future Live Merchant Campaigns/);
  assert.match(termsHtml, /G-YWB4NTYLR8/);
  assert.match(termsHtml, /baratrust-theme/);
  assert.match(termsHtml, /bt_rc_claim/);
  assert.match(termsHtml, /HMAC-SHA256/);
  assert.match(termsHtml, /Stripe/);
  assert.match(termsHtml, /Google Calendar/);
  assert.match(termsHtml, /Clerk/);
  assert.equal(/GDPR|CCPA|SOC\s?2/i.test(termsHtml), false, 'Must never invent unverified legal compliance claims');
});

test('Bridge Integration — Analytics Safety, Contact Category & Canonical Sitemap', () => {
  // All 5 Bridge events pass strict non-PII validation
  for (const eventName of [
    'bridge_landing_viewed',
    'bridge_demo_started',
    'bridge_reward_revealed',
    'bridge_demo_completed',
    'bridge_contact_cta_clicked',
  ] as const) {
    assert.ok(buildSafeAnalyticsPayload({ eventName, surface: 'bridge_demo' }));
    // Rejects any PII field
    assert.equal(
      buildSafeAnalyticsPayload({ eventName, surface: 'bridge_demo', email: 'test@example.com' }),
      null
    );
  }
  assert.equal(isLiveProductionAnalyticsHost(), false, 'Node/QA environment must never fire live prod analytics');

  // Contact inquiry accepts BUSINESS_BARATRUST_BRIDGE cleanly
  const validInquiry = SubmitWebsiteInquirySchema.safeParse({
    name: 'Alex Morgan',
    email: 'alex@sample-bistro.example',
    segment: 'BUSINESS',
    serviceCategory: 'BUSINESS_BARATRUST_BRIDGE',
    organizationName: 'Sample Bistro',
    message: 'Interested in a Wednesday evening BaraTrust Bridge campaign.',
    privacyNoticeAccepted: true,
  });
  assert.equal(validInquiry.success, true);

  // Sitemap includes canonical /bridge and /bridge/demo
  const smUrls = sitemap().map((e) => e.url);
  assert.ok(smUrls.includes('https://www.baratrust.com/bridge'));
  assert.ok(smUrls.includes('https://www.baratrust.com/bridge/demo'));
});

test('Bridge Public v2 — 1-Click Homepage Demo CTA, 5-Min Cooldown, Local Demo QR, Single-Device Verify & Strict Zero-Admin Isolation', async () => {
  const { PNG } = await import('pngjs');
  const jsQR = (await import('jsqr')).default;
  const {
    DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
    evaluateParticipationEligibility,
    formatCountdownMmSs,
  } = await import('../src/lib/bridge/cooldown');
  const {
    buildPublicDemoVerifyUrl,
    generateLocalQrPngBuffer,
    parseBridgeScannedInput,
  } = await import('../src/lib/bridge/qr');

  // 1. Verify homepage renders direct 1-click Try the Demo CTA in Hero & mobile nav alongside Bridge section
  const pageSrc = fs.readFileSync(path.join(ROOT, 'src/app/page.tsx'), 'utf8');
  assert.match(pageSrc, /href="\/bridge\/demo"[\s\S]*Try the Demo/);
  assert.match(pageSrc, /<Link href="\/bridge">BaraTrust Bridge<\/Link>/);

  // 2. Verify privacy page honestly documents bt_public_bridge_demo_v3c browser storage
  const termsSrc = fs.readFileSync(path.join(ROOT, 'src/app/terms/page.tsx'), 'utf8');
  assert.match(termsSrc, /bt_public_bridge_demo_v3c/);

  // 3. Verify 5-minute (300s) public demonstration cooldown math
  assert.equal(DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG.cooldownSeconds, 300);
  const decision = evaluateParticipationEligibility({
    now: new Date('2026-12-23T18:01:00Z'),
    config: DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
    existingRewards: [
      {
        id: 'BTDEMO-7K9M-4P2W',
        status: 'issued',
        issuedAtIso: '2026-12-23T18:00:00Z',
        expiresAtIso: '2026-12-30T18:00:00Z',
      },
    ],
  });
  assert.equal(decision.canClaimNew, false);
  assert.equal(decision.remainingCooldownSeconds, 240);
  assert.equal(formatCountdownMmSs(240), '04:00');

  // 4. Verify local Demonstration QR PNG round-trip decode (zero external QR APIs)
  const demoUrl = buildPublicDemoVerifyUrl('https://www.baratrust.com', 'BTDEMO-7K9M-4P2W');
  const pngBuf = await generateLocalQrPngBuffer(demoUrl, { width: 280 });
  const parsedPng = PNG.sync.read(pngBuf);
  const decoded = jsQR(new Uint8ClampedArray(parsedPng.data), parsedPng.width, parsedPng.height);
  assert.ok(decoded, 'Demonstration QR PNG must decode cleanly via jsQR');
  assert.equal(decoded.data, demoUrl);
  assert.equal(parseBridgeScannedInput(decoded.data).kind, 'public_demo');

  // 5. Verify isolated /bridge/demo/verify/[demoReference] renders fictional disclosure
  const verifyMod = loadModule<{ default: React.ComponentType<any> }>(
    'src/components/bridge/PublicDemoVerifyClient.tsx',
    {}
  );
  const verifyHtml = renderToStaticMarkup(
    React.createElement(verifyMod.default, {
      demoReference: 'BTDEMO-7K9M-4P2W',
      rewardIdHint: 'loaded-tater-tots',
      codeHint: 'LL-WED-48K9-DEMO',
    })
  );
  assert.match(verifyHtml, /Demonstration Only — No Real Reward or Transaction/);
  assert.match(verifyHtml, /Simulate Merchant Redemption/);

  // 6. STRICT PUBLIC ISOLATION GUARDRAIL: Zero merchant admin, zero real issuance APIs, zero production DB migrations!
  for (const forbiddenPath of [
    'src/app/merchant',
    'src/app/play',
    'src/app/api/bridge',
    'src/db/schema/bridge.ts',
    'src/db/bridge-pool.ts',
    'drizzle/0004_bridge_production_foundation.sql',
    'drizzle/0005_bridge_phase3c_issuance_redemption.sql',
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, forbiddenPath)),
      false,
      `Public website integration MUST NOT expose or include ${forbiddenPath}`
    );
  }
});
