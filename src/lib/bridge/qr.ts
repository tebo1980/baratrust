import QRCode from 'qrcode';

/**
 * BaraTrust Bridge — Local QR Generation & Payload Discrimination (Phase 3C)
 *
 * Strictly local generation via `qrcode` — ZERO external QR APIs.
 *
 * Clearly separates THREE distinct QR payload types so they can NEVER be confused:
 * 1. TYPE A — Campaign Entry QR: `https://<origin>/play/<merchantSlug>/<campaignSlug>`
 *    Static merchant URL for flyers, table tents, receipts, posters, and social graphics.
 * 2. TYPE B — Individual Production Reward QR: `BTR:<publicReference>`
 *    Opaque CSPRNG server-verifiable reference. Contains ZERO customer PII, ZERO financial
 *    data, and ZERO privileged merchant credentials.
 * 3. PUBLIC SALES DEMO QR: `https://<origin>/bridge/demo/verify/<demoReference>`
 *    Fictional showcase QR that opens the clearly labeled demonstration verification view.
 *    NEVER accepted by real merchant redemption endpoints!
 */

export const REWARD_QR_PREFIX = 'BTR:';
export const PUBLIC_DEMO_REF_PREFIX = 'BTDEMO-';

export type ParsedQrPayload =
  | { kind: 'merchant_reward'; publicReference: string }
  | { kind: 'manual_code'; manualCode: string }
  | { kind: 'public_demo'; demoReference: string }
  | { kind: 'campaign_entry'; url: string }
  | { kind: 'unknown'; raw: string };

export function buildCampaignEntryUrl(
  origin: string,
  merchantSlug: string,
  campaignSlug?: string
): string {
  const cleanOrigin = origin.replace(/\/$/, '');
  if (campaignSlug) {
    return `${cleanOrigin}/play/${encodeURIComponent(merchantSlug)}/${encodeURIComponent(campaignSlug)}`;
  }
  return `${cleanOrigin}/play/${encodeURIComponent(merchantSlug)}`;
}

export function buildIndividualRewardQrPayload(publicReference: string): string {
  return `${REWARD_QR_PREFIX}${publicReference.trim()}`;
}

export function buildPublicDemoVerifyUrl(origin: string, demoReference: string): string {
  const cleanOrigin = origin.replace(/\/$/, '');
  return `${cleanOrigin}/bridge/demo/verify/${encodeURIComponent(demoReference)}`;
}

/**
 * Parses a scanned QR string or manually typed cashier entry into a discriminated payload.
 * Guarantees campaign-entry QRs and public sales-demo QRs are explicitly rejected by
 * real merchant redemption flows with clear guidance.
 */
export function parseBridgeScannedInput(rawInput: string): ParsedQrPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) return { kind: 'unknown', raw: rawInput };

  // 1. Production opaque reward QR payload: BTR:<publicReference>
  if (trimmed.startsWith(REWARD_QR_PREFIX)) {
    const ref = trimmed.slice(REWARD_QR_PREFIX.length).trim();
    if (/^bt_r_[A-Za-z0-9_-]{12,64}$/.test(ref)) {
      return { kind: 'merchant_reward', publicReference: ref };
    }
  }

  // 2. Direct opaque reference pasted without prefix
  if (/^bt_r_[A-Za-z0-9_-]{12,64}$/.test(trimmed)) {
    return { kind: 'merchant_reward', publicReference: trimmed };
  }

  // 3. URL payloads — distinguish merchant redeem URL, demo verify URL, and campaign entry URL
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname.startsWith('/bridge/demo/verify/')) {
        const ref = decodeURIComponent(parsed.pathname.replace('/bridge/demo/verify/', '')).trim();
        return { kind: 'public_demo', demoReference: ref || 'DEMO' };
      }
      if (parsed.pathname.startsWith('/play/')) {
        return { kind: 'campaign_entry', url: trimmed };
      }
      const refParam = parsed.searchParams.get('ref')?.trim();
      if (refParam && /^bt_r_[A-Za-z0-9_-]{12,64}$/.test(refParam)) {
        return { kind: 'merchant_reward', publicReference: refParam };
      }
    } catch {
      // Fall through to code patterns
    }
  }

  const upper = trimmed.toUpperCase();

  // 4. Public sales demonstration codes (always rejected on real merchant scanner!)
  if (upper.startsWith(PUBLIC_DEMO_REF_PREFIX) || upper.endsWith('-DEMO')) {
    return { kind: 'public_demo', demoReference: upper };
  }

  // 5. Production manual fallback code: PREFIX-XXXX-XXXX (Crockford Base32)
  if (/^[A-Z0-9]{2,10}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/.test(upper)) {
    return { kind: 'manual_code', manualCode: upper };
  }

  return { kind: 'unknown', raw: trimmed };
}

/**
 * Generates a high-contrast, scannable local PNG Data URL with generous quiet zone (`margin: 4`).
 * Uses pure `#000000` on `#FFFFFF` at 360px for crisp smartphone screen-to-camera recognition.
 * Works identically on server (Node.js) and client browsers — zero external requests.
 */
export async function generateLocalQrDataUrl(
  payload: string,
  options?: { width?: number; darkColor?: string; lightColor?: string }
): Promise<string> {
  return QRCode.toDataURL(payload, {
    errorCorrectionLevel: 'M',
    margin: 4,
    width: options?.width ?? 360,
    color: {
      dark: options?.darkColor ?? '#000000',
      light: options?.lightColor ?? '#FFFFFF',
    },
  });
}

/**
 * Generates a crisp local SVG string (ideal for print-ready Campaign Entry QR flyers/table tents).
 */
export async function generateLocalQrSvg(
  payload: string,
  options?: { width?: number; darkColor?: string; lightColor?: string }
): Promise<string> {
  return QRCode.toString(payload, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 4,
    width: options?.width ?? 360,
    color: {
      dark: options?.darkColor ?? '#0F172A',
      light: options?.lightColor ?? '#FFFFFF',
    },
  });
}

/**
 * Generates a local PNG Buffer (Node.js server / asset script only).
 */
export async function generateLocalQrPngBuffer(
  payload: string,
  options?: { width?: number }
): Promise<Buffer> {
  return QRCode.toBuffer(payload, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 4,
    width: options?.width ?? 360,
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });
}
