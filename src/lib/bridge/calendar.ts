/**
 * BaraTrust Bridge — Calendar-Accurate IANA Timezone & ISO-8601 Weekly Aggregation (Phase 3E)
 *
 * Documented Week-Start Convention:
 * - Every reporting week follows the ISO-8601 Monday-start convention:
 *   Monday 00:00:00 through Sunday 23:59:59 in the merchant's configured IANA business timezone.
 * - Civil calendar arithmetic uses pure UTC date math on the extracted local (Y, M, D) tuple,
 *   guaranteeing exact behavior across:
 *   - 28-, 29-, 30-, and 31-day months
 *   - Leap years (e.g., 2024-02-29, 2028-02-29) and non-leap years
 *   - December/January cross-year boundaries (ISO week-year `YYYY-Www`)
 *   - Spring-forward (23-hour) and fall-back (25-hour) Daylight Saving Time transitions
 *   - Transactions right before/after local midnight
 *   - Multi-year campaigns
 */

export const BRIDGE_WEEK_START_CONVENTION = 'ISO-8601 Monday-start (Monday–Sunday in merchant local IANA timezone)' as const;

export interface MerchantLocalCalendarParts {
  /** Local calendar date YYYY-MM-DD in merchant timezone. */
  dateIso: string;
  /** ISO-8601 week label YYYY-Www (e.g. 2026-W19, 2026-W53). */
  weekLabel: string;
  /** Local calendar Monday YYYY-MM-DD starting this ISO week. */
  weekStartIso: string;
  /** Local calendar Sunday YYYY-MM-DD ending this ISO week. */
  weekEndIso: string;
  /** Day of week: 0 = Sun, 1 = Mon, ..., 6 = Sat. */
  weekdayIndex: number;
  /** Local hour 0..23. */
  hour: number;
  /** Local calendar year. */
  year: number;
  /** Local calendar month 1..12. */
  month: number;
  /** Local calendar day 1..31. */
  day: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcDateIso(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function getMerchantLocalCalendarParts(
  instant: Date,
  timezone: string
): MerchantLocalCalendarParts {
  const safeTz = timezone?.trim() || 'America/Kentucky/Louisville';
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(instant);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(instant);
  }

  const year = Number.parseInt(parts.find((p) => p.type === 'year')?.value ?? '2026', 10);
  const month = Number.parseInt(parts.find((p) => p.type === 'month')?.value ?? '1', 10);
  const day = Number.parseInt(parts.find((p) => p.type === 'day')?.value ?? '1', 10);
  const rawHour = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
  const hour = rawHour === 24 ? 0 : rawHour;

  const civilDayUtcMs = Date.UTC(year, month - 1, day);
  const weekdayIndex = new Date(civilDayUtcMs).getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (weekdayIndex + 6) % 7; // 0=Mon..6=Sun

  const weekStartUtcMs = Date.UTC(year, month - 1, day - daysSinceMonday);
  const weekEndUtcMs = Date.UTC(year, month - 1, day - daysSinceMonday + 6);

  // ISO-8601 week-year is the calendar year of the week's Thursday
  const thursdayUtc = new Date(Date.UTC(year, month - 1, day - daysSinceMonday + 3));
  const isoWeekYear = thursdayUtc.getUTCFullYear();
  const jan4Utc = new Date(Date.UTC(isoWeekYear, 0, 4));
  const jan4DaysSinceMonday = (jan4Utc.getUTCDay() + 6) % 7;
  const isoWeek1MondayMs = Date.UTC(isoWeekYear, 0, 4 - jan4DaysSinceMonday);
  const isoWeekNumber = Math.floor((weekStartUtcMs - isoWeek1MondayMs) / 604_800_000) + 1;

  return {
    dateIso: `${year}-${pad2(month)}-${pad2(day)}`,
    weekLabel: `${isoWeekYear}-W${pad2(isoWeekNumber)}`,
    weekStartIso: formatUtcDateIso(weekStartUtcMs),
    weekEndIso: formatUtcDateIso(weekEndUtcMs),
    weekdayIndex,
    hour,
    year,
    month,
    day,
  };
}

export interface DailyLedgerBucket {
  dateIso: string;
  weekLabel: string;
  weekStartIso: string;
  weekEndIso: string;
  issuedCount: number;
  redemptionCount: number;
  preDiscountSubtotalCents: number;
  discountCents: number;
  netPaidCents: number;
  physicalCostCents: number;
}

export interface WeeklyLedgerBucket {
  weekLabel: string;
  weekStartIso: string;
  weekEndIso: string;
  issuedCount: number;
  redemptionCount: number;
  preDiscountSubtotalCents: number;
  discountCents: number;
  netPaidCents: number;
  physicalCostCents: number;
}

/**
 * Rolls daily calendar buckets into exact ISO-8601 Monday-start weekly buckets.
 * Guarantees Sum(weekly) === Sum(daily) across every count and integer-cent total.
 */
export function aggregateDailyToWeeklyPerformance(
  daily: readonly DailyLedgerBucket[]
): WeeklyLedgerBucket[] {
  const weekMap = new Map<string, WeeklyLedgerBucket>();

  for (const d of daily) {
    const existing = weekMap.get(d.weekLabel);
    if (existing) {
      existing.issuedCount += d.issuedCount;
      existing.redemptionCount += d.redemptionCount;
      existing.preDiscountSubtotalCents += d.preDiscountSubtotalCents;
      existing.discountCents += d.discountCents;
      existing.netPaidCents += d.netPaidCents;
      existing.physicalCostCents += d.physicalCostCents;
    } else {
      weekMap.set(d.weekLabel, {
        weekLabel: d.weekLabel,
        weekStartIso: d.weekStartIso,
        weekEndIso: d.weekEndIso,
        issuedCount: d.issuedCount,
        redemptionCount: d.redemptionCount,
        preDiscountSubtotalCents: d.preDiscountSubtotalCents,
        discountCents: d.discountCents,
        netPaidCents: d.netPaidCents,
        physicalCostCents: d.physicalCostCents,
      });
    }
  }

  return Array.from(weekMap.values()).sort((a, b) =>
    a.weekStartIso.localeCompare(b.weekStartIso)
  );
}

/**
 * Resolves a calendar date (`YYYY-MM-DD`) at local start-of-day (`00:00:00`) or
 * end-of-day (`23:59:59`) in the merchant's IANA `businessTimezone` into an exact
 * UTC ISO-8601 timestamp (`...Z`).
 *
 * Uses iterative `Intl.DateTimeFormat` wall-clock convergence so standard time,
 * Daylight Saving Time, spring-forward (23h), fall-back (25h), and non-Eastern
 * locations (e.g. `America/Chicago`, `America/Los_Angeles`, `America/Phoenix`)
 * are resolved accurately with zero hardcoded UTC offsets.
 */
export function resolveLocalDateBoundaryToUtcIso(
  dateYmd: string,
  boundary: 'start_of_day' | 'end_of_day',
  timeZone: string
): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateYmd.trim());
  if (!match) {
    throw new Error(`Invalid calendar date "${dateYmd}". Expected YYYY-MM-DD.`);
  }

  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const checkCivil = new Date(Date.UTC(year, month - 1, day));
  if (
    checkCivil.getUTCFullYear() !== year ||
    checkCivil.getUTCMonth() + 1 !== month ||
    checkCivil.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${dateYmd}".`);
  }

  const safeTz = timeZone?.trim() || 'America/Kentucky/Louisville';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new Error(`Unsupported IANA business timezone "${safeTz}".`);
  }

  const targetHour = boundary === 'start_of_day' ? 0 : 23;
  const targetMinute = boundary === 'start_of_day' ? 0 : 59;
  const targetSecond = boundary === 'start_of_day' ? 0 : 59;
  const desiredWallMs = Date.UTC(year, month - 1, day, targetHour, targetMinute, targetSecond);

  let guessUtcMs = desiredWallMs;
  for (let i = 0; i < 4; i += 1) {
    const parts = formatter.formatToParts(new Date(guessUtcMs));
    const py = Number.parseInt(parts.find((p) => p.type === 'year')?.value ?? '0', 10);
    const pm = Number.parseInt(parts.find((p) => p.type === 'month')?.value ?? '1', 10);
    const pd = Number.parseInt(parts.find((p) => p.type === 'day')?.value ?? '1', 10);
    const rawH = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
    const ph = rawH === 24 ? 0 : rawH;
    const pmin = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);
    const psec = Number.parseInt(parts.find((p) => p.type === 'second')?.value ?? '0', 10);

    const renderedWallMs = Date.UTC(py, pm - 1, pd, ph, pmin, psec);
    const diffMs = desiredWallMs - renderedWallMs;
    if (diffMs === 0) break;
    guessUtcMs += diffMs;
  }

  return new Date(guessUtcMs).toISOString();
}

