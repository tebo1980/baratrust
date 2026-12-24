import type { BridgeMerchantCampaignConfig } from '@/lib/bridge/campaign-config';

export type BridgeExperiencePhase = 'idle' | 'activating' | 'revealed';

/**
 * Lightweight pluggable experience presentation contract.
 *
 * Strictly separates entertainment presentation from:
 * - Campaign eligibility & scheduling
 * - Reward inventory & caps
 * - Server issuance & code generation
 * - Merchant redemption & transaction accounting
 * - Analytics & intelligence
 */
export interface BridgeExperienceTemplateProps {
  config: BridgeMerchantCampaignConfig;
  phase: BridgeExperiencePhase;
  reducedMotion: boolean;
  audioEnabled: boolean;
  onToggleAudio: () => void;
  onActivateAnimated: () => void;
  onActivateInstant: () => void;
}
