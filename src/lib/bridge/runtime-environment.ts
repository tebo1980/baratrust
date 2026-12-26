import { isBridgeStagingOrPreviewDeployment } from '@/lib/bridge/staging-guard';

/**
 * BaraTrust Bridge — Authoritative Runtime Environment Disclosures & Count Pluralization (Phase 3F.5)
 *
 * Guarantees environment-accurate banners across all Bridge consoles:
 * - `local`: Preserves clear local development / disposable PostgreSQL disclosures.
 * - `staging`: Displays accurate Protected Staging Preview wording (NEVER "Local Isolated Mode"
 *   or "Local Disposable PostgreSQL").
 * - `production`: Never renders development, local, disposable, fictional, or staging terminology.
 */

export type BridgeRuntimeEnvironmentMode = 'local' | 'staging' | 'production';

export interface BridgeRuntimeEnvironmentDescriptor {
  mode: BridgeRuntimeEnvironmentMode;
  dashboardBannerTitle: string;
  dashboardBannerBody: string;
  dashboardBannerTone: 'amber' | 'emerald' | 'neutral';
  dashboardLoadingLabel: string;
  operatorBannerTitle: string;
  operatorBannerBody: string;
  operatorBannerTone: 'amber' | 'emerald' | 'neutral';
  operatorLoadingLabel: string;
  showNonProductionDisclosure: boolean;
}

export function resolveBridgeRuntimeEnvironmentMode(
  env: Record<string, string | undefined> = process.env
): BridgeRuntimeEnvironmentMode {
  if (env.VERCEL_ENV === 'production' || env.BRIDGE_RUNTIME_ENV === 'production') {
    return 'production';
  }
  if (isBridgeStagingOrPreviewDeployment(env)) {
    return 'staging';
  }
  return 'local';
}

export function resolveBridgeRuntimeEnvironment(
  env: Record<string, string | undefined> = process.env
): BridgeRuntimeEnvironmentDescriptor {
  const mode = resolveBridgeRuntimeEnvironmentMode(env);

  if (mode === 'production') {
    return {
      mode: 'production',
      dashboardBannerTitle: 'Verified Campaign Ledger:',
      dashboardBannerBody:
        'All dashboard totals derive live from verified redemption records. Modeled profit and return estimates are clearly separated from recorded register activity.',
      dashboardBannerTone: 'neutral',
      dashboardLoadingLabel: 'Loading verified campaign ledger…',
      operatorBannerTitle: 'Protected Operator Environment:',
      operatorBannerBody:
        'Internal BaraTrust profitability and delivery time tracking are strictly isolated from merchant dashboards.',
      operatorBannerTone: 'neutral',
      operatorLoadingLabel: 'Loading protected operator workspace…',
      showNonProductionDisclosure: false,
    };
  }

  if (mode === 'staging') {
    return {
      mode: 'staging',
      dashboardBannerTitle: 'Protected Staging Preview · Synthetic Pilot Data:',
      dashboardBannerBody:
        'All dashboard totals derive live from the isolated staging database ledger. Modeled profit and ROI estimates are clearly distinguished from verified records.',
      dashboardBannerTone: 'emerald',
      dashboardLoadingLabel: 'Loading verified staging campaign ledger…',
      operatorBannerTitle: 'Protected Staging Operator Environment (Isolated Staging Database):',
      operatorBannerBody:
        'Internal BaraTrust profitability and delivery time tracking are strictly isolated from merchant dashboards and production systems.',
      operatorBannerTone: 'emerald',
      operatorLoadingLabel: 'Loading staging operator workspace…',
      showNonProductionDisclosure: true,
    };
  }

  return {
    mode: 'local',
    dashboardBannerTitle: 'Local Development Mode · Synthetic Test Data:',
    dashboardBannerBody:
      'All dashboard totals derive live from the local disposable PostgreSQL ledger. Modeled profit and ROI estimates are clearly distinguished from verified records.',
    dashboardBannerTone: 'amber',
    dashboardLoadingLabel: 'Loading verified local PostgreSQL campaign ledger…',
    operatorBannerTitle: 'Protected Operator Environment (Local Development · Disposable PostgreSQL):',
    operatorBannerBody:
      'Internal BaraTrust profitability and delivery time tracking are strictly isolated from merchant dashboards.',
    operatorBannerTone: 'amber',
    operatorLoadingLabel: 'Loading local operator workspace…',
    showNonProductionDisclosure: true,
  };
}

/**
 * Formats singular vs plural noun phrases cleanly (e.g., "1 session", "0 sessions", "2 visits").
 */
export function formatPluralCount(
  count: number,
  singular: string,
  plural: string = `${singular}s`
): string {
  return `${count} ${Math.abs(count) === 1 ? singular : plural}`;
}

/**
 * Resolves a merchant-appropriate or neutral manual-code example & placeholder
 * (eliminates hardcoded merchant-specific placeholders like FP-XXXX-XXXX).
 */
export function buildManualCodePlaceholder(codePrefix?: string | null): {
  placeholder: string;
  example: string;
} {
  const cleaned = (codePrefix ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  const prefix = cleaned || 'CODE';
  return {
    placeholder: `${prefix}-XXXX-XXXX`,
    example: `${prefix}-7K9M-4P2W`,
  };
}