const STRICT_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](\d{2}):(\d{2}))$/i;

export class BridgeDateRangeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeDateRangeValidationError';
  }
}

/**
 * Verifies a Gregorian civil calendar date (Y, M, D) without JS Date rollover.
 * Rejects invalid dates like 2026-02-29, 2026-02-31, 2026-04-31, and 2100-02-29,
 * while accepting valid leap days such as 2024-02-29, 2028-02-29, and 2000-02-29.
 */
export function isValidStrictCalendarYmd(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

/**
 * Strictly validates all supported Bridge date and timestamp inputs:
 * - Bare civil calendar date: `YYYY-MM-DD`
 * - ISO-8601 timestamp with explicit UTC (`Z`) or numeric offset (`+HH:MM` / `-HH:MM`)
 *
 * Unlike `Date.parse()`, rejects impossible rollover dates inside full timestamps
 * (such as `2026-02-31T00:00:00Z` or `2026-02-29T12:00:00-05:00`), out-of-range
 * clock fields, and out-of-range timezone offsets.
 */
export function isValidStrictIsoDateOrTimestamp(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;

  const ymdMatch = STRICT_YMD_RE.exec(trimmed);
  if (ymdMatch) {
    return isValidStrictCalendarYmd(
      Number.parseInt(ymdMatch[1], 10),
      Number.parseInt(ymdMatch[2], 10),
      Number.parseInt(ymdMatch[3], 10)
    );
  }

  const tsMatch = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!tsMatch) return false;

  const year = Number.parseInt(tsMatch[1], 10);
  const month = Number.parseInt(tsMatch[2], 10);
  const day = Number.parseInt(tsMatch[3], 10);
  if (!isValidStrictCalendarYmd(year, month, day)) {
    return false;
  }

  const hour = Number.parseInt(tsMatch[4], 10);
  const minute = Number.parseInt(tsMatch[5], 10);
  const second = tsMatch[6] !== undefined ? Number.parseInt(tsMatch[6], 10) : 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }

  const tzPart = tsMatch[8];
  if (tzPart.toUpperCase() !== 'Z') {
    const tzHour = Number.parseInt(tsMatch[9], 10);
    const tzMinute = Number.parseInt(tsMatch[10], 10);
    if (tzHour < 0 || tzHour > 14 || tzMinute < 0 || tzMinute > 59) {
      return false;
    }
    if (tzHour * 60 + tzMinute > 14 * 60) {
      return false;
    }
  }

  const normalized = trimmed.replace(' ', 'T');
  return !Number.isNaN(Date.parse(normalized));
}

