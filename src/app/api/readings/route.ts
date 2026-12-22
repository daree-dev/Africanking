import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSessionUser } from "@/lib/auth";

const MAX_RANGE_DAYS = 366;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

const REVIEW_STATES = ["pending", "approved", "rejected"] as const;
type ReviewState = (typeof REVIEW_STATES)[number];

function errorResponse(code: string, message: string, status: number) {
  return NextResponse.json({ error: { code, message } }, { status });
}

function parseDate(value: string | null, field: string): Date | null | "invalid" {
  if (value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "invalid";
  return date;
}

export async function GET(request: NextRequest) {
  const user = await getSessionUser();
  if (!user) {
    return errorResponse("UNAUTHORIZED", "Authentication required", 401);
  }

  const { searchParams } = new URL(request.url);

  const from = parseDate(searchParams.get("from"), "from");
  const to = parseDate(searchParams.get("to"), "to");
  if (from === "invalid" || to === "invalid") {
    return errorResponse("INVALID_DATE", "Invalid date format for from/to", 400);
  }
  if (from && to && from.getTime() > to.getTime()) {
    return errorResponse("INVALID_RANGE", "'from' must be before or equal to 'to'", 400);
  }
  if (from && to) {
    const rangeDays = (to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24);
    if (rangeDays > MAX_RANGE_DAYS) {
      return errorResponse(
        "RANGE_TOO_LARGE",
        `Date range must not exceed ${MAX_RANGE_DAYS} days`,
        400
      );
    }
  }

  const meterId = searchParams.get("meterId") || null;
  const source = searchParams.get("source") || null;
  const reviewStateParam = searchParams.get("reviewState") || null;
  if (reviewStateParam && !REVIEW_STATES.includes(reviewStateParam as ReviewState)) {
    return errorResponse(
      "INVALID_REVIEW_STATE",
      `reviewState must be one of: ${REVIEW_STATES.join(", ")}`,
      400
    );
  }
  const reviewState = reviewStateParam as ReviewState | null;

  const pageSizeParam = searchParams.get("pageSize");
  let pageSize = DEFAULT_PAGE_SIZE;
  if (pageSizeParam !== null) {
    const parsed = Number(pageSizeParam);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return errorResponse("INVALID_PAGE_SIZE", "pageSize must be a positive integer", 400);
    }
    if (parsed > MAX_PAGE_SIZE) {
      return errorResponse(
        "PAGE_SIZE_TOO_LARGE",
        `pageSize must not exceed ${MAX_PAGE_SIZE}`,
        400
      );
    }
    pageSize = parsed;
  }

  const cursor = searchParams.get("cursor") || null;

  const where: Record<string, unknown> = {
    cooperativeId: user.cooperativeId,
  };
  if (from || to) {
    where.recordedAt = {
      ...(from ? { gte: from } : {}),
      ...(to ? { lte: to } : {}),
    };
  }
  if (meterId) where.meterId = meterId;
  if (source) where.source = source;
  if (reviewState) where.reviewState = reviewState;

  const readings = await prisma.reading.findMany({
    where,
    orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
    take: pageSize + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      meterId: true,
      source: true,
      reviewState: true,
      recordedAt: true,
      value: true,
    },
  });

  const hasMore = readings.length > pageSize;
  const items = hasMore ? readings.slice(0, pageSize) : readings;
  const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;

  return NextResponse.json({
    data: items,
    pagination: {
      pageSize,
      nextCursor,
      hasMore,
    },
  });
}
