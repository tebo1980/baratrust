import { ZodError } from 'zod';

/**
 * BaraTrust Bridge — Shared API UUID Validation & Safe Client Error Sanitization (Phase 3F.7.1)
 *
 * Guarantees:
 * - Every UUID request-body field is validated BEFORE touching PostgreSQL.
 * - Raw PostgreSQL SQLSTATE errors, table/column/constraint names, connection strings,
 *   and stack traces NEVER appear in API responses.
 * - Sanitized server-side diagnostics (route tag + SQLSTATE code, zero credentials) are preserved.
 */

export const BRIDGE_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidBridgeUuid(value: unknown): value is string {
  return typeof value === 'string' && BRIDGE_UUID_REGEX.test(value.trim());
}

export function validateRequiredUuid(
  value: unknown,
  fieldName: string
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, error: `${fieldName} is required.` };
  }
  const trimmed = value.trim();
  if (!BRIDGE_UUID_REGEX.test(trimmed)) {
    return { ok: false, error: `Invalid ${fieldName} format.` };
  }
  return { ok: true, value: trimmed };
}

export function validateOptionalUuid(
  value: unknown,
  fieldName: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string' || !BRIDGE_UUID_REGEX.test(value.trim())) {
    return { ok: false, error: `Invalid ${fieldName} format.` };
  }
  return { ok: true, value: value.trim() };
}

const PG_SQLSTATE_REGEX = /^[0-9A-Z]{5}$/;
const INTERNAL_LEAK_PATTERNS = [
  /invalid input syntax/i,
  /violates\s+(?:foreign key|unique|check|not-null)\s+constraint/i,
  /duplicate key value/i,
  /relation\s+"[^"]+"/i,
  /column\s+"[^"]+"/i,
  /constraint\s+"[^"]+"/i,
  /bridge_[a-z0-9_]+/i,
  /postgres(?:ql)?:\/\//i,
  /wss?:\/\//i,
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
  /\bat\s+[A-Za-z0-9_$.]+\s+\([^)]+:\d+:\d+\)/,
  /node:internal/i,
  /syntax error at or near/i,
];

function extractPgCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && PG_SQLSTATE_REGEX.test(code) ? code : null;
}

export const DEFAULT_BRIDGE_MAX_JSON_BYTES = 64 * 1024;

/**
 * Safely parses a bounded JSON request body without leaking SyntaxError stack details
 * and rejects oversized request payloads with HTTP 413.
 */
export async function parseJsonRequestBody(
  req: Request,
  maxBytes = DEFAULT_BRIDGE_MAX_JSON_BYTES
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string }
> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: 'Request payload is too large.' };
    }
  }
  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      return { ok: false, status: 413, error: 'Request payload is too large.' };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body.' };
  }
}

/**
 * Converts any thrown route error into a safe client-facing `{ status, error }` while
 * emitting a sanitized diagnostic log server-side (zero secrets, zero raw SQL).
 */
export function sanitizeBridgeApiError(
  err: unknown,
  fallbackMessage: string,
  contextTag: string,
  logger: (line: string) => void = (line) => console.error(line)
): { status: number; error: string } {
  if (err instanceof ZodError) {
    const firstIssue = err.issues[0];
    const safeField = firstIssue?.path?.length ? firstIssue.path.join('.') : null;
    const rawMsg = firstIssue?.message ?? '';
    const isSafeMsg =
      rawMsg.length > 0 &&
      rawMsg.length <= 160 &&
      !INTERNAL_LEAK_PATTERNS.some((pat) => pat.test(rawMsg));
    return {
      status: 400,
      error: isSafeMsg
        ? safeField
          ? `Invalid ${safeField}: ${rawMsg}`
          : rawMsg
        : 'Invalid request payload.',
    };
  }

  const pgCode = extractPgCode(err);
  if (pgCode) {
    logger(`[${contextTag}] Database error handled safely (sqlstate=${pgCode})`);
    if (pgCode === '23505') {
      return { status: 409, error: 'A record with those unique details already exists.' };
    }
    if (pgCode === '22P02' || pgCode === '22003' || pgCode === '22007') {
      return { status: 400, error: 'Invalid identifier or input format.' };
    }
    if (pgCode === '23503') {
      return {
        status: 400,
        error: 'Referenced record was not found or does not belong to this merchant.',
      };
    }
    if (pgCode === '23514' || pgCode === '23502') {
      return { status: 400, error: 'Submitted values do not satisfy required constraints.' };
    }
    return { status: 500, error: fallbackMessage };
  }

  if (err instanceof SyntaxError) {
    return { status: 400, error: 'Invalid JSON request body.' };
  }

  if (err instanceof Error) {
    const msg = err.message.trim();
    const leaksInternal = INTERNAL_LEAK_PATTERNS.some((pat) => pat.test(msg));
    if (leaksInternal || !msg || msg.length > 240 || msg.includes('\n')) {
      logger(`[${contextTag}] Internal error sanitized before client response.`);
      return { status: 500, error: fallbackMessage };
    }
    return { status: 400, error: msg };
  }

  logger(`[${contextTag}] Unexpected non-Error failure sanitized before client response.`);
  return { status: 500, error: fallbackMessage };
}