/**
 * Checks whether a pair of valid date/timestamp strings is unconditionally inverted
 * (before merchant-local timezone resolution is needed):
 * - Both bare YYYY-MM-DD and `to < from`
 * - Both full timestamps and `Date.parse(to) < Date.parse(from)`
 */
export function hasObviouslyInvertedDateRange(
  dateFromRaw: string | null | undefined,
  dateToRaw: string | null | undefined
): boolean {
  const fromTrim = dateFromRaw?.trim() || '';
  const toTrim = dateToRaw?.trim() || '';
  if (!fromTrim || !toTrim) return false;

  const fromIsYmd = STRICT_YMD_RE.test(fromTrim);
  const toIsYmd = STRICT_YMD_RE.test(toTrim);
  if (fromIsYmd && toIsYmd) {
    return toTrim < fromTrim;
  }
  if (!fromIsYmd && !toIsYmd) {
    const fromMs = Date.parse(fromTrim.replace(' ', 'T'));
    const toMs = Date.parse(toTrim.replace(' ', 'T'));
    return Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs < fromMs;
  }
  return false;
}

/**
 * Validates and resolves optional `dateFromRaw` / `dateToRaw` filters into exact UTC
 * ISO-8601 bounds using the merchant's IANA `timeZone` for bare `YYYY-MM-DD` dates
 * while preserving exact-instant timestamps verbatim.
 *
 * Throws `BridgeDateRangeValidationError` on invalid calendar dates/timestamps or
 * inverted ranges (`resolvedDateTo < resolvedDateFrom`).
 */
export function resolveBridgeDateRangeBoundaries(input: {
  dateFromRaw?: string | null;
  dateToRaw?: string | null;
  timeZone: string;
}): { dateFromIso: string | null; dateToIso: string | null } {
  const fromTrim = input.dateFromRaw?.trim() || null;
  const toTrim = input.dateToRaw?.trim() || null;

  if (fromTrim && !isValidStrictIsoDateOrTimestamp(fromTrim)) {
    throw new BridgeDateRangeValidationError('Invalid dateFrom timestamp format.');
  }
  if (toTrim && !isValidStrictIsoDateOrTimestamp(toTrim)) {
    throw new BridgeDateRangeValidationError('Invalid dateTo timestamp format.');
  }

  const resolvedDateFromIso = fromTrim
    ? STRICT_YMD_RE.test(fromTrim)
      ? resolveLocalDateBoundaryToUtcIso(fromTrim, 'start_of_day', input.timeZone)
      : new Date(Date.parse(fromTrim.replace(' ', 'T'))).toISOString()
    : null;

  const resolvedDateToIso = toTrim
    ? STRICT_YMD_RE.test(toTrim)
      ? new Date(
          Date.parse(resolveLocalDateBoundaryToUtcIso(toTrim, 'end_of_day', input.timeZone)) + 999
        ).toISOString()
      : new Date(Date.parse(toTrim.replace(' ', 'T'))).toISOString()
    : null;

  if (resolvedDateFromIso && resolvedDateToIso) {
    if (Date.parse(resolvedDateToIso) < Date.parse(resolvedDateFromIso)) {
      throw new BridgeDateRangeValidationError('dateTo cannot be earlier than dateFrom.');
    }
  }

  return {
    dateFromIso: resolvedDateFromIso,
    dateToIso: resolvedDateToIso,
  };
}
