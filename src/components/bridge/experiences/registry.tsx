'use client';

import React from 'react';
import type { BridgeExperienceTemplateKey } from '@/lib/bridge/campaign-config';
import { GuaranteedOfferExperience } from './GuaranteedOfferExperience';
import { MysteryLanternExperience } from './MysteryLanternExperience';
import type { BridgeExperienceTemplateProps } from './types';

export const BRIDGE_EXPERIENCE_REGISTRY: Readonly<
  Record<BridgeExperienceTemplateKey, React.ComponentType<BridgeExperienceTemplateProps>>
> = {
  'guaranteed-offer': GuaranteedOfferExperience,
  'mystery-lantern': MysteryLanternExperience,
};

export function getRegisteredExperienceTemplates(): readonly BridgeExperienceTemplateKey[] {
  return Object.keys(BRIDGE_EXPERIENCE_REGISTRY) as BridgeExperienceTemplateKey[];
}

export function BridgeExperienceRenderer(props: BridgeExperienceTemplateProps) {
  const Component =
    BRIDGE_EXPERIENCE_REGISTRY[props.config.campaign.experienceTemplate] ??
    GuaranteedOfferExperience;
  return <Component {...props} />;
}
