"use client";

import Link from "next/link";
import { useState, useEffect } from "react";
import RealityCheckFunnel from "@/components/RealityCheckFunnel";
import { BookingLink, PulseCheckoutLink } from "@/components/ContactLinks";
import { SampleBusinessPulsePreview } from "@/components/SampleBusinessPulse";
import { MysteryLanternPreviewCard } from "@/components/bridge/LanternArtwork";
import { trackBridgeAnalyticsEvent, trackPublicConversionEvent } from "@/lib/analytics";
import "./landing.css";
import "./bridge/bridge.css";

export default function LandingPage() {
  const [theme, setTheme] = useState("light");

  useEffect(() => {
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    let savedTheme;
    try {
      savedTheme = localStorage.getItem("baratrust-theme");
    } catch (_) {}
    if (savedTheme === "dark" || savedTheme === "light") {
      setTheme(savedTheme);
    } else {
      setTheme(systemTheme.matches ? "dark" : "light");
    }

    const listener = (e: MediaQueryListEvent) => {
      if (!localStorage.getItem("baratrust-theme")) {
        setTheme(e.matches ? "dark" : "light");
      }
    };
    systemTheme.addEventListener("change", listener);
    return () => systemTheme.removeEventListener("change", listener);
  }, []);

  const toggleTheme = () => {
    const newTheme = theme === "dark" ? "light" : "dark";
    setTheme(newTheme);
    try {
      localStorage.setItem("baratrust-theme", newTheme);
    } catch (_) {}
  };

  const handleJumpToWebsiteCheck = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const formEl = document.getElementById("reality-check-form");
    const inputEl = document.getElementById("rc-website-input") as HTMLInputElement | null;
    if (formEl) {
      e.preventDefault();
      try {
        if (window.location.hash !== "#reality-check-form") {
          window.history.replaceState(null, "", "#reality-check-form");
        }
      } catch (_) {}
      formEl.scrollIntoView({ behavior: "smooth", block: "start" });
      if (inputEl) {
        const startedAt = Date.now();
        let lastY = window.scrollY;
        let stableFrames = 0;
        const focusWhenSettled = () => {
          const curY = window.scrollY;
          if (Math.abs(curY - lastY) < 2) {
            stableFrames += 1;
          } else {
            stableFrames = 0;
            lastY = curY;
          }
          if (stableFrames >= 4 || Date.now() - startedAt > 2000) {
            try {
              inputEl.focus({ preventScroll: true });
            } catch (_) {}
          } else {
            window.requestAnimationFrame(focusWhenSettled);
          }
        };
        window.setTimeout(() => window.requestAnimationFrame(focusWhenSettled), 120);
      }
    }
  };

  return (
    <div className="landing-wrapper" data-theme={theme}>
      <header className="site-header">
        <div className="wrap nav-wrap">
          <a className="brand" href="#top">
            <span className="brand-mark">B</span>
            <span>BaraTrust</span>
          </a>
          <nav aria-label="Primary navigation">
            <a href="#implementation">Services</a>
            <Link href="/bridge">BaraTrust Bridge</Link>
            <a href="#pulse">Business Pulse · $99/mo</a>
            <Link
              href="/sample-pulse"
              onClick={() => trackPublicConversionEvent("sample_pulse_viewed", "nav")}
            >
              Sample Report
            </Link>
            <Link href="/contact">Contact</Link>
            <a
              className="nav-cta"
              href="#reality-check-form"
              onClick={handleJumpToWebsiteCheck}
            >
              Free Website Check
            </a>
            <button
              id="theme-toggle"
              className="theme-toggle"
              type="button"
              aria-pressed={theme === "dark"}
              onClick={toggleTheme}
            >
              {theme === "dark" ? "Day mode" : "Night mode"}
            </button>
          </nav>
        </div>
        <div className="mobile-subnav" aria-label="Quick navigation">
          <div className="wrap mobile-subnav-inner">
            <Link href="/bridge" style={{ fontWeight: 800 }}>BaraTrust Bridge</Link>
            <Link href="/bridge/demo" style={{ fontWeight: 700 }}>Try the Demo</Link>
            <a href="#implementation">Services</a>
            <Link href="/contact">Contact</Link>
          </div>
        </div>
      </header>

      <main id="top">
        {/* 1. HERO + SUPPORTING CARD */}
        <section className="hero">
          <div className="wrap hero-grid">
            <div>
              <p className="eyebrow">
                BUSINESS RESEARCH, IMPROVEMENT &amp; IMPLEMENTATION
              </p>
              <h1>What is your business missing?</h1>
              <p className="hero-copy">
                We help businesses uncover overlooked opportunities, solve everyday problems, attract customers, increase revenue and reduce unnecessary expenses.
              </p>
              <p className="section-intro" style={{ marginTop: "10px" }}>
                From research and recommendations to building and implementing practical solutions, we can help you take the next step.
              </p>
              <div className="hero-proof-block">
                <p className="hero-tagline">
                  BaraTrust watches your business so you don’t have to.
                </p>
                <p className="hero-trust-line">
                  Real people. Real research. Practical solutions.
                </p>
                <p className="hero-pricing-line">
                  <strong>Business Pulse — $99/month.</strong> A written monthly report and timely alerts when something can’t wait. Purchasing Business Pulse is not required to commission individual research or implementation projects.
                </p>
              </div>
              <div className="cta-row">
                <Link
                  className="btn primary"
                  href="/sample-pulse"
                  onClick={() => trackPublicConversionEvent("sample_pulse_viewed", "hero")}
                >
                  See a Sample Report
                </Link>
                <Link
                  className="btn secondary"
                  href="/bridge/demo"
                  onClick={() => trackBridgeAnalyticsEvent("bridge_demo_started", "bridge_section")}
                >
                  Try the Demo
                </Link>
                <a
                  className="btn secondary"
                  href="#reality-check-form"
                  onClick={handleJumpToWebsiteCheck}
                >
                  Run a Free Website Check
                </a>
              </div>
              <p className="micro">
                Sample report uses a fictional illustrative business. Free Website Check ($0, no email): instant automated single-link scan of your website, Google Business, or Facebook page — distinct from a personalized human-researched report. Prefer to talk first?{" "}
                <BookingLink surface="hero" className="hero-inline-link">
                  Book a Free 15-Minute Conversation
                </BookingLink>
                .
              </p>
            </div>

            <aside className="reality-card">
              <p className="card-kicker">
                What busy owners rarely have time to watch
              </p>
              <ul>
                <li>Local events, partnership opportunities, and upcoming deadlines.</li>
                <li>Competitors changing prices, offers, or services.</li>
                <li>Outdated business information and frustrating customer experiences.</li>
                <li>Missed inquiries, overlooked revenue opportunities, and unnecessary expenses.</li>
              </ul>
              <p className="card-bottom">
                You don’t need something broken to benefit from an extra set of eyes.
              </p>
            </aside>
          </div>
        </section>

        {/* 2. TRUST & HONEST COMMERCIAL POSITIONING STRIP */}
        <section className="proof-strip">
          <div className="wrap proof-grid">
            <div>
              <strong>Human-led, technology-assisted</strong>
              <span>
                We use technology to gather and organize information efficiently. Todd and Noelah review the evidence, apply human judgment and develop practical recommendations for your business.
              </span>
            </div>
            <div>
              <strong>Independent advice — never pressured</strong>
              <span>
                Our recommendations are based on what makes sense for your business. If something is already working, we’ll tell you. If an improvement is worthwhile, you can make the change yourself, use someone you already trust, or ask us to help.
              </span>
            </div>
            <div>
              <strong>Rooted in Southern Indiana &amp; Greater Louisville</strong>
              <span>
                Working with independent business owners across New Albany, Jeffersonville, Clarksville, Greater Louisville, and beyond.
              </span>
            </div>
          </div>
        </section>

        {/* 3. CORE SERVICES — RESEARCH, INTELLIGENCE & IMPLEMENTATION */}
        <section id="implementation" className="section">
          <div className="wrap">
            <p className="eyebrow">Services · Research to implementation</p>
            <h2>Practical research and hands-on solutions under one roof.</h2>
            <p className="section-intro">
              Whether you want ongoing business monitoring, a focused investigation, or help building and implementing a specific solution, BaraTrust meets you where your business needs support.
            </p>

            <div className="capability-grid">
              <article className="capability-card">
                <span className="capability-num">01</span>
                <h3>Business research and intelligence</h3>
                <p>Investigating your business, competitors, customer experience, local market changes, and overlooked operational issues.</p>
              </article>
              <article className="capability-card">
                <span className="capability-num">02</span>
                <h3>Business Pulse ($99/month)</h3>
                <p>Ongoing human-reviewed monitoring with one written monthly report and timely alerts when something important can’t wait.</p>
              </article>
              <article className="capability-card">
                <span className="capability-num">03</span>
                <h3>Custom research</h3>
                <p>One-time investigations into competitors, suppliers, local events, market demand, partnerships, or specific business questions.</p>
              </article>
              <article className="capability-card">
                <span className="capability-num">04</span>
                <h3>Website development and improvement</h3>
                <p>Clearer messaging, mobile-friendly fixes, new pages, local visibility improvements, and smoother booking or inquiry paths.</p>
              </article>
              <article className="capability-card">
                <span className="capability-num">05</span>
                <h3>Database, CRM and automation implementation</h3>
                <p>Organized spreadsheets, databases, CRM workflows, and practical business process automation without unnecessary software bloat.</p>
              </article>
              <article className="capability-card">
                <span className="capability-num">06</span>
                <h3>Interactive customer engagement</h3>
                <p>Branded interactive promotions, loyalty enrollment experiences, and measurable customer visits built through BaraTrust Bridge — campaigns starting at $499.</p>
              </article>
            </div>

            <div className="starter-note" style={{ marginTop: "28px" }}>
              <strong>Individual projects welcome — no subscription required</strong>
              <span>
                Purchasing Business Pulse is not required to commission individual research or implementation projects. We agree on scope and pricing in writing before any work begins.
              </span>
            </div>

            <div className="cta-row" style={{ marginTop: "24px" }}>
              <Link href="/contact" className="btn primary">
                Let’s Talk About Your Project
              </Link>
              <BookingLink surface="intake_section" className="btn secondary">
                Book a Free 15-Minute Conversation
              </BookingLink>
            </div>
          </div>
        </section>

        {/* 4. BARATRUST BRIDGE — INTERACTIVE CUSTOMER ENGAGEMENT */}
        <section id="bridge" className="section alt">
          <div className="wrap who-grid">
            <div>
              <p className="eyebrow">BaraTrust Bridge</p>
              <h2>Turn online attention into real-world customers.</h2>
              <p className="bridge-subhead">
                Have a slow Wednesday? Empty tables? Unused appointment slots? Customers who visit once and never return?
              </p>
              <p>
                BaraTrust Bridge creates interactive experiences designed to bring customers through your doors, encourage repeat visits and help you understand what your promotions actually accomplish.
              </p>
              <p>
                <strong>Find the opportunity. Build the bridge. Measure the results.</strong> Campaigns starting at $499. Includes campaign planning, a branded interactive experience, reward configuration, redemption setup and a campaign performance review. No Business Pulse subscription required.
              </p>

              <div className="cta-row" style={{ marginTop: "24px" }}>
                <Link href="/bridge/demo" className="btn primary">
                  Try the Interactive Demo
                </Link>
                <Link href="/bridge" className="btn secondary">
                  Explore BaraTrust Bridge
                </Link>
              </div>
              <p className="micro">
                Fictional merchant preview: Lantern Lane Arcade &amp; Kitchen · No login or personal form fields · Merchant-funded rewards, advertising, specialized integrations and third-party costs may be additional; your complete scope and pricing are agreed upon before work begins ·{" "}
                <Link
                  href="/contact?interest=bridge"
                  onClick={() =>
                    trackBridgeAnalyticsEvent("bridge_contact_cta_clicked", "bridge_section")
                  }
                  className="hero-inline-link"
                >
                  Let’s Build Your Bridge
                </Link>
                .
              </p>
            </div>

            <MysteryLanternPreviewCard
              ctaLabel="Try the Interactive Demo"
              href="/bridge/demo"
              idPrefix="home-bridge-lantern"
            />
          </div>
        </section>

        {/* 5. FOUR PILLARS */}
        <section id="services" className="section">
          <div className="wrap">
            <p className="eyebrow">PROTECT • IMPROVE • GROW • SAVE</p>
            <h2>Four ways we look out for your business.</h2>
            <p className="section-intro">
              We look inside and outside your business for issues worth catching, improvements worth making, opportunities worth exploring, and expenses worth questioning.
            </p>

            <div className="service-grid">
              <article className="service-card">
                <span className="number">01</span>
                <h3>Protect</h3>
                <p>Catch problems before they cost you customers.</p>
                <ul>
                  <li>Incorrect business information or out-of-sync hours across public listings</li>
                  <li>Reputation concerns and customer review patterns</li>
                  <li>Competitor changes and broken customer contact paths</li>
                </ul>
              </article>

              <article className="service-card">
                <span className="number">02</span>
                <h3>Improve</h3>
                <p>Make what’s already working work better.</p>
                <ul>
                  <li>Customer experience across your website, menus, and mobile pages</li>
                  <li>Ordering, booking, and clearer ways for customers to reach you</li>
                  <li>Follow-ups on calls and quotes, plus everyday business operations</li>
                </ul>
              </article>

              <article className="service-card">
                <span className="number">03</span>
                <h3>Grow</h3>
                <p>Find new opportunities to make money.</p>
                <ul>
                  <li>Local events, vendor booths, and neighborhood partnerships</li>
                  <li>Underserved customers and potential new revenue streams</li>
                  <li>Competitor gaps and local demand worth evaluating</li>
                </ul>
              </article>

              <article className="service-card">
                <span className="number">04</span>
                <h3>Save</h3>
                <p>Stop spending more than you need to.</p>
                <ul>
                  <li>Supplier value and side-by-side vendor comparisons</li>
                  <li>Recurring expenses, software overlap, and unnecessary subscriptions</li>
                  <li>Overlooked alternatives — and honest “no change recommended” calls when your current setup makes sense</li>
                </ul>
              </article>
            </div>

            <div className="starter-note" style={{ marginTop: "32px" }}>
              <strong>We find it. You decide. We can help.</strong>
              <span>
                Across all four pillars, you always stay in control — act in-house, work with someone you already trust, or ask BaraTrust to scope and implement the solution separately before any work begins.
              </span>
            </div>
          </div>
        </section>

        {/* 6. BUSINESS PULSE — $99/MONTH + EMBEDDED SAMPLE REPORT PREVIEW */}
        <section id="pulse" className="section alt">
          <div className="wrap">
            <div className="who-grid">
              <div>
                <p className="eyebrow">Business Pulse — $99/month</p>
                <h2>One written monthly report. Timely alerts when something can’t wait.</h2>
                <p className="section-intro">
                  <strong>Business Pulse ($99/month)</strong> gives you ongoing monitoring and human-reviewed research across your business and local market — with no software dashboard to learn.
                </p>
                <p>
                  <strong>What you receive:</strong> Every month, Todd and Noelah send{" "}
                  <strong>one written monthly report</strong> with evidence-backed, prioritized recommendations, clickable source links, and notes on what only you can verify internally — plus{" "}
                  <strong>timely alerts</strong> in between when an important deadline or issue can’t wait.
                </p>
                <p>
                  <strong>You stay in control:</strong> We never invent filler tasks to justify the subscription. Act on any finding yourself for{" "}
                  <strong>$0 extra</strong>, use someone you already trust, or ask BaraTrust to quote and implement it as a separate project. And purchasing Business Pulse is never required to hire BaraTrust for an individual project.
                </p>
                <div className="cta-row" style={{ marginTop: "24px" }}>
                  <PulseCheckoutLink surface="pulse_section" className="btn primary">
                    Start Business Pulse — $99/month
                  </PulseCheckoutLink>
                  <BookingLink surface="pulse_section" className="btn secondary">
                    Book a Free 15-Minute Conversation
                  </BookingLink>
                </div>
                <p className="micro">
                  $99/month · Cancel anytime · Optional implementation quoted separately ·{" "}
                  <Link href="/pricing" className="hero-inline-link">
                    Full Pricing &amp; Details
                  </Link>
                </p>
              </div>

              <aside className="reality-card" style={{ marginTop: 0 }}>
                <p className="card-kicker">
                  Free Automated Website Check vs. Business Pulse ($99/month)
                </p>
                <ul>
                  <li>
                    <strong>Free Website Check ($0 · Automated Scan):</strong> Instant software check of one public link (website, Google Business, or Facebook page) via our Reality Check tool for surface technical and contact signals — <strong>not</strong> a personalized human-researched report.
                  </li>
                  <li>
                    <strong>Business Pulse ($99/month · Human-Researched):</strong> Ongoing research by Todd and Noelah across your listings, competitors, local events, customer experience, and supplier value.
                  </li>
                  <li>
                    <strong>Dependable cadence:</strong> One written monthly report plus timely personal alerts when something urgent comes up — never weekly filler.
                  </li>
                  <li>
                    <strong>Optional implementation &amp; standalone projects:</strong> Handle findings in-house for $0 extra, or request a separate pre-approved quote for implementation or custom research — with or without a subscription.
                  </li>
                </ul>
                <p className="card-bottom">
                  Note: We occasionally prepare a complimentary one-time personalized sample edition selectively by invitation when reviewing a business, while the online Free Website Check is strictly an automated scan.
                </p>
              </aside>
            </div>

            <SampleBusinessPulsePreview theme="landing" />
          </div>
        </section>

        {/* 7. HOW IT WORKS */}
        <section id="how" className="section">
          <div className="wrap">
            <p className="eyebrow">How it works</p>
            <h2>Simple to start. Clear every step. Always your call.</h2>
            <div className="steps">
              <div className="step">
                <span>1</span>
                <h3>Free Website Check ($0)</h3>
                <p>
                  Run an instant automated scan on one public link — no email required.
                </p>
              </div>
              <div className="step">
                <span>2</span>
                <h3>Pulse ($99/mo) or Project</h3>
                <p>
                  Subscribe for ongoing monthly research, or commission an individual research or implementation project directly.
                </p>
              </div>
              <div className="step">
                <span>3</span>
                <h3>Always Your Call</h3>
                <p>
                  Act on findings in-house for $0 extra and skip anything not worth the effort.
                </p>
              </div>
              <div className="step">
                <span>4</span>
                <h3>Build &amp; Measure</h3>
                <p>
                  Agree on scope and price upfront whenever you want BaraTrust to build, implement, and track results.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 8. WHO IT'S FOR (PRESERVED OWNER QUOTE) */}
        <section id="who" className="section alt">
          <div className="wrap who-grid">
            <div>
              <p className="eyebrow">Who it’s for</p>
              <h2>For owners busy running a real business — whether things feel hectic or healthy.</h2>
              <p className="section-intro">
                Restaurants, boutiques, specialty retailers, contractors, trades, local service businesses, makers, and independent teams across Southern Indiana (New Albany, Jeffersonville, Clarksville, Floyd &amp; Clark Counties) and Greater Louisville — as well as independent owners anywhere who want a dependable extra set of eyes.
              </p>
            </div>
            <div className="quote-box">
              <p>
                “I’m busy running the business every day. I just don’t have time to watch every competitor, hunt down opportunities I don’t even know exist, or check whether we’re overpaying vendors.”
              </p>
              <span>That’s who we built BaraTrust for.</span>
            </div>
          </div>
        </section>

        {/* 9. HUMAN-LED JUDGMENT */}
        <section className="section dark">
          <div className="wrap">
            <p className="eyebrow">Human-led judgment</p>
            <h2>Real people and practical judgment — from research through implementation.</h2>
            <p className="section-intro light-copy">
              Small-business owners don’t need software homework or another dashboard login. Todd and Noelah review the evidence behind every recommendation, tell you plainly when leaving things alone is the smarter call, and help build and implement worthwhile solutions when you want a hand.
            </p>
            <p className="light-copy">
              <strong>BaraTrust watches your business so you don’t have to.</strong>
            </p>
            <div className="cta-row" style={{ marginTop: "22px" }}>
              <BookingLink surface="intake_section" className="btn primary">
                Book a Free 15-Minute Conversation
              </BookingLink>
              <Link href="/contact" className="btn secondary">
                Discuss a Project or Opportunity
              </Link>
            </div>
          </div>
        </section>

        {/* 10. FREE WEBSITE CHECK (AUTOMATED REALITY CHECK TOOL) + CAPYBARA DETECTIVE PROMO */}
        <section id="start" className="section start-section">
          <div className="wrap start-grid">
            <div>
              <p className="eyebrow">Free Automated Website Check · Reality Check Tool</p>
              <h2 className="offer-title">Run a Free Website Check</h2>
              <p className="section-intro">
                <strong>Paste your website, Google Business page, or Facebook business page for an instant automated check — 100% free and no email required.</strong>
              </p>
              <ul className="offer-details">
                <li>Whether your website loads securely (HTTPS) and is set up cleanly for phones</li>
                <li>Whether visitors can quickly find how to call, message, or take action</li>
                <li>Whether basic public location, trust signals, and search page details are in place</li>
                <li>Optional “Discuss My Results” follow-up if you want to talk with Todd and Noelah afterward</li>
              </ul>
              <div className="starter-note">
                <strong>Automated Website Check vs. personalized human research:</strong>
                <span>
                  This free tool is an instant automated single-URL scan of surface website or profile signals. It does <strong>not</strong> perform the personalized human research across competitors, third-party listings, local events, or supplier value included in{" "}
                  <strong>Business Pulse ($99/month)</strong> or custom research projects.
                </span>
              </div>
              <p className="micro">
                100% free automated scan · No email required · No credit card · No obligation.
              </p>
            </div>

            <RealityCheckFunnel variant="embedded" />
          </div>

          <div className="wrap">
            <aside className="game-promo-card" aria-label="Capybara Detective interactive challenge">
              <div className="game-promo-body">
                <span className="game-promo-avatar" aria-hidden="true">
                  <svg viewBox="0 0 100 100" width="38" height="38">
                    <ellipse cx="50" cy="64" rx="30" ry="22" fill="#A6754D" stroke="#0F172A" strokeWidth="3.5" />
                    <ellipse cx="28" cy="44" rx="8" ry="10" fill="#8B5A2B" stroke="#0F172A" strokeWidth="3" />
                    <ellipse cx="72" cy="44" rx="8" ry="10" fill="#8B5A2B" stroke="#0F172A" strokeWidth="3" />
                    <path d="M24 46 Q50 22 76 46 Z" fill="#0F172A" />
                    <path d="M16 46 Q50 39 84 46 Q50 51 16 46 Z" fill="#0F766E" stroke="#0F172A" strokeWidth="2.5" />
                    <circle cx="38" cy="58" r="3.8" fill="#0F172A" />
                    <circle cx="62" cy="58" r="3.8" fill="#0F172A" />
                    <ellipse cx="50" cy="70" rx="11" ry="6.5" fill="#5C3A21" />
                    <path d="M44 76 Q50 81 56 76" fill="none" stroke="#0F172A" strokeWidth="2.5" strokeLinecap="round" />
                  </svg>
                </span>
                <div className="game-promo-copy">
                  <strong>Think you can spot five hidden business leaks?</strong>
                  <span>Play our free 60-second Capybara Detective challenge.</span>
                </div>
              </div>
              <a className="game-promo-cta" href="/game">
                Play the Game &rarr;
              </a>
            </aside>
          </div>
        </section>
      </main>

      <footer>
        <div className="wrap footer-wrap">
          <div>
            <strong>BaraTrust</strong>
            <p>
              BaraTrust watches your business so you don’t have to. Protect • Improve • Grow • Save.
            </p>
            <p style={{ fontSize: "0.84rem", opacity: 0.85, marginTop: "6px" }}>
              Serving local business owners across Southern Indiana (New Albany, Jeffersonville, Clarksville) and Greater Louisville, KY.
            </p>
          </div>
          <div className="footer-links">
            <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
              <Link href="/pricing">Business Pulse ($99/mo)</Link>
              <Link href="/bridge">BaraTrust Bridge</Link>
              <Link href="/bridge/demo">Bridge Demo</Link>
              <Link
                href="/sample-pulse"
                onClick={() => trackPublicConversionEvent("sample_pulse_viewed", "footer")}
              >
                Sample Report
              </Link>
              <Link href="/reality-check">Free Website Check</Link>
              <a href="/game">Capybara Detective</a>
              <BookingLink surface="footer">Book a Free 15-Minute Conversation</BookingLink>
              <Link href="/contact">Contact</Link>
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
