'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { formatPluralCount } from '@/lib/bridge/runtime-environment';
import { BookingLink } from '@/components/ContactLinks';
import { MysteryLanternPreviewCard } from '@/components/bridge/LanternArtwork';
import { RECONCILED_PHASE_21_DEMO_METRICS } from '@/lib/bridge/public-demo-config';
import { trackBridgeAnalyticsEvent } from '@/lib/analytics';
import '@/app/landing.css';
import '@/app/bridge/bridge.css';

const DISTRIBUTION_CHANNELS = [
  'Facebook and Instagram',
  'Existing business websites',
  'Email newsletters',
  'Printed QR codes',
  'Restaurant table tents',
  'Customer receipts',
  'In-store signage',
  'Community promotions',
  'Optional paid advertising',
] as const;

const ENGAGEMENT_CONCEPTS = [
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
] as const;

const INDUSTRY_EXAMPLES = [
  {
    industry: 'Restaurants and cafés',
    summary: 'Encourage midweek dining during quieter evening or afternoon windows with clear minimum-purchase rules.',
  },
  {
    industry: 'Arcades and entertainment venues',
    summary: 'Encourage visits during quieter periods and turn weekend foot traffic into weekday return visits.',
  },
  {
    industry: 'Retail stores',
    summary: 'Connect social engagement and local discovery with in-store visits, product discovery, and repeat browsing.',
  },
  {
    industry: 'Salons and appointment-based businesses',
    summary: 'Encourage bookings during available midweek periods and invite first-time guests to rebook.',
  },
  {
    industry: 'Golf simulators and recreation businesses',
    summary: 'Promote underused reservation windows, group sessions, and seasonal return-play incentives.',
  },
  {
    industry: 'Local service businesses',
    summary: 'Encourage inquiries, seasonal tune-ups, customer referrals, and repeat appointments.',
  },
] as const;

interface BridgeFaqItem {
  q: string;
  a: React.ReactNode;
}

const BRIDGE_FAQS: readonly BridgeFaqItem[] = [
  {
    q: 'Is BaraTrust Bridge available for merchant campaigns right now?',
    a: 'The interactive customer and simulated merchant demonstration is available to try today. Live merchant campaigns are coming soon — you can register your interest now with no obligation or payment required.',
  },
  {
    q: 'Do I need Business Pulse first?',
    a: 'No. No Business Pulse subscription required. When merchant campaigns open, you will be able to run a BaraTrust Bridge campaign independently without subscribing to Business Pulse ($99/month).',
  },
  {
    q: 'How much will a campaign cost?',
    a: 'Planned campaign pricing starting at $499. Merchant campaigns coming soon. Planned campaigns include campaign planning, a branded interactive experience, reward configuration, redemption setup and a campaign performance review. No Business Pulse subscription required. Merchant-funded rewards, advertising, specialized integrations and third-party costs may be additional. Your complete scope and pricing are agreed upon before work begins.',
  },
  {
    q: 'How much work will this create for my employees?',
    a: 'Upcoming merchant campaigns are being designed for a quick smartphone or tablet redemption check — scanning a customer’s QR code or entering a short fallback code, recording the qualifying purchase, and confirming in seconds.',
  },
  {
    q: 'Can I control how much the promotion costs me?',
    a: 'Yes. Planned campaigns include configurable reward quantities, eligibility rules, minimum-purchase requirements, redemption windows, expiration dates, and promotional limits agreed upon before launch.',
  },
  {
    q: 'How long does a campaign run?',
    a: 'Campaigns can be designed around a specific event, a defined promotional period, or a recurring business need such as quieter midweek hours. Duration and schedule are agreed upon during campaign planning.',
  },
  {
    q: 'How will customers discover my campaign?',
    a: (
      <>
        Campaigns are shared through the channels your customers already use — including social media, your website, email newsletters, printed QR codes, table tents, receipts, and in-store signage, as outlined in the{' '}
        <a href="#distribution" className="hero-inline-link">
          campaign distribution section above
        </a>
        . Distribution support, advertising management, and printed materials can be scoped separately when needed.
      </>
    ),
  },
  {
    q: 'What happens if the promotion performs poorly?',
    a: 'BaraTrust reviews the available participation, redemption, and cost results, identifies potential improvements, and may recommend changing or discontinuing a campaign. There is no automatic renewal and no guaranteed performance outcome.',
  },
  {
    q: 'Can you guarantee additional revenue?',
    a: 'No. Commercial outcomes depend on participation, distribution, customer behavior, merchant economics, and other real-world factors. In campaign reviews, we clearly distinguish total associated customer purchases from estimated incremental revenue.',
  },
  {
    q: 'Does the experience have to be a game?',
    a: 'No. Games and mystery reveals are just one option. Bridge can also be scoped around trivia, educational experiences, digital coupons, seasonal promotions, video engagement, or loyalty enrollment.',
  },
  {
    q: 'Can it match my business branding?',
    a: 'Yes. Each campaign is designed around your business identity, colors, offer structure, and customer tone — just as Lantern Lane has its own warm evening look.',
  },
  {
    q: 'Can it work with my existing loyalty program?',
    a: 'Often, yes — we review how your existing program or checkout workflow operates first and scope what is practical. We do not promise compatibility with every POS, CRM, or loyalty platform.',
  },
  {
    q: 'How do you measure campaign results?',
    a: 'We review participation, verified redemptions, associated customer payments, promotional fulfillment costs, and human-reviewed takeaways — clearly separating observed activity and associated revenue from modeled incremental revenue and profitability.',
  },
];

