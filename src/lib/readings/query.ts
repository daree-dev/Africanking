import { z } from "zod";

export const MAX_RANGE_DAYS = 366;
export const MAX_PAGE_SIZE = 200;
export const DEFAULT_PAGE_SIZE = 50;

export const REVIEW_STATES = ["pending", "approved", "rejected"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export class ReadingQueryError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = "ReadingQueryError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const isoDate = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), { message: "must be a valid ISO date" });

const readingQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  meterId: z.string().trim().min(1).max(128).optional(),
  source: z.string().trim().min(1).max(64).optional(),
  reviewState: z.enum(REVIEW_STATES).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});

export interface ReadingQuery {
  from?: Date;
  to?: Date;
  meterId?: string;
  source?: string;
  reviewState?: ReviewState;
  page: number;
  pageSize: number;
  offset: number;
}

export function parseReadingQuery(input: Record<string, unknown>): ReadingQuery {
  const parsed = readingQuerySchema.safeParse(input);
  if (!parsed.success) {
    throw new ReadingQueryError(
      "INVALID_READING_QUERY",
      "Invalid reading query parameters",
      400,
      { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) },
    );
  }

  const { from, to, meterId, source, reviewState, page, pageSize } = parsed.data;
  const fromDate = from ? new Date(from) : undefined;
  const toDate = to ? new Date(to) : undefined;

  if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
    throw new ReadingQueryError(
      "INVALID_DATE_RANGE",
      "`from` must be earlier than or equal to `to`",
      400,
    );
  }

  if (fromDate && toDate) {
    const rangeMs = toDate.getTime() - fromDate.getTime();
    if (rangeMs > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
      throw new ReadingQueryError(
        "DATE_RANGE_TOO_LARGE",
        `Date range must not exceed ${MAX_RANGE_DAYS} days`,
        400,
        { maxRangeDays: MAX_RANGE_DAYS },
      );
    }
  }

  return {
    from: fromDate,
    to: toDate,
    meterId,
    source,
    reviewState,
    page,
    pageSize,
    offset: (page - 1) * pageSize,
  };
}

export interface ReadingQueryFilters {
  cooperativeId: string;
  from?: Date;
  to?: Date;
  meterId?: string;
  source?: string;
  reviewState?: ReviewState;
}

export interface ReadingQueryWhere {
  cooperativeId: string;
  recordedAt?: { gte?: Date; lte?: Date };
  meterId?: string;
  source?: string;
  reviewState?: ReviewState;
}

/**
 * Builds an indexed, tenant-scoped where clause. `cooperativeId` is always
 * applied first so queries hit the (cooperativeId, recordedAt, id) index and
 * cannot cross tenant boundaries.
 */
export function buildReadingWhere(filters: ReadingQueryFilters): ReadingQueryWhere {
  const where: ReadingQueryWhere = { cooperativeId: filters.cooperativeId };

  if (filters.from || filters.to) {
    where.recordedAt = {};
    if (filters.from) where.recordedAt.gte = filters.from;
    if (filters.to) where.recordedAt.lte = filters.to;
  }
  if (filters.meterId) where.meterId = filters.meterId;
  if (filters.source) where.source = filters.source;
  if (filters.reviewState) where.reviewState = filters.reviewState;

  return where;
}

/**
 * Stable pagination ordering: recordedAt desc with id as a deterministic
 * tie-breaker so pages never overlap or skip rows.
 */
export const READING_ORDER_BY = [
  { recordedAt: "desc" as const },
  { id: "desc" as const },
];

export function toReadingQueryErrorEnvelope(error: unknown) {
  if (error instanceof ReadingQueryError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  return {
    error: {
      code: "INTERNAL_ERROR",
      message: "Unexpected error while querying readings",
    },
  };
}
