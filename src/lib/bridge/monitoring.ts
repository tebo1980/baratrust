import { resolveBridgeRuntimeEnvironmentMode } from '@/lib/bridge/runtime-environment';

/**
 * BaraTrust Bridge — Disabled-by-Default Operational Monitoring & Sensitive-Data Filter (Phase 4B.1)
 *
 * Guarantees:
 * - Strictly DISABLED by default (`BRIDGE_MONITORING_ENABLED !== 'true'`).
 * - NEVER transmits external network telemetry during tests, local development, or when disabled.
 * - Recursively strips credentials, cookies, signed invite tokens, reward codes/QR payloads,
 *   database URLs, infrastructure hostnames, emails, and phone numbers BEFORE any payload
 *   could ever be logged or forwarded to an external monitoring provider once enabled.
 */

export interface BridgeMonitoringConfig {
  enabled: boolean;
  provider: 'none' | 'sentry';
  environment: 'local' | 'staging' | 'production';
  dsnConfigured: boolean;
  tracesSampleRate: number;
}

const SENSITIVE_KEY_RE =
  /(?:pass(?:word|wd)?|secret|token|cookie|authorization|apikey|api_key|dsn|connection|database_url|manual_?code|qr_?payload|qr_?token|session_?token|invite|email|phone|clerk_?user|ip_?address|x-forwarded-for)/i;

const REDACT_VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:postgres(?:ql)?|wss?|https?):\/\/[^\s"'`]+/gi, '[REDACTED_URL]'],
  [/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]+/g, '[REDACTED_KEY]'],
  [/\bwhsec_[A-Za-z0-9_-]+/g, '[REDACTED_SECRET]'],
  [/\b_vercel_share=[^&\s;"']+/gi, '_vercel_share=[REDACTED]'],
  [/\binvite=[^&\s;"']+/gi, 'invite=[REDACTED]'],
  [/\bBTR:bt_r_[A-Za-z0-9_-]+/g, '[REDACTED_QR_PAYLOAD]'],
  [/\bbt_r_[A-Za-z0-9_-]+/g, '[REDACTED_REWARD_REF]'],
  [/\b[A-Z0-9]{2,6}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, '[REDACTED_REWARD_CODE]'],
  [/[a-z0-9.-]+\.neon\.tech/gi, '[REDACTED_DB_HOST]'],
  [/[a-z0-9.-]+\.clerk\.accounts\.dev/gi, '[REDACTED_AUTH_HOST]'],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]'],
  [/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[REDACTED_PHONE]'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[REDACTED_IP]'],
];

export function resolveBridgeMonitoringConfig(
  env: Record<string, string | undefined> = process.env
): BridgeMonitoringConfig {
  const environment = resolveBridgeRuntimeEnvironmentMode(env);
  const dsn = (env.BRIDGE_SENTRY_DSN ?? env.SENTRY_DSN ?? '').trim();
  const dsnConfigured = /^https:\/\/[^@\s]+@[^/\s]+\/\d+/.test(dsn);

  // Disabled by default and unconditionally disabled in automated test runs
  const enabled =
    env.NODE_ENV !== 'test' &&
    env.TEST_ENV !== 'true' &&
    env.BRIDGE_MONITORING_ENABLED === 'true' &&
    dsnConfigured;

  return {
    enabled,
    provider: enabled ? 'sentry' : 'none',
    environment,
    dsnConfigured,
    tracesSampleRate: enabled ? 0.1 : 0,
  };
}

export function sanitizeMonitoringString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of REDACT_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.slice(0, 500);
}

/**
 * Recursively redacts sensitive keys and value patterns before any error event
 * can be emitted to server diagnostics or a future external monitoring sink.
 */
export function sanitizeBridgeMonitoringEvent<T>(input: T, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') return sanitizeMonitoringString(input);
  if (typeof input === 'number' || typeof input === 'boolean') return input;

  if (input instanceof Error) {
    return {
      name: sanitizeMonitoringString(input.name || 'Error'),
      message: sanitizeMonitoringString(input.message || 'Operational error'),
    };
  }

  if (Array.isArray(input)) {
    return input.slice(0, 25).map((item) => sanitizeBridgeMonitoringEvent(item, depth + 1));
  }

  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeBridgeMonitoringEvent(val, depth + 1);
      }
    }
    return out;
  }

  return '[UNSERIALIZABLE]';
}

export interface SanitizedBridgeOperationalEvent {
  emittedToExternalProvider: false;
  monitoringEnabled: boolean;
  environment: 'local' | 'staging' | 'production';
  eventCode: string;
  timestampIso: string;
  error: unknown;
  context: unknown;
}

/**
 * Prepares a strictly scrubbed operational event. Never transmits telemetry while
 * monitoring is disabled (default) and never creates outbound network calls in Phase 4B.1.
 */
export function buildSanitizedOperationalErrorEvent(params: {
  eventCode: string;
  error: unknown;
  context?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  now?: Date;
}): SanitizedBridgeOperationalEvent {
  const cfg = resolveBridgeMonitoringConfig(params.env);
  return {
    emittedToExternalProvider: false,
    monitoringEnabled: cfg.enabled,
    environment: cfg.environment,
    eventCode: sanitizeMonitoringString(params.eventCode),
    timestampIso: (params.now ?? new Date()).toISOString(),
    error: sanitizeBridgeMonitoringEvent(params.error),
    context: sanitizeBridgeMonitoringEvent(params.context ?? {}),
  };
}