export default function BridgeLandingClient() {
  const [theme, setTheme] = useState('light');
  const landingViewedRef = useRef(false);
  const m = RECONCILED_PHASE_21_DEMO_METRICS;

  useEffect(() => {
    if (!landingViewedRef.current) {
      landingViewedRef.current = true;
      trackBridgeAnalyticsEvent('bridge_landing_viewed', 'bridge_page', {
        dedupeKey: 'bridge_landing_page_visit',
      });
    }

    const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
    let savedTheme: string | null = null;
    try {
      savedTheme = localStorage.getItem('baratrust-theme');
    } catch {
      // Ignore storage errors
    }
    if (savedTheme === 'dark' || savedTheme === 'light') {
      setTheme(savedTheme);
    } else {
      setTheme(systemTheme.matches ? 'dark' : 'light');
    }

    const listener = (e: MediaQueryListEvent) => {
      try {
        if (!localStorage.getItem('baratrust-theme')) {
          setTheme(e.matches ? 'dark' : 'light');
        }
      } catch {
        // Ignore storage errors
      }
    };
    systemTheme.addEventListener('change', listener);
    return () => systemTheme.removeEventListener('change', listener);
  }, []);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {
      localStorage.setItem('baratrust-theme', next);
    } catch {
      // Ignore storage errors
    }
  };

  return (
    <div className="landing-wrapper" data-theme={theme}>
      <header className="site-header">
        <div className="wrap nav-wrap">
          <Link className="brand" href="/">
            <span className="brand-mark">B</span>
            <span>BaraTrust</span>
          </Link>
          <nav aria-label="Primary navigation">
            <Link href="/#implementation">Services</Link>
            <Link href="/bridge" aria-current="page" style={{ fontWeight: 800 }}>
              BaraTrust Bridge
            </Link>
            <Link href="/pricing">Business Pulse · $99/mo</Link>
            <Link href="/sample-pulse">Sample Report</Link>
            <Link href="/contact?interest=bridge">Contact</Link>
            <Link className="nav-cta" href="/bridge/demo">
              Try the Demo
            </Link>
            <button
              id="theme-toggle"
              className="theme-toggle"
              type="button"
              aria-pressed={theme === 'dark'}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? 'Day mode' : 'Night mode'}
            </button>
          </nav>
        </div>
        <div className="mobile-subnav" aria-label="Quick navigation">
          <div className="wrap mobile-subnav-inner">
            <Link href="/">Home</Link>
            <Link href="/bridge/demo" style={{ fontWeight: 800 }}>
              Try the Demo
            </Link>
            <Link href="/pricing">Pricing</Link>
            <Link href="/contact?interest=bridge">Contact</Link>
          </div>
        </div>
      </header>

      <main id="top">
        {/* SECTION A — HERO */}
        <section className="hero">
          <div className="wrap hero-grid">
            <div>
              <p className="eyebrow">BaraTrust Bridge</p>
              <p className="bridge-availability-line">
                <strong>Interactive Demo Available</strong>
                <span aria-hidden="true"> · </span>
                <span>Merchant Campaigns Coming Soon</span>
              </p>
              <h1>Turn online engagement into measurable in-store visits.</h1>
              <p className="hero-copy">
                BaraTrust Bridge is our upcoming interactive promotions service designed to reward customers, verify in-store redemptions, and help you discover what brings people back.
              </p>
              <div className="hero-proof-block">
                <p className="hero-tagline">
                  Find the opportunity. Build the bridge. Measure the results.
                </p>
                <p className="hero-trust-line">
                  Planned campaign pricing starting at $499. Merchant campaigns coming soon.
                </p>
                <p className="hero-pricing-line">
                  Planned commercial campaigns will include campaign planning, a branded interactive experience, reward configuration, redemption setup and a campaign performance review — with no Business Pulse subscription required.
                </p>
              </div>
              <div className="cta-row">
                <Link
                  href="/bridge/demo"
                  className="btn primary"
                >
                  Try the Demo
                </Link>
                <Link
                  href="/contact?interest=bridge"
                  onClick={() =>
                    trackBridgeAnalyticsEvent('bridge_interest_cta_clicked', 'bridge_page', {
                      dedupeKey: 'bridge_page_hero_interest',
                    })
                  }
                  className="btn secondary"
                >
                  Register Your Interest
                </Link>
              </div>
              <p className="micro">
                Merchant-funded rewards, advertising, specialized integrations and third-party costs may be additional. Your complete scope and pricing are agreed upon before work begins. Prefer to talk first?{' '}
                <BookingLink surface="bridge_page" className="hero-inline-link">
                  Book a Free 15-Minute Conversation
                </BookingLink>
                .
              </p>
            </div>

            <MysteryLanternPreviewCard
              ctaLabel="Try the Demo"
              href="/bridge/demo"
              idPrefix="bridge-hero-lantern"
            />
          </div>
        </section>

        {/* SECTION B — HOW IT WORKS (END-TO-END CUSTOMER + MERCHANT + MEASUREMENT FLOW) */}
        <section id="how-bridge-works" className="section alt">
          <div className="wrap">
            <p className="eyebrow">How BaraTrust Bridge works</p>
            <h2>From online interaction to verified visit and plain-English review.</h2>
            <p className="section-intro">
              Every Bridge campaign connects a simple customer experience with practical staff verification and transparent financial measurement.
            </p>

            <div className="bridge-steps-grid">
              <article className="bridge-step-card">
                <span className="number">01</span>
                <h3>Interactive promotion &amp; digital reward</h3>
                <p>
                  Customers open your branded promotion from social media, your website, or a printed QR code — no app download or login required. One tap reveals a digital reward ticket with a scannable QR code, manual fallback code, eligibility rules, and expiration.
                </p>
              </article>

              <article className="bridge-step-card">
                <span className="number">02</span>
                <h3>Simple merchant reward validation</h3>
                <p>
                  When the customer visits in person, staff will scan the QR code or enter the fallback code on an ordinary phone or tablet, confirm the qualifying purchase subtotal, and complete single-use redemption in seconds — preventing expired or screenshot reuse.
                </p>
              </article>

              <article className="bridge-step-card">
                <span className="number">03</span>
                <h3>Measured results &amp; human interpretation</h3>
                <p>
                  BaraTrust tracks participation, verified redemptions, associated customer payments, and promotional fulfillment costs — then Todd and Noelah review the numbers with you to explain what worked, what it cost, and whether to repeat, adjust, or stop.
                </p>
              </article>
            </div>

            <div className="bridge-compare-grid" aria-label="Interactive demonstration versus upcoming commercial capabilities">
              <article className="bridge-compare-card">
                <span className="bridge-compare-kicker">Available Today · Public Demo</span>
                <h3>Interactive customer &amp; simulated merchant preview</h3>
                <p>
                  Try our fictional <strong>Lantern Lane Arcade &amp; Kitchen</strong> Mystery Lantern experience right now, receive a scannable demonstration QR ticket with a 5-minute browser cooldown, and test the single-device simulated cashier verification flow. All demo data is fictional and isolated in your browser.
                </p>
              </article>

              <article className="bridge-compare-card">
                <span className="bridge-compare-kicker">Coming Soon · Commercial Campaigns</span>
                <h3>Live merchant campaigns &amp; server-verified redemptions</h3>
                <p>
                  We are completing production multi-merchant infrastructure for authenticated staff redemption, server-enforced inventory and exposure limits, verified transaction accounting, and human-reviewed campaign reports. Planned campaign pricing starts at $499.
                </p>
              </article>
            </div>
          </div>
        </section>

        {/* CAMPAIGN DISTRIBUTION SECTION (RIGHT AFTER HOW IT WORKS) */}
        <section id="distribution" className="section">
          <div className="wrap">
            <p className="eyebrow">Campaign distribution</p>
            <h2>How do customers find your promotion?</h2>
            <p className="section-intro">
              A great experience starts with getting it in front of the right people. Bridge campaigns can be shared through the channels your customers already use.
            </p>

            <div className="bridge-dist-grid">
              {DISTRIBUTION_CHANNELS.map((channel) => (
                <div key={channel} className="bridge-dist-chip">
                  <span className="bridge-dist-dot" aria-hidden="true" />
                  <span>{channel}</span>
                </div>
              ))}
            </div>

            <div className="starter-note" style={{ marginTop: '22px' }}>
              <strong>Practical channel guidance — never bundled without your sign-off</strong>
              <span>
                We’ll help you determine where your promotion makes the most sense. Distribution support, advertising management and printed materials can be scoped separately when needed.
              </span>
            </div>
          </div>
        </section>

        {/* SECTION C — MORE THAN GAMES */}
        <section id="concepts" className="section alt">
          <div className="wrap">
            <p className="eyebrow">More than games</p>
            <h2>Tailored engagement concepts built around your business.</h2>
            <p className="section-intro">
              Interactive games and mystery reveals are only one format. BaraTrust Bridge can be scoped around different customer-engagement concepts depending on your audience and goals.
            </p>

            <div className="bridge-concepts-grid">
              {ENGAGEMENT_CONCEPTS.map((concept) => (
                <div key={concept} className="bridge-concept-chip">
                  {concept}
                </div>
              ))}
            </div>

            <div className="starter-note" style={{ marginTop: '24px' }}>
              <strong>What is demonstrated today vs. potential custom builds</strong>
              <span>
                The live public demonstration on this site showcases a <strong>Mystery Lantern reward reveal</strong> with an optional simulated loyalty invitation for a fictional restaurant. The broader concepts above represent custom campaign formats BaraTrust can scope and build individually — not pre-packaged software modules.
              </span>
            </div>
          </div>
        </section>

        {/* SECTION D — INDUSTRY EXAMPLES */}
        <section id="industries" className="section">
          <div className="wrap">
            <p className="eyebrow">Illustrative industry possibilities</p>
            <h2>Practical ways local businesses could use Bridge.</h2>
            <p className="section-intro">
              Every industry has quieter hours, underused capacity, or customers who meant to come back. Below are illustrative ways a tailored campaign could be structured.
            </p>

            <div className="bridge-industries-grid">
              {INDUSTRY_EXAMPLES.map((item) => (
                <article key={item.industry} className="bridge-industry-card">
                  <h3>{item.industry}</h3>
                  <p>{item.summary}</p>
                </article>
              ))}
            </div>

            <p className="micro" style={{ marginTop: '18px' }}>
              Illustrative possibilities only — these examples describe potential campaign applications and do not represent existing clients or completed case studies.
            </p>
          </div>
        </section>

        {/* SECTION E — INTERACTIVE DEMONSTRATION */}
        <section id="demo-feature" className="section alt">
          <div className="wrap who-grid">
            <div>
              <p className="eyebrow">Interactive demonstration</p>
              <h2>Lantern Lane Arcade &amp; Kitchen — The Wednesday Mystery</h2>
              <p className="section-intro">
                Meet a fictional neighborhood supper club and retro arcade looking to encourage more Wednesday evening dine-in visits between 5:00 PM and 9:00 PM.
              </p>
              <p>
                Instead of posting a forgettable text coupon on social media, Lantern Lane invites guests to tap an illuminated evening lantern, reveal a Wednesday dining treat with clear minimum-purchase rules, and optionally preview a lightweight loyalty step.
              </p>
              <p style={{ marginTop: '12px' }}>
                Try the public customer experience right in your browser — no login, no email address, no real rewards, and no personal-information forms (standard website hosting logs and non-personal site analytics still apply).
              </p>
              <div className="cta-row" style={{ marginTop: '24px' }}>
                <Link href="/bridge/demo" className="btn primary">
                  Experience It as a Customer
                </Link>
                <a href="#measure" className="btn secondary">
                  See Sample Campaign Measurement
                </a>
              </div>
              <p className="micro">
                Interactive demonstration • Fictional business and rewards • No cash value.
              </p>
            </div>

            <MysteryLanternPreviewCard
              ctaLabel="Experience It as a Customer"
              href="/bridge/demo"
              idPrefix="bridge-demo-section-lantern"
            />
          </div>
        </section>

        {/* SECTION F — WHAT BUSINESS OWNERS CAN MEASURE (READ-ONLY PHASE 2.1 DEMO PREVIEW) */}
        <section id="measure" className="section">
          <div className="wrap">
            <p className="eyebrow">What business owners can measure</p>
            <h2>Clear numbers — not vanity impressions.</h2>
            <p className="section-intro">
              Most promotions leave owners guessing whether a discount helped or quietly lost money. Below is how upcoming Bridge reports will separate observed activity from modeled profitability, using our fictional Lantern Lane demonstration cohort.
            </p>

            {/* Explicit distinction between Associated Revenue and Estimated Incremental Revenue */}
            <div className="bridge-compare-grid" aria-label="Difference between associated revenue and estimated incremental revenue">
              <article className="bridge-compare-card">
                <span className="bridge-compare-kicker">Observed Transaction Activity</span>
                <h3>Associated revenue</h3>
                <p>
                  The total qualifying purchases recorded when customers redeem a campaign reward (in the fictional example below, <strong>$1,760</strong> pre-discount and <strong>$1,725</strong> paid after $35 in bill discounts). Some of those guests might have visited your business even without the promotion.
                </p>
              </article>

              <article className="bridge-compare-card">
                <span className="bridge-compare-kicker">Disclosed Commercial Estimate</span>
                <h3>Estimated incremental revenue</h3>
                <p>
                  The conservative share of associated revenue modeled as genuinely new business driven by the campaign (for example, <strong>60%</strong> assumed incrementality = <strong>$1,056</strong>). BaraTrust never treats total associated revenue as proven incremental revenue, and Todd and Noelah help you interpret the gap honestly.
                </p>
              </article>
            </div>

            <div className="bridge-analytics-shell" aria-label="Read-only fictional demonstration analytics summary">
              <div className="bridge-analytics-banner">
                <div>
                  <strong style={{ display: 'block', fontSize: '1.02rem' }}>
                    {m.cohortLabel}
                  </strong>
                  <span style={{ fontSize: '0.84rem', color: 'var(--muted)' }}>
                    Read-only presentation preview · All figures below are fictional demonstration data, not real client results or guaranteed outcomes.
                  </span>
                </div>
                <span className="bridge-readonly-tag">Fictional Demonstration Data · Read-Only</span>
              </div>

              {/* Top KPI Cards */}
              <div className="bridge-kpi-grid">
                <div className="bridge-kpi-card">
                  <span className="bridge-kpi-label">Campaign Participation</span>
                  <span className="bridge-kpi-value">{m.rewardsIssued}</span>
                  <span className="bridge-kpi-sub">
                    rewards issued ({formatPluralCount(m.campaignViews, 'view')} · {formatPluralCount(m.uniqueParticipants, 'participant')})
                  </span>
                </div>

                <div className="bridge-kpi-card">
                  <span className="bridge-kpi-label">Verified Redemptions</span>
                  <span className="bridge-kpi-value">{formatPluralCount(m.qualifyingVisits, 'visit')}</span>
                  <span className="bridge-kpi-sub">
                    {m.redemptionRatePercent}% redemption rate (40 of 200 issued)
                  </span>
                </div>

                <div className="bridge-kpi-card">
                  <span className="bridge-kpi-label">Associated Customer Payments</span>
                  <span className="bridge-kpi-value">
                    ${m.customerPayments.toLocaleString('en-US')}
                  </span>
                  <span className="bridge-kpi-sub">
                    ${m.preDiscountTransactionValue.toLocaleString('en-US')} pre-discount minus ${m.customerDiscounts} discounts
                  </span>
                </div>

                <div className="bridge-kpi-card">
                  <span className="bridge-kpi-label">Modeled Financial Impact</span>
                  <span className="bridge-kpi-value">${m.estimatedProfit.toFixed(2)}</span>
                  <span className="bridge-kpi-sub">
                    Estimated profit · {m.estimatedRoiPercent}% estimated ROI*
                  </span>
                </div>
              </div>

              {/* Detailed Reconciled Accounting & Human-Reviewed Recommendations */}
              <div className="bridge-accounting-grid">
                <div className="bridge-accounting-card">
                  <h3>Reconciled Fictional Campaign Accounting</h3>
                  <ul className="bridge-ledger-list">
                    <li>
                      <span>Rewards issued / qualifying visits</span>
                      <strong>{m.rewardsIssued} issued · {formatPluralCount(m.qualifyingVisits, 'visit')} ({m.redemptionRatePercent}%)</strong>
                    </li>
                    <li>
                      <span>Pre-discount transaction value</span>
                      <strong>${m.preDiscountTransactionValue.toLocaleString('en-US')}</strong>
                    </li>
                    <li>
                      <span>Customer discounts applied</span>
                      <strong>${m.customerDiscounts}</strong>
                    </li>
                    <li>
                      <span>Associated customer payments</span>
                      <strong>${m.customerPayments.toLocaleString('en-US')}</strong>
                    </li>
                    <li>
                      <span>Physical fulfillment costs</span>
                      <strong>${m.physicalFulfillmentCosts.toFixed(2)}</strong>
                    </li>
                    <li>
                      <span>Combined promotional costs ($35 + $64.50)</span>
                      <strong>${m.combinedPromotionalCosts.toFixed(2)}</strong>
                    </li>
                    <li>
                      <span>Modeled campaign fee</span>
                      <strong>${m.modeledCampaignFee}</strong>
                    </li>
                    <li>
                      <span>Total campaign investment ($499 + $99.50)</span>
                      <strong>${m.totalCampaignInvestment.toFixed(2)}</strong>
                    </li>
                    <li>
                      <span>Returning-customer &amp; loyalty activity</span>
                      <strong>{m.returningExistingMembers} existing · {m.newLoyaltyOptIns} opt-ins</strong>
                    </li>
                  </ul>
                </div>

                <div className="bridge-accounting-card">
                  <h3>Modeled Profitability &amp; Human-Reviewed Takeaways</h3>
                  <ul className="bridge-ledger-list" style={{ marginBottom: '16px' }}>
                    <li>
                      <span>Incrementality assumption (disclosed)</span>
                      <strong>{m.incrementalityAssumptionPercent}%</strong>
                    </li>
                    <li>
                      <span>Pre-promotion contribution margin (disclosed)</span>
                      <strong>{m.contributionMarginPercent}%</strong>
                    </li>
                    <li>
                      <span>Estimated incremental revenue</span>
                      <strong>${m.estimatedIncrementalRevenue.toLocaleString('en-US')}</strong>
                    </li>
                    <li>
                      <span>Estimated incremental contribution</span>
                      <strong>${m.estimatedIncrementalContribution.toFixed(2)}</strong>
                    </li>
                    <li>
                      <span>Estimated profit / Estimated ROI</span>
                      <strong>${m.estimatedProfit.toFixed(2)} ({m.estimatedRoiPercent}%)</strong>
                    </li>
                  </ul>

                  <p style={{ margin: '0 0 8px', fontSize: '0.88rem', color: 'var(--ink)', fontWeight: 700 }}>
                    Sample Human-Reviewed Recommendation (Fictional Cohort):
                  </p>
                  <p style={{ margin: '0 0 10px', fontSize: '0.86rem', color: 'var(--muted)', lineHeight: 1.5 }}>
                    {m.humanReviewedSummary}
                  </p>
                  <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.84rem', color: 'var(--muted)', lineHeight: 1.5 }}>
                    {m.humanReviewedNextSteps.map((step) => (
                      <li key={step} style={{ marginBottom: '4px' }}>
                        {step}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <p className="micro" style={{ marginTop: '16px' }}>
                *Modeled profitability disclosure: All figures above are fictional demonstration data for Lantern Lane Arcade &amp; Kitchen. Modeled estimated profit ($87.90) and estimated ROI (14.69%) assume {m.incrementalityAssumptionPercent}% incrementality and a {m.contributionMarginPercent}% pre-promotion contribution margin against $598.50 total campaign investment ($499 modeled fee + $99.50 combined promotional costs). Actual merchant results vary widely and are never guaranteed.
              </p>
            </div>
          </div>
        </section>

        {/* SECTION G — BUSINESS PULSE CONNECTION & PLANNED PRICING */}
        <section id="pulse-connection" className="section alt">
          <div className="wrap who-grid">
            <div>
              <p className="eyebrow">Business Pulse + BaraTrust Bridge</p>
              <h2>One service can lead naturally to the other.</h2>
              <p className="section-intro">
                <strong>Business Pulse ($99/month)</strong> is available today and helps uncover overlooked opportunities, slow periods, competitor shifts, and customer friction through ongoing human-reviewed research.
              </p>
              <p>
                When a Business Pulse report surfaces a clear customer-traffic or retention opportunity, upcoming <strong>BaraTrust Bridge</strong> campaigns will offer a practical way to build a branded, measurable promotion around it — and see whether the idea actually pays off.
              </p>
              <div className="starter-note">
                <strong>No Business Pulse subscription required</strong>
                <span>
                  Purchasing Business Pulse is completely optional. When merchant campaigns launch, you will be able to run BaraTrust Bridge independently without subscribing to Business Pulse, or start with Business Pulse ($99/month) today and add a Bridge campaign later if a worthwhile opportunity comes up.
                </span>
              </div>
            </div>

            <aside className="reality-card" style={{ marginTop: 0 }}>
              <p className="card-kicker">Planned Campaign Pricing Starting at $499 · Coming Soon</p>
              <ul>
                <li>Campaign planning around a clear commercial goal</li>
                <li>A branded interactive experience tailored to your business</li>
                <li>Reward configuration, eligibility rules, and promotional limits</li>
                <li>Redemption setup aligned with your everyday staff workflow</li>
                <li>A human-reviewed campaign performance review with plain-English takeaways</li>
              </ul>
              <p className="card-bottom">
                Merchant campaigns coming soon. No Business Pulse subscription required. Merchant-funded rewards, advertising, specialized integrations and third-party costs may be additional. Your complete scope and pricing are agreed upon before work begins.
              </p>
            </aside>
          </div>
        </section>

        {/* FOUNDING MERCHANT PROGRAM */}
        <section id="founding-merchants" className="section">
          <div className="wrap">
            <div className="bridge-founding-card">
              <p className="eyebrow">Founding Merchant Program</p>
              <h2>Explore early BaraTrust Bridge merchant campaigns.</h2>
              <p>
                Be among the first businesses to explore BaraTrust Bridge. We’re preparing our initial merchant campaigns and welcome business owners interested in bringing interactive promotions to their customers.
              </p>
              <p style={{ fontSize: '0.92rem' }}>
                Planned campaign pricing starting at $499. Merchant campaigns coming soon. Registering your interest simply starts a conversation with Todd and Noelah — with no payment required and no obligation.
              </p>
              <div className="cta-row" style={{ marginTop: '20px' }}>
                <Link
                  href="/contact?interest=bridge"
                  onClick={() =>
                    trackBridgeAnalyticsEvent('bridge_interest_cta_clicked', 'bridge_page', {
                      dedupeKey: 'bridge_page_founding_interest',
                    })
                  }
                  className="btn primary"
                >
                  Register Your Interest
                </Link>
                <Link href="/bridge/demo" className="btn secondary">
                  Try the Demo
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* SECTION H — FREQUENTLY ASKED QUESTIONS */}
        <section id="faq" className="section alt">
          <div className="wrap">
            <p className="eyebrow">Frequently asked questions</p>
            <h2>Plain answers before you spend a dollar.</h2>

            <div className="bridge-faq-grid">
              {BRIDGE_FAQS.map((item) => (
                <article key={item.q} className="bridge-faq-card">
                  <h3>{item.q}</h3>
                  <p>{item.a}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* SECTION I — FINAL CTA */}
        <section className="section dark">
          <div className="wrap">
            <p className="eyebrow">Merchant campaigns coming soon</p>
            <h2>What would you like more customers to do?</h2>
            <p className="section-intro light-copy">
              Tell us about your business, your slower periods and what you would like to accomplish. Register your interest so Todd and Noelah can follow up as initial merchant campaigns open.
            </p>
            <div className="cta-row" style={{ marginTop: '24px' }}>
              <Link
                href="/contact?interest=bridge"
                onClick={() =>
                  trackBridgeAnalyticsEvent('bridge_interest_cta_clicked', 'bridge_page', {
                    dedupeKey: 'bridge_page_footer_interest',
                  })
                }
                className="btn primary"
              >
                Register Your Interest
              </Link>
              <Link href="/bridge/demo" className="btn secondary">
                Try the Demo
              </Link>
              <BookingLink surface="bridge_page" className="btn secondary">
                Book a Free 15-Minute Conversation
              </BookingLink>
            </div>
          </div>
        </section>
      </main>

      <footer>
        <div className="wrap footer-wrap">
          <div>
            <strong>BaraTrust</strong>
            <p>
              BaraTrust watches your business so you don’t have to. Find the opportunity. Build the bridge. Measure the results.
            </p>
          </div>
          <div className="footer-links">
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
              <Link href="/">Home</Link>
              <Link href="/bridge">BaraTrust Bridge</Link>
              <Link href="/bridge/demo">Bridge Demo</Link>
              <Link href="/pricing">Pricing &amp; Business Pulse ($99/mo)</Link>
              <Link href="/sample-pulse">Sample Report</Link>
              <Link href="/reality-check">Free Website Check</Link>
              <Link href="/contact?interest=bridge">Contact</Link>
              <Link href="/terms#privacy">Privacy &amp; Terms</Link>
            </div>
            <a href="mailto:todd@baratrust.com">todd@baratrust.com</a>
            <span>© 2026 BaraTrust</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
