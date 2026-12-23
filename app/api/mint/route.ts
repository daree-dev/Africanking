import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { submitMintTransaction } from "@/lib/stellar";

type MintOperationStatus =
  | "QUEUED"
  | "SUBMITTED"
  | "CONFIRMED"
  | "FAILED"
  | "RECONCILIATION_REQUIRED";

const MAX_MINT_ATTEMPTS = 3;

interface MintOperationRecord {
  id: string;
  operationId: string;
  cooperativeId: string;
  memberId: string;
  amount: number;
  payloadHash: string;
  status: MintOperationStatus;
  transactionHash: string | null;
  attempts: number;
  terminalReason: string | null;
  result: unknown;
  createdAt: Date;
  updatedAt: Date;
}

interface MintOperationStore {
  findByOperationId(operationId: string): Promise<MintOperationRecord | null>;
  create(data: Omit<MintOperationRecord, "id" | "createdAt" | "updatedAt">): Promise<MintOperationRecord>;
  update(operationId: string, data: Partial<MintOperationRecord>): Promise<MintOperationRecord>;
}

const globalForMintOperations = globalThis as unknown as {
  mintOperationStore?: MintOperationStore;
};

function getMintOperationStore(): MintOperationStore {
  if (!globalForMintOperations.mintOperationStore) {
    const records = new Map<string, MintOperationRecord>();
    globalForMintOperations.mintOperationStore = {
      async findByOperationId(operationId) {
        return records.get(operationId) ?? null;
      },
      async create(data) {
        const now = new Date();
        const record: MintOperationRecord = {
          ...data,
          id: data.operationId,
          createdAt: now,
          updatedAt: now,
        };
        records.set(record.operationId, record);
        return record;
      },
      async update(operationId, data) {
        const existing = records.get(operationId);
        if (!existing) {
          throw new Error(`Mint operation ${operationId} not found`);
        }
        const updated: MintOperationRecord = {
          ...existing,
          ...data,
          updatedAt: new Date(),
        };
        records.set(operationId, updated);
        return updated;
      },
    };
  }
  return globalForMintOperations.mintOperationStore;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`);
  return `{${entries.join(",")}}`;
}

function hashPayload(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function deriveOperationId(cooperativeId: string, memberId: string, payloadHash: string): string {
  return createHash("sha256")
    .update(`${cooperativeId}:${memberId}:${payloadHash}`)
    .digest("hex");
}

function errorResponse(code: string, message: string, status: number, details?: unknown) {
  return NextResponse.json(
    {
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
    },
    { status },
  );
}

function serializeOperation(operation: MintOperationRecord) {
  return {
    operationId: operation.operationId,
    status: operation.status,
    transactionHash: operation.transactionHash,
    attempts: operation.attempts,
    terminalReason: operation.terminalReason,
    result: operation.result,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
  };
}

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return errorResponse("UNAUTHORIZED", "Authentication is required.", 401);
  }

  const operationId = request.nextUrl.searchParams.get("operationId");
  if (!operationId) {
    return errorResponse("INVALID_REQUEST", "operationId is required.", 400);
  }

  const store = getMintOperationStore();
  const operation = await store.findByOperationId(operationId);
  if (!operation) {
    return errorResponse("NOT_FOUND", "Mint operation not found.", 404);
  }

  const cooperativeId = session.user.cooperativeId;
  if (!cooperativeId || operation.cooperativeId !== cooperativeId) {
    return errorResponse("FORBIDDEN", "You are not authorized to access this mint operation.", 403);
  }

  return NextResponse.json({ operation: serializeOperation(operation) });
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return errorResponse("UNAUTHORIZED", "Authentication is required.", 401);
  }

  const cooperativeId = session.user.cooperativeId;
  if (!cooperativeId) {
    return errorResponse("FORBIDDEN", "A cooperative membership is required to mint credits.", 403);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("INVALID_JSON", "Request body must be valid JSON.", 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse("INVALID_REQUEST", "Request body must be an object.", 400);
  }

  const payload = body as Record<string, unknown>;
  const memberId = typeof payload.memberId === "string" ? payload.memberId : session.user.id;
  const amount = typeof payload.amount === "number" ? payload.amount : Number(payload.amount);
  const requestedOperationId =
    typeof payload.operationId === "string" && payload.operationId.trim().length > 0
      ? payload.operationId.trim()
      : null;

  if (!memberId) {
    return errorResponse("INVALID_REQUEST", "memberId is required.", 400);
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return errorResponse("INVALID_REQUEST", "amount must be a positive number.", 400);
  }

  const normalizedPayload = {
    cooperativeId,
    memberId,
    amount,
  };
  const payloadHash = hashPayload(normalizedPayload);
  const operationId = requestedOperationId ?? deriveOperationId(cooperativeId, memberId, payloadHash);
  const store = getMintOperationStore();

  const existing = await store.findByOperationId(operationId);
  if (existing) {
    if (existing.cooperativeId !== cooperativeId) {
      return errorResponse("FORBIDDEN", "You are not authorized to access this mint operation.", 403);
    }
    if (existing.payloadHash !== payloadHash) {
      return errorResponse(
        "IDEMPOTENCY_CONFLICT",
        "The operationId was already used with a different mint payload.",
        409,
        { operationId },
      );
    }
    return NextResponse.json({ operation: serializeOperation(existing), replayed: true });
  }

  const operation = await store.create({
    operationId,
    cooperativeId,
    memberId,
    amount,
    payloadHash,
    status: "QUEUED",
    transactionHash: null,
    attempts: 0,
    terminalReason: null,
    result: null,
  });

  let current = operation;
  while (current.attempts < MAX_MINT_ATTEMPTS) {
    const attempt = current.attempts + 1;
    current = await store.update(operationId, {
      status: "SUBMITTED",
      attempts: attempt,
    });

    try {
      const submission = await submitMintTransaction({
        cooperativeId,
        memberId,
        amount,
        operationId,
      });

      const confirmed = submission.status === "confirmed";
      current = await store.update(operationId, {
        status: confirmed ? "CONFIRMED" : "SUBMITTED",
        transactionHash: submission.transactionHash,
        result: submission.result ?? null,
        terminalReason: confirmed ? null : current.terminalReason,
      });

      return NextResponse.json({ operation: serializeOperation(current) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Mint submission failed.";
      const retryable = attempt < MAX_MINT_ATTEMPTS;

      if (retryable) {
        current = await store.update(operationId, {
          status: "QUEUED",
          result: { message },
        });
        continue;
      }

      current = await store.update(operationId, {
        status: "RECONCILIATION_REQUIRED",
        result: { message },
        terminalReason: message,
      });

      return NextResponse.json(
        {
          error: {
            code: "MINT_SUBMISSION_FAILED",
            message,
          },
          operation: serializeOperation(current),
        },
        { status: 502 },
      );
    }
  }

  return NextResponse.json({ operation: serializeOperation(current) });
}
