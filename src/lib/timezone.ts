/**
 * Cooperative timezone and localization helpers.
 *
 * Timestamps are always stored in UTC. Billing/generation periods are defined
 * by local calendar boundaries in the cooperative's IANA timezone, then
 * converted back to UTC instants for storage and aggregation.
 */

export const DEFAULT_COOPERATIVE_TIMEZONE = "UTC";

/**
 * Validate an IANA timezone identifier using the runtime's Intl support.
 * Returns the canonical identifier when valid, otherwise null.
 */
export function validateIanaTimezone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
    }).resolvedOptions().timeZone;
    return resolved || null;
  } catch {
    return null;
  }
}

/**
 * Normalize a timezone input, falling back to the safe default when invalid.
 */
export function normalizeTimezone(value: unknown): string {
  return validateIanaTimezone(value) ?? DEFAULT_COOPERATIVE_TIMEZONE;
}

/**
 * Offset in minutes of `timeZone` relative to UTC at the given instant.
 * Positive values are east of UTC. Accounts for daylight-saving transitions
 * because the offset is computed for the specific instant.
 */
export function getTimezoneOffsetMinutes(
  instant: Date,
  timeZone: string,
): number {
  const tz = normalizeTimezone(timeZone);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = dtf.formatToParts(instant);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - instant.getTime()) / 60000);
}

/**
 * Local calendar date (year, month 1-12, day) for an instant in a timezone.
 */
export function getLocalDateParts(
  instant: Date,
  timeZone: string,
): { year: number; month: number; day: number } {
  const tz = normalizeTimezone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { year: get("year"), month: get("month"), day: get("day") };
}

/**
 * Convert a local wall-clock time in `timeZone` to the corresponding UTC
 * instant. Handles DST by resolving the offset at the candidate instant and
 * correcting once for the transition.
 */
export function localToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const tz = normalizeTimezone(timeZone);
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const firstOffset = getTimezoneOffsetMinutes(new Date(naive), tz);
  let candidate = new Date(naive - firstOffset * 60000);
  const secondOffset = getTimezoneOffsetMinutes(candidate, tz);
  if (secondOffset !== firstOffset) {
    candidate = new Date(naive - secondOffset * 60000);
  }
  return candidate;
}

/**
 * UTC instant for the start of the local calendar month containing `instant`.
 */
export function startOfLocalMonth(instant: Date, timeZone: string): Date {
  const { year, month } = getLocalDateParts(instant, timeZone);
  return localToUtc(year, month, 1, 0, 0, timeZone);
}

/**
 * UTC instant for the start of the next local calendar month.
 */
export function startOfNextLocalMonth(instant: Date, timeZone: string): Date {
  const { year, month } = getLocalDateParts(instant, timeZone);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return localToUtc(nextYear, nextMonth, 1, 0, 0, timeZone);
}

/**
 * Billing/generation period for an instant: [start, end) in UTC, aligned to
 * the cooperative's local calendar month boundaries.
 */
export function getBillingPeriod(
  instant: Date,
  timeZone: string,
): { start: Date; end: Date; timeZone: string } {
  const tz = normalizeTimezone(timeZone);
  return {
    start: startOfLocalMonth(instant, tz),
    end: startOfNextLocalMonth(instant, tz),
    timeZone: tz,
  };
}

/**
 * Human-readable label for a billing period, rendered in the cooperative's
 * timezone so frontend labels match API aggregation semantics.
 */
export function formatBillingPeriodLabel(
  period: { start: Date; end: Date; timeZone: string },
  locale = "en-US",
): string {
  const fmt = new Intl.DateTimeFormat(locale, {
    timeZone: period.timeZone,
    year: "numeric",
    month: "long",
  });
  return fmt.format(period.start);
}

/**
 * Result of normalizing a source timestamp to a UTC instant.
 *
 * `utc` is the canonical instant used for storage and aggregation.
 * `sourceValue` is the original string exactly as received, retained for
 * traceability/audit. `sourceOffsetMinutes` is the offset (minutes east of
 * UTC) that was present in the source value, or null when the source value
 * carried no explicit offset (e.g. a bare local wall-clock time).
 * `timeZone` is the IANA zone used to interpret the value (either the
 * explicit offset's zone when known, or the cooperative timezone fallback).
 */
