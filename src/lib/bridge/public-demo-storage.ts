import {
  DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
  evaluateParticipationEligibility,
  type EligibilityDecision,
} from '@/lib/bridge/cooldown';
import {
  LANTERN_LANE_PUBLIC_DEMO,
  type PublicDemoReward,
} from '@/lib/bridge/public-demo-config';

/**
 * Browser-local persistence & 5-minute cooldown storage for the fictional public sales
 * demonstration (`/bridge/demo` and `/bridge/demo/verify/[demoReference]`).
 *
 * Strictly isolated from production merchant campaigns:
 * - Zero database writes
 * - Zero personal information
 * - Gracefully degrades when `localStorage` is unavailable or blocked in private browsing
 */

export const PUBLIC_DEMO_STORAGE_KEY = 'bt_public_bridge_demo_v3c';

export type PublicDemoSimulatedLoyalty = 'pending' | 'enrolled' | 'existing_member' | 'declined';

export interface PersistedPublicDemoTicket {
  demoReference: string; // e.g., BTDEMO-7K9M-4P2W
  rewardId: string;
  code: string; // e.g., LL-WED-48K9-DEMO
  expiryLabel: string;
  issuedAtIso: string;
  expiresAtIso: string;
  status: 'issued' | 'redeemed';
  redeemedAtIso: string | null;
  simulatedSubtotalCents: number | null;
  loyaltyChoice: PublicDemoSimulatedLoyalty;
  loyaltyAlias: string | null;
}

const DEMO_REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export function generatePublicDemoReference(randomFn: () => number = Math.random): string {
  const seg = () => {
    let out = '';
    for (let i = 0; i < 4; i += 1) {
      out += DEMO_REF_ALPHABET[Math.floor(randomFn() * DEMO_REF_ALPHABET.length)];
    }
    return out;
  };
  return `BTDEMO-${seg()}-${seg()}`;
}

export function isLocalStorageAvailable(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const testKey = '__bt_demo_storage_probe__';
    window.localStorage.setItem(testKey, '1');
    window.localStorage.removeItem(testKey);
    return true;
  } catch {
    return false;
  }
}

export function loadPersistedPublicDemoTicket(): {
  ticket: PersistedPublicDemoTicket | null;
  storageAvailable: boolean;
} {
  if (!isLocalStorageAvailable()) {
    return { ticket: null, storageAvailable: false };
  }
  try {
    const raw = window.localStorage.getItem(PUBLIC_DEMO_STORAGE_KEY);
    if (!raw) return { ticket: null, storageAvailable: true };
    const parsed = JSON.parse(raw) as Partial<PersistedPublicDemoTicket>;
    if (
      !parsed ||
      typeof parsed.demoReference !== 'string' ||
      !parsed.demoReference.startsWith('BTDEMO-') ||
      typeof parsed.rewardId !== 'string' ||
      typeof parsed.code !== 'string' ||
      typeof parsed.issuedAtIso !== 'string'
    ) {
      return { ticket: null, storageAvailable: true };
    }
    return {
      ticket: {
        demoReference: parsed.demoReference,
        rewardId: parsed.rewardId,
        code: parsed.code,
        expiryLabel: typeof parsed.expiryLabel === 'string' ? parsed.expiryLabel : 'This Wednesday, 9:00 PM',
        issuedAtIso: parsed.issuedAtIso,
        expiresAtIso:
          typeof parsed.expiresAtIso === 'string'
            ? parsed.expiresAtIso
            : new Date(Date.parse(parsed.issuedAtIso) + 7 * 24 * 60 * 60 * 1000).toISOString(),
        status: parsed.status === 'redeemed' ? 'redeemed' : 'issued',
        redeemedAtIso: typeof parsed.redeemedAtIso === 'string' ? parsed.redeemedAtIso : null,
        simulatedSubtotalCents:
          typeof parsed.simulatedSubtotalCents === 'number' ? parsed.simulatedSubtotalCents : null,
        loyaltyChoice:
          parsed.loyaltyChoice === 'enrolled' ||
          parsed.loyaltyChoice === 'existing_member' ||
          parsed.loyaltyChoice === 'declined'
            ? parsed.loyaltyChoice
            : 'pending',
        loyaltyAlias: typeof parsed.loyaltyAlias === 'string' ? parsed.loyaltyAlias : null,
      },
      storageAvailable: true,
    };
  } catch {
    return { ticket: null, storageAvailable: true };
  }
}

export function savePersistedPublicDemoTicket(ticket: PersistedPublicDemoTicket): boolean {
  if (!isLocalStorageAvailable()) return false;
  try {
    window.localStorage.setItem(PUBLIC_DEMO_STORAGE_KEY, JSON.stringify(ticket));
    return true;
  } catch {
    return false;
  }
}

export function markPersistedPublicDemoRedeemed(
  demoReference: string,
  simulatedSubtotalCents: number,
  now: Date = new Date()
): PersistedPublicDemoTicket | null {
  const { ticket } = loadPersistedPublicDemoTicket();
  if (!ticket || ticket.demoReference.toUpperCase() !== demoReference.toUpperCase()) {
    return null;
  }
  const updated: PersistedPublicDemoTicket = {
    ...ticket,
    status: 'redeemed',
    redeemedAtIso: now.toISOString(),
    simulatedSubtotalCents,
  };
  savePersistedPublicDemoTicket(updated);
  return updated;
}

export function clearPersistedPublicDemoTicket(): void {
  if (!isLocalStorageAvailable()) return;
  try {
    window.localStorage.removeItem(PUBLIC_DEMO_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors
  }
}

export function resolvePublicDemoRewardById(rewardId: string | null | undefined): PublicDemoReward {
  const found = LANTERN_LANE_PUBLIC_DEMO.rewards.find((r) => r.id === rewardId);
  return found ?? LANTERN_LANE_PUBLIC_DEMO.rewards[0];
}

export function evaluatePublicDemoCooldown(
  ticket: PersistedPublicDemoTicket | null,
  now: Date = new Date()
): EligibilityDecision {
  if (!ticket) {
    return {
      canClaimNew: true,
      reason: 'eligible',
      nextEligibleAtIso: null,
      remainingCooldownSeconds: 0,
      friendlyMessage: 'Ready to reveal a fictional demonstration reward.',
    };
  }

  return evaluateParticipationEligibility({
    now,
    config: DEFAULT_PUBLIC_DEMO_PARTICIPATION_CONFIG,
    existingRewards: [
      {
        id: ticket.demoReference,
        status: ticket.status,
        issuedAtIso: ticket.issuedAtIso,
        expiresAtIso: ticket.expiresAtIso,
      },
    ],
  });
}
