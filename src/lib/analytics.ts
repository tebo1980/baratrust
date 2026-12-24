import { z } from 'zod';

export const ALLOWED_PUBLIC_ANALYTICS_EVENTS = [
  'reality_check_started',
  'reality_check_completed',
  'discuss_results_submitted',
  'booking_link_clicked',
  'sample_pulse_viewed',
  'pulse_checkout_clicked',
  'bridge_landing_viewed',
  'bridge_demo_started',
  'bridge_reward_revealed',
  'bridge_demo_completed',
  'bridge_merchant_demo_viewed',
  'bridge_interest_cta_clicked',
  'bridge_inquiry_submitted',
  'bridge_contact_cta_clicked',
] as const;

export type PublicAnalyticsEventName = (typeof ALLOWED_PUBLIC_ANALYTICS_EVENTS)[number];

export const ALLOWED_PUBLIC_ANALYTICS_SURFACES = [
  'hero',
  'nav',
  'pulse_section',
  'intake_section',
  'post_scan',
  'pricing_page',
  'reality_check_page',
  'sample_pulse_page',
  'thank_you_page',
  'questionnaire_page',
  'trade_page',
  'contact_page',
  'bridge_section',
  'bridge_page',
  'bridge_demo',
  'bridge_demo_verify',
  'footer',
] as const;

export type PublicAnalyticsSurface = (typeof ALLOWED_PUBLIC_ANALYTICS_SURFACES)[number];

/**
 * Strict `.strict()` schema rejects any unexpected keys (such as email, phone, name, url, notes)
 * so personal contact information can never enter public analytics payloads.
 */
export const PublicAnalyticsEventSchema = z
  .object({
    eventName: z.enum(ALLOWED_PUBLIC_ANALYTICS_EVENTS),
    surface: z.enum(ALLOWED_PUBLIC_ANALYTICS_SURFACES),
  })
  .strict();

export interface SafeAnalyticsPayload {
  eventName: PublicAnalyticsEventName;
  surface: PublicAnalyticsSurface;
}

/**
 * Validates and returns a strictly non-PII analytics payload, or null if invalid.
 */
export function buildSafeAnalyticsPayload(input: unknown): SafeAnalyticsPayload | null {
  const parsed = PublicAnalyticsEventSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    __baratrustLocalAnalyticsLog?: SafeAnalyticsPayload[];
  }
}

/**
 * Returns true only when running on live production hosts in a non-automated browser.
 * Prevents local development, preview hosts, and Playwright QA from sending external
 * analytics or polluting production metrics.
 */
export function isLiveProductionAnalyticsHost(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const host = window.location.hostname.toLowerCase();
    const isProdHost = host === 'www.baratrust.com' || host === 'baratrust.com';
    const isAutomated = Boolean(window.navigator?.webdriver);
    return isProdHost && !isAutomated;
  } catch {
    return false;
  }
}

/**
 * Tracks a public conversion action via GA4 (if loaded) and BaraTrust's non-PII
 * first-party conversion counter. Never transmits email, name, phone, or business URLs.
 */
export function trackPublicConversionEvent(
  eventName: PublicAnalyticsEventName,
  surface: PublicAnalyticsSurface
): void {
  const safe = buildSafeAnalyticsPayload({ eventName, surface });
  if (!safe || typeof window === 'undefined') return;

  try {
    if (typeof window.gtag === 'function') {
      window.gtag('event', safe.eventName, {
        event_category: 'baratrust_acquisition_v1',
        surface: safe.surface,
      });
    }
  } catch {
    // Non-blocking
  }

  try {
    void fetch('/api/conversion-event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(safe),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Non-blocking
  }
}

export type BridgeAnalyticsEventName =
  | 'bridge_landing_viewed'
  | 'bridge_demo_started'
  | 'bridge_reward_revealed'
  | 'bridge_demo_completed'
  | 'bridge_merchant_demo_viewed'
  | 'bridge_interest_cta_clicked'
  | 'bridge_inquiry_submitted'
  | 'bridge_contact_cta_clicked';

export type BridgeAnalyticsSurface =
  | 'hero'
  | 'bridge_section'
  | 'bridge_page'
  | 'bridge_demo'
  | 'bridge_demo_verify'
  | 'contact_page'
  | 'nav'
  | 'footer'
  | 'pricing_page';

const bridgeEventDedupeSet = new Set<string>();

export function resetBridgeAnalyticsDedupeForTests(): void {
  bridgeEventDedupeSet.clear();
}

/**
 * QA-safe Bridge analytics tracker. Always validates strictly non-PII payloads, deduplicates
 * when a `dedupeKey` is supplied to prevent double counting, and records locally in memory
 * for QA verification; only transmits to GA4 / first-party non-PII counters on live
 * production hosts in real visitor browsers. Never requires a database for `/bridge/demo`.
 */
export function trackBridgeAnalyticsEvent(
  eventName: BridgeAnalyticsEventName,
  surface: BridgeAnalyticsSurface,
  options?: { dedupeKey?: string }
): SafeAnalyticsPayload | null {
  const safe = buildSafeAnalyticsPayload({ eventName, surface });
  if (!safe || typeof window === 'undefined') return null;

  if (options?.dedupeKey) {
    const compositeKey = `${safe.eventName}::${options.dedupeKey}`;
    if (bridgeEventDedupeSet.has(compositeKey)) {
      return null;
    }
    bridgeEventDedupeSet.add(compositeKey);
  }

  try {
    if (!Array.isArray(window.__baratrustLocalAnalyticsLog)) {
      window.__baratrustLocalAnalyticsLog = [];
    }
    window.__baratrustLocalAnalyticsLog.push(safe);
  } catch {
    // Non-blocking
  }

  if (!isLiveProductionAnalyticsHost()) {
    return safe;
  }

  trackPublicConversionEvent(safe.eventName, safe.surface);
  return safe;
}
