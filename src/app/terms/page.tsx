import type { Metadata } from 'next'
import Link from 'next/link'
import { EmailLink, PhoneLink, SmsLink } from '@/components/ContactLinks'

export const metadata: Metadata = {
  title: 'Terms of Service & Privacy Notice — BaraTrust',
  description:
    'Plain-English BaraTrust client service terms and privacy notice covering Business Pulse, the free automated Reality Check, voluntary inquiries, and the fictional BaraTrust Bridge demonstration.',
  alternates: {
    canonical: 'https://www.baratrust.com/terms',
  },
  robots: 'noindex, nofollow',
}

export default function TermsPage() {
  return (
    <div className="min-h-screen bg-[#050810] text-slate-200 font-sans selection:bg-amber-500/30">
      {/* Header */}
      <header className="border-b border-slate-800/80 bg-[#080F1A]/90 backdrop-blur-md sticky top-0 z-30">
        <div className="max-w-5xl mx-auto px-6 h-20 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-3 group">
            <div className="w-9 h-9 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center">
              <span className="text-amber-400 font-bold text-lg font-serif">B</span>
            </div>
            <span className="text-xl font-bold tracking-tight text-white font-serif">
              Bara<span className="text-amber-400">Trust</span>
            </span>
          </Link>
          <Link href="/" className="text-sm text-slate-400 hover:text-slate-200 transition-colors">
            &#8592; Back to BaraTrust.com
          </Link>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-6 py-12 md:py-16 space-y-12">
        <div className="space-y-4 border-b border-slate-800 pb-8">
          <span className="text-xs font-mono font-bold uppercase tracking-wider text-amber-400">
            Legal · Client Service Terms &amp; Privacy Notice
          </span>
          <h1 className="text-3xl md:text-5xl font-bold text-white font-serif">
            BaraTrust Terms of Service
          </h1>
          <p className="text-slate-300 text-base leading-relaxed">
            We believe in plain English, no surprises, and no fine print designed to confuse you. These terms govern the free automated BaraTrust Business Reality Check, the public BaraTrust Bridge demonstration, and any Business Pulse recurring intelligence, scoped project, or BaraTrust Bridge campaign you choose to do with us.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-4 text-xs font-mono text-slate-400">
            <div>
              <strong className="block text-slate-200">Effective Date</strong>
              January 1, 2026
            </div>
            <div>
              <strong className="block text-slate-200">Governing Law</strong>
              State of Indiana
            </div>
            <div>
              <strong className="block text-slate-200">Contact</strong>
              <EmailLink />
            </div>
            <div>
              <strong className="block text-slate-200">Phone</strong>
              <PhoneLink />
            </div>
          </div>
        </div>

        <div className="space-y-8 text-sm text-slate-300 leading-relaxed">
          <section className="bg-[#0A101E] border border-slate-800 rounded-2xl p-6 md:p-8 space-y-3">
            <span className="text-xs font-mono text-amber-400 font-bold">01</span>
            <h2 className="text-xl font-bold text-white font-serif">The Free Automated Reality Check vs. Selective Sample Reports</h2>
            <p>
              The self-serve BaraTrust Reality Check on our website is an automated software scan of a single public business link, provided free of charge with no credit card required and no obligation. It checks surface technical and contact signals and is distinct from a custom human-researched report.
            </p>
            <p>
              Automated snapshots can be accessed via a private, unguessable share link. Separately, BaraTrust may occasionally prepare a complimentary one-time personalized sample report selectively by invitation when reviewing a business; selective sample invitations are discretionary and carry no purchase obligation.
            </p>
          </section>

          <section className="bg-[#0A101E] border border-slate-800 rounded-2xl p-6 md:p-8 space-y-3">
            <span className="text-xs font-mono text-amber-400 font-bold">02</span>
            <h2 className="text-xl font-bold text-white font-serif">Business Pulse ($99/Month), BaraTrust Bridge &amp; Optional Flat-Fee Projects</h2>
            <p>
              Business Pulse ($99/month) includes one written human-researched Monthly Business Pulse report each month across Protect, Improve, Grow, and Save, plus brief personal heads-ups in between if we spot something time-sensitive. Members may implement any recommendation in-house at no extra cost, and may cancel anytime prior to the next monthly billing cycle.
            </p>
            <p>
              Hands-on implementation services — including custom research, website development and improvement, database/CRM and business process automation, and upcoming BaraTrust Bridge interactive promotional campaigns (planned campaign pricing starting at $499; merchant campaigns coming soon) — are not included in the $99/month subscription. Purchasing Business Pulse is not required to commission individual research, implementation, or future BaraTrust Bridge campaigns. Merchant-funded rewards, advertising, specialized integrations, and third-party costs may be additional; in all cases, your complete scope and pricing are agreed upon in writing before work begins. Referral or partner compensation never drives our recommendations and is disclosed when relevant.
            </p>
          </section>

          <section className="bg-[#0A101E] border border-slate-800 rounded-2xl p-6 md:p-8 space-y-3">
            <span className="text-xs font-mono text-amber-400 font-bold">03</span>
            <h2 className="text-xl font-bold text-white font-serif">What You Own</h2>
            <p>
              BaraTrust will never hold your website, your Google Business Profile, your domain name, or your customer data hostage. You retain full ownership of:
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-slate-300">
              <li>Your domain name and all domain registrations</li>
              <li>All website content, photos, logos, SOPs, and brand assets created or provided for your business upon payment of any agreed project balance</li>
              <li>Your Google Business Profile, social accounts, and customer reviews</li>
              <li>Your customer lists, contact data, and business records</li>
            </ul>
          </section>

          <section className="bg-[#0A101E] border border-slate-800 rounded-2xl p-6 md:p-8 space-y-4">
            <span className="text-xs font-mono text-amber-400 font-bold">04</span>
            <h2 id="privacy" className="text-xl font-bold text-white font-serif scroll-mt-28">Privacy &amp; Respect for Your Information</h2>

            <div className="space-y-2">
              <h3 className="text-base font-bold text-white">Voluntary Consultation Inquiries &amp; Website Forms</h3>
              <p>
                Information you voluntarily submit through our contact form (name, email address, optional business name and website, service category, and message), the optional Reality Check &ldquo;Discuss My Results&rdquo; follow-up, or the optional owner questionnaire is stored in our application database (Neon PostgreSQL) and used so Todd and Noelah can review your request and follow up personally. We do not sell, rent, or trade your submitted contact details or operational notes to third-party marketers. Please avoid submitting passwords, Social Security numbers, or payment card numbers in general inquiry messages.
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-bold text-white">Fictional Public BaraTrust Bridge Demonstration (/bridge/demo)</h3>
              <p>
                The public BaraTrust Bridge demonstration (<em>Lantern Lane Arcade &amp; Kitchen — The Wednesday Mystery</em>) is a self-contained fictional showcase. It does not request personal information, login credentials, payment details, or real loyalty enrollment, and it does not write personal demo inputs to a database. Standard web hosting logs and the non-personal website analytics described below still apply when browsing public pages, including <code>/bridge</code> and <code>/bridge/demo</code>.
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-bold text-white">Future Live Merchant Campaigns</h3>
              <p>
                When a business commissions a live BaraTrust Bridge campaign, any customer-facing data collection, optional loyalty opt-in, redemption verification, retention practices, and privacy or promotional disclosures are scoped and documented separately for that merchant&apos;s specific campaign before launch.
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-bold text-white">Website Analytics, Cookies, Browser Storage &amp; Abuse Protection</h3>
              <ul className="list-disc pl-5 space-y-1.5 text-slate-300">
                <li>
                  <strong className="text-slate-100">Google Analytics 4:</strong> Public website pages load Google Analytics 4 (measurement ID <code>G-YWB4NTYLR8</code>) to understand aggregate page traffic and site usage, which may set analytics cookies according to Google&apos;s practices.
                </li>
                <li>
                  <strong className="text-slate-100">Non-Personal Event Counters:</strong> Certain public actions (such as Free Website Check runs, sample report views, booking or checkout link clicks, and on live production hosts, BaraTrust Bridge page and demo interaction milestones) record aggregate event names and page-surface labels only — personal fields such as email, name, phone, or business URLs are excluded.
                </li>
                <li>
                  <strong className="text-slate-100">Browser Storage &amp; Functional Cookies:</strong> We store your Day/Night preference in browser <code>localStorage</code> (<code>baratrust-theme</code>), temporarily remember your recent Free Website Check token in <code>sessionStorage</code> (<code>baratrust_last_scan_token</code>), and preserve your fictional public Bridge demonstration pass and five-minute cooldown locally in <code>localStorage</code> (<code>bt_public_bridge_demo_v3c</code> — containing zero personal information and never written to a database). If you voluntarily submit a Reality Check follow-up request, a signed <code>HttpOnly</code> cookie (<code>bt_rc_claim</code>, up to 30 days) lets your browser access the optional owner questionnaire for that scan. Client or operator sign-in routes use Clerk authentication cookies.
                </li>
                <li>
                  <strong className="text-slate-100">Rate Limiting:</strong> Public submission endpoints enforce abuse rate limits using salted HMAC-SHA256 hashed buckets rather than storing raw visitor IP addresses in the rate-limit table.
                </li>
              </ul>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-bold text-white">Operational Service Providers &amp; Record Requests</h3>
              <p>
                To run this website and respond to requests, BaraTrust relies on third-party infrastructure and service providers including Vercel (website hosting and standard server logs), Neon (PostgreSQL database), Stripe (Business Pulse subscription checkout and billing — BaraTrust does not store payment card numbers), Google Calendar (optional external 15-minute call scheduling), Clerk (account authentication for portal routes), Google Analytics (site traffic measurement), and configured email delivery providers (SMTP / Resend) for internal alerts and requested follow-ups.
              </p>
              <p>
                BaraTrust does not currently run automated deletion schedules for stored consultation inquiries or business records. If you would like to update or request removal of an inquiry you submitted, please email <EmailLink />.
              </p>
            </div>
          </section>

          <section className="bg-[#0A101E] border border-slate-800 rounded-2xl p-6 md:p-8 space-y-3">
            <span className="text-xs font-mono text-amber-400 font-bold">05</span>
            <h2 className="text-xl font-bold text-white font-serif">Governing Law &amp; Direct Resolution</h2>
            <p>
              We believe any questions or disagreements should be resolved through an honest, direct conversation. You can reach Todd and Noelah directly at <PhoneLink />, <SmsLink />, or <EmailLink />. These terms are governed by the laws of the State of Indiana.
            </p>
          </section>
        </div>
      </main>

      <footer className="border-t border-slate-800/80 py-10 bg-[#04070D]">
        <div className="max-w-5xl mx-auto px-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-400 font-mono">
          <p>© 2026 BaraTrust · New Albany, Indiana · BaraTrust watches your business so you don&apos;t have to.</p>
          <Link href="/" className="hover:text-amber-400 transition-colors">&#8592; Back to BaraTrust.com</Link>
        </div>
      </footer>
    </div>
  )
}