export interface NormalizedTimestamp {
  utc: Date;
  sourceValue: string;
  sourceOffsetMinutes: number | null;
  timeZone: string;
}

export type TimestampParseResult =
  | { ok: true; value: NormalizedTimestamp }
  | { ok: false; reason: string };

// ISO-8601 date-time with optional fractional seconds and an explicit offset
// ("Z" or "+HH:MM"/"-HH:MM"). A bare local time (no offset) is also accepted
// and interpreted in the supplied cooperative timezone.
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * Parse an ISO-8601 timestamp string into a normalized UTC instant.
 *
 * Behavior:
 * - Values with an explicit offset ("Z", "+HH:MM", "-HH:MM") are converted
 *   directly to UTC; the source offset is retained in `sourceOffsetMinutes`.
 * - Values without an offset are interpreted as local wall-clock time in
 *   `timeZone` (an IANA identifier, falling back to UTC when invalid) using
 *   `localToUtc`, which resolves daylight-saving transitions deterministically.
 * - The original string is always preserved in `sourceValue`.
 *
 * Returns `{ ok: false, reason }` for unparseable input or impossible calendar
 * dates (e.g. 2024-02-30) so callers can quarantine the reading with a reason.
 */
export function parseTimestamp(
  value: unknown,
  timeZone: string = DEFAULT_COOPERATIVE_TIMEZONE,
): TimestampParseResult {
  if (typeof value !== "string") {
    return { ok: false, reason: "timestamp must be a string" };
  }
  const sourceValue = value;
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, reason: "timestamp is empty" };
  }
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    return { ok: false, reason: "timestamp is not a valid ISO-8601 value" };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const fraction = match[7] ?? "";
  const offsetToken = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, reason: "timestamp has an out-of-range date" };
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, reason: "timestamp has an out-of-range time" };
  }
  // Reject impossible calendar dates (e.g. Feb 30) by round-tripping.
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return { ok: false, reason: "timestamp has an impossible calendar date" };
  }

  const millis = fraction
    ? Number(fraction.padEnd(3, "0").slice(0, 3))
    : 0;

  if (offsetToken) {
    let offsetMinutes: number;
    if (offsetToken.toUpperCase() === "Z") {
      offsetMinutes = 0;
    } else {
      const sign = offsetToken[0] === "-" ? -1 : 1;
      const digits = offsetToken.slice(1).replace(":", "");
      const offHours = Number(digits.slice(0, 2));
      const offMins = Number(digits.slice(2, 4));
      if (offHours > 23 || offMins > 59) {
        return { ok: false, reason: "timestamp has an invalid offset" };
      }
      offsetMinutes = sign * (offHours * 60 + offMins);
    }
    const utcMillis =
      Date.UTC(year, month - 1, day, hour, minute, second, millis) -
      offsetMinutes * 60000;
    const utc = new Date(utcMillis);
    if (Number.isNaN(utc.getTime())) {
      return { ok: false, reason: "timestamp could not be converted to UTC" };
    }
    return {
      ok: true,
      value: {
        utc,
        sourceValue,
        sourceOffsetMinutes: offsetMinutes,
        timeZone: offsetMinutes === 0 ? "UTC" : timeZone,
      },
    };
  }

  // No explicit offset: interpret as local wall-clock time in the cooperative
  // timezone. localToUtc resolves DST transitions deterministically.
  const tz = normalizeTimezone(timeZone);
  const base = localToUtc(year, month, day, hour, minute, tz);
  const utc = new Date(base.getTime() + second * 1000 + millis);
  if (Number.isNaN(utc.getTime())) {
    return { ok: false, reason: "timestamp could not be converted to UTC" };
  }
  return {
    ok: true,
    value: {
      utc,
      sourceValue,
      sourceOffsetMinutes: null,
      timeZone: tz,
    },
  };
}
