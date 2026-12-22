export const MAX_DATE_RANGE_DAYS = 366;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

export type ReviewState = "pending" | "approved" | "rejected";

export interface ReadingQueryInput {
  from?: string | null;
  to?: string | null;
  meterId?: string | null;
  source?: string | null;
  reviewState?: string | null;
  page?: number | string | null;
  pageSize?: number | string | null;
  cursor?: string | null;
}

export interface NormalizedReadingQuery {
  from: Date;
  to: Date;
  meterId: string | null;
  source: string | null;
  reviewState: ReviewState | null;
  pageSize: number;
  cursor: string | null;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; field?: string } };

const REVIEW_STATES: readonly ReviewState[] = ["pending", "approved", "rejected"];
const DAY_MS = 24 * 60 * 60 * 1000;

function parseDate(value: string | null | undefined, field: string): ValidationResult<Date> {
  if (!value) {
    return { ok: false, error: { code: "MISSING_DATE", message: `${field} is required`, field } };
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { ok: false, error: { code: "INVALID_DATE", message: `${field} must be a valid ISO date`, field } };
  }
  return { ok: true, value: date };
}

function parsePositiveInt(value: number | string | null | undefined, fallback: number): number | null {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

/**
 * Validates and normalizes reading query parameters.
 * Enforces bounded date ranges, page size limits, valid ordering, and
 * whitelisted filter values before any database access occurs.
 */
export function validateReadingQuery(input: ReadingQueryInput): ValidationResult<NormalizedReadingQuery> {
  const fromResult = parseDate(input.from, "from");
  if (!fromResult.ok) return fromResult;
  const toResult = parseDate(input.to, "to");
  if (!toResult.ok) return toResult;

  const from = fromResult.value;
  const to = toResult.value;

  if (from.getTime() > to.getTime()) {
    return {
      ok: false,
      error: { code: "INVALID_DATE_ORDER", message: "from must be before or equal to to", field: "from" },
    };
  }

  const rangeMs = to.getTime() - from.getTime();
  if (rangeMs > MAX_DATE_RANGE_DAYS * DAY_MS) {
    return {
      ok: false,
      error: {
        code: "DATE_RANGE_TOO_LARGE",
        message: `Date range must not exceed ${MAX_DATE_RANGE_DAYS} days`,
        field: "to",
      },
    };
  }

  const pageSize = parsePositiveInt(input.pageSize, DEFAULT_PAGE_SIZE);
  if (pageSize === null) {
    return {
      ok: false,
      error: { code: "INVALID_PAGE_SIZE", message: "pageSize must be a positive integer", field: "pageSize" },
    };
  }
  if (pageSize > MAX_PAGE_SIZE) {
    return {
      ok: false,
      error: {
        code: "PAGE_SIZE_TOO_LARGE",
        message: `pageSize must not exceed ${MAX_PAGE_SIZE}`,
        field: "pageSize",
      },
    };
  }

  let reviewState: ReviewState | null = null;
  if (input.reviewState !== null && input.reviewState !== undefined && input.reviewState !== "") {
    if (!REVIEW_STATES.includes(input.reviewState as ReviewState)) {
      return {
        ok: false,
        error: {
          code: "INVALID_REVIEW_STATE",
          message: `reviewState must be one of: ${REVIEW_STATES.join(", ")}`,
          field: "reviewState",
        },
      };
    }
    reviewState = input.reviewState as ReviewState;
  }

  const meterId = input.meterId ? String(input.meterId).trim() || null : null;
  const source = input.source ? String(input.source).trim() || null : null;
  const cursor = input.cursor ? String(input.cursor).trim() || null : null;

  return {
    ok: true,
    value: { from, to, meterId, source, reviewState, pageSize, cursor },
  };
}

/**
 * Builds a stable, indexed query shape for reading lookups.
 * Ordering is deterministic (timestamp desc, id desc) so cursor pagination
 * does not skip or duplicate rows across pages.
 */
export function buildReadingQueryShape(query: NormalizedReadingQuery, cooperativeId: string) {
  const where: Record<string, unknown> = {
    cooperativeId,
    timestamp: { gte: query.from, lte: query.to },
  };
  if (query.meterId) where.meterId = query.meterId;
  if (query.source) where.source = query.source;
  if (query.reviewState) where.reviewState = query.reviewState;

  return {
    where,
    orderBy: [{ timestamp: "desc" as const }, { id: "desc" as const }],
    take: query.pageSize,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  };
}
