"use client";

import Link from "next/link";
import { useState, useEffect } from "react";
import RealityCheckFunnel from "@/components/RealityCheckFunnel";
import { BookingLink, PulseCheckoutLink } from "@/components/ContactLinks";
import { SampleBusinessPulsePreview } from "@/components/SampleBusinessPulse";
import { trackPublicConversionEvent } from "@/lib/analytics";
import "./landing.css";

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
            <a href="#services">What we watch</a>
            <a href="#pulse">Business Pulse · $99/mo</a>
            <Link
              href="/sample-pulse"
              onClick={() => trackPublicConversionEvent("sample_pulse_viewed", "nav")}
            >
              Sample Report
            </Link>
            <a href="#how">How it works</a>
            <Link href="/contact">Contact</Link>
            <a
              className="nav-cta"
              href="#reality-check-form"
              onClick={handleJumpToWebsiteCheck}
            >
              Free Reality Check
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
      </header>

      <main id="top">
        {/* 1. HERO + SUPPORTING CARD */}
        <section className="hero">
          <div className="wrap hero-grid">
            <div>
              <p className="eyebrow">
                BUSINESS RESEARCH &amp; IMPROVEMENT FOR SMALL BUSINESSES
              </p>
              <h1>What is your business missing?</h1>
              <p className="hero-copy">
                Every business could use an extra set of eyes.
              </p>
              <p className="section-intro" style={{ marginTop: "10px" }}>
                We research your business, monitor your competitors, look for new revenue opportunities, spot overlooked problems and find ways to save you money.
              </p>
              <div className="hero-proof-block">
                <p className="hero-tagline">
                  BaraTrust watches your business so you don’t have to.
                </p>
                <p className="hero-trust-line">
                  Real people. Real research. Practical recommendations.
                </p>
                <p className="hero-pricing-line">
                  <strong>Business Pulse — $99/month.</strong> A written monthly report and timely alerts when something can’t wait.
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
                <a
                  className="btn secondary"
                  href="#reality-check-form"
                  onClick={handleJumpToWebsiteCheck}
                >
                  Run a Free Website Check
                </a>
              </div>
              <p className="micro">
                Sample report uses a fictional illustrative business. Free Website Check ($0, no email): automated single-link Reality Check for your website, Google Business, or Facebook page — not personalized human research. Prefer to talk first?{" "}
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

        {/* 2. TRUST & HUMAN INVOLVEMENT STRIP */}
        <section className="proof-strip">
          <div className="wrap proof-grid">
            <div>
              <strong>Real people, not another software login</strong>
              <span>
                Technology helps us gather information faster, while Todd and Noelah apply human review and judgment to deliver practical, evidence-backed recommendations in plain English.
              </span>
            </div>
            <div>
              <strong>Honest advice — even when no change is needed</strong>
              <span>
                We are not a marketing or web agency looking for excuses to bill projects. When something is working fine or a switch isn’t worth the disruption, we say so.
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

        {/* 3. FOUR PILLARS + OPTIONAL IMPLEMENTATION POSITIONING */}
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
                Our job is to find opportunities and problems worth your attention. You can act on our recommendations yourself, work with someone you already trust, or ask BaraTrust to help. Any additional work is quoted separately and approved by you before we begin.
              </span>
            </div>
          </div>
        </section>

        {/* 4. BUSINESS PULSE — $99/MONTH + EMBEDDED SAMPLE REPORT PREVIEW */}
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
                  <strong>Restraint and clear pricing:</strong> We never manufacture unnecessary recommendations simply to justify the subscription. You can act on anything yourself for{" "}
                  <strong>$0 extra</strong>, and any optional hands-on implementation is quoted separately and approved by you before we begin.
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
                  $99/month · Cancel anytime · No unapproved project charges ·{" "}
                  <Link href="/pricing" className="hero-inline-link">
                    Full Pricing &amp; Details
                  </Link>
                </p>
              </div>

              <aside className="reality-card" style={{ marginTop: 0 }}>
                <p className="card-kicker">
                  Free Automated Reality Check vs. Business Pulse ($99/month)
                </p>
                <ul>
                  <li>
                    <strong>Free Reality Check ($0 · Automated Scan):</strong> An instant software check of one public link (website, Google Business, or Facebook page) for surface technical and contact signals. It is <strong>not</strong> a personalized human-researched report.
                  </li>
                  <li>
                    <strong>Business Pulse ($99/month · Human-Researched):</strong> Ongoing research by Todd and Noelah across your listings, competitors, local events, customer experience, and supplier value.
                  </li>
                  <li>
                    <strong>Dependable cadence:</strong> One written monthly report plus timely personal alerts when something urgent comes up — never weekly filler.
                  </li>
                  <li>
                    <strong>Optional implementation:</strong> Act in-house for $0 extra, or request a separate flat-fee quote before any additional work begins.
                  </li>
                </ul>
                <p className="card-bottom">
                  Note: We occasionally prepare a complimentary one-time personalized sample edition selectively by invitation when reviewing a business, while the online Reality Check is strictly an automated scan.
                </p>
              </aside>
            </div>

            <SampleBusinessPulsePreview theme="landing" />
          </div>
        </section>

        {/* 5. HOW IT WORKS */}
        <section id="how" className="section">
          <div className="wrap">
            <p className="eyebrow">How it works</p>
            <h2>Simple to start. Clear every month. Always your call.</h2>
            <div className="steps">
              <div className="step">
                <span>1</span>
                <h3>Free Reality Check ($0)</h3>
                <p>
                  Run an instant automated check on one public website, Google Business, or Facebook link — no email required.
                </p>
              </div>
              <div className="step">
                <span>2</span>
                <h3>Business Pulse ($99/mo)</h3>
                <p>
                  Receive one written monthly report from Todd and Noelah with evidence-backed recommendations, plus timely alerts when something can’t wait.
                </p>
              </div>
              <div className="step">
                <span>3</span>
                <h3>You Decide What Matters</h3>
                <p>
                  Act on recommendations yourself or with someone you already trust for $0 extra — and skip anything not worth the effort.
                </p>
              </div>
              <div className="step">
                <span>4</span>
                <h3>Optional Implementation</h3>
                <p>
                  If you want BaraTrust to help implement a change or coordinate a specialist, we quote it separately for your approval before we start.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 6. WHO IT'S FOR (PRESERVED OWNER QUOTE) */}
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

        {/* 7. HUMAN-LED JUDGMENT */}
        <section className="section dark">
          <div className="wrap">
            <p className="eyebrow">Human-led judgment</p>
            <h2>Real people and practical judgment — not another tool on your to-do list.</h2>
            <p className="section-intro light-copy">
              Small-business owners don’t need software homework, corporate jargon, or generic checklists. Technology helps us gather and organize public information faster, while Todd and Noelah apply human review and judgment, weigh switching costs and practical trade-offs, and focus on what actually deserves your attention.
            </p>
            <p className="light-copy">
              <strong>BaraTrust watches your business so you don’t have to.</strong> And when the smartest move is to leave things alone, that’s exactly what we’ll tell you.
            </p>
            <div className="cta-row" style={{ marginTop: "22px" }}>
              <BookingLink surface="intake_section" className="btn primary">
                Book a Free 15-Minute Conversation
              </BookingLink>
              <Link
                href="/sample-pulse"
                className="btn secondary"
                onClick={() => trackPublicConversionEvent("sample_pulse_viewed", "intake_section")}
              >
                See a Sample Report
              </Link>
            </div>
          </div>
        </section>

        {/* 8. FREE REALITY CHECK INTAKE */}
        <section id="start" className="section start-section">
          <div className="wrap start-grid">
            <div>
              <p className="eyebrow">Free Reality Check — Automated Single-Link Scan</p>
              <h2 className="offer-title">Run a Free Website Check</h2>
              <p className="section-intro">
                <strong>Paste your website, Google Business page, or Facebook business page for an instant automated Reality Check — 100% free and no email required.</strong>
              </p>
              <ul className="offer-details">
                <li>Whether your website loads securely (HTTPS) and is set up cleanly for phones</li>
                <li>Whether visitors can quickly find how to call, message, or take action</li>
                <li>Whether basic public location, trust signals, and search page details are in place</li>
                <li>Optional “Discuss My Results” follow-up if you want to talk with Todd and Noelah afterward</li>
              </ul>
              <div className="starter-note">
                <strong>Automated scan vs. personalized Business Pulse ($99/month):</strong>
                <span>
                  This free Reality Check is an automated single-URL scan of surface website or profile signals. It does <strong>not</strong> perform the personalized human research across competitors, third-party listings, local events, or supplier value included in{" "}
                  <strong>Business Pulse ($99/month)</strong>.
                </span>
              </div>
              <p className="micro">
                100% free automated Reality Check · No email required · No credit card · No obligation.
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
              <Link
                href="/sample-pulse"
                onClick={() => trackPublicConversionEvent("sample_pulse_viewed", "footer")}
              >
                Sample Report
              </Link>
              <Link href="/reality-check">Free Reality Check</Link>
              <BookingLink surface="footer">Book a Free 15-Minute Conversation</BookingLink>
              <Link href="/contact">Contact</Link>
              <Link href="/terms">Terms</Link>
            </div>
            <a href="mailto:todd@baratrust.com">todd@baratrust.com</a>
            <span>© 2026 BaraTrust</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
