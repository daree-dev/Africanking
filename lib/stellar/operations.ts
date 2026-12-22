import { createHash } from "crypto";

export type OperationKind = "mint" | "allocation";

export type OperationStatus = "pending" | "submitted" | "confirmed" | "failed";

export interface OperationRecord {
  operationId: string;
  kind: OperationKind;
  cooperativeId: string;
  payloadHash: string;
  status: OperationStatus;
  transactionHash?: string;
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OperationStore {
  get(operationId: string): Promise<OperationRecord | undefined>;
  put(record: OperationRecord): Promise<void>;
}

export class OperationConflictError extends Error {
  readonly code = "OPERATION_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "OperationConflictError";
  }
}

export class OperationAuthorizationError extends Error {
  readonly code = "OPERATION_FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "OperationAuthorizationError";
  }
}

export function deriveOperationId(kind: OperationKind, cooperativeId: string, payload: unknown): string {
  const canonical = stableStringify(payload);
  return createHash("sha256")
    .update(`${kind}:${cooperativeId}:${canonical}`)
    .digest("hex");
}

export function hashPayload(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export interface BeginOperationInput {
  kind: OperationKind;
  cooperativeId: string;
  operationId?: string;
  payload: unknown;
}

export interface BeginOperationResult {
  record: OperationRecord;
  isRetry: boolean;
}

/**
 * Resolves or creates an operation record before any side effect is performed.
 * Retries with the same operation ID and payload return the existing record;
 * a mismatched payload for an existing operation ID raises a conflict.
 */
export async function beginOperation(
  store: OperationStore,
  input: BeginOperationInput,
): Promise<BeginOperationResult> {
  const operationId = input.operationId ?? deriveOperationId(input.kind, input.cooperativeId, input.payload);
  const payloadHash = hashPayload(input.payload);
  const existing = await store.get(operationId);

  if (existing) {
    if (existing.cooperativeId !== input.cooperativeId || existing.kind !== input.kind) {
      throw new OperationAuthorizationError("Operation does not belong to this cooperative or kind");
    }
    if (existing.payloadHash !== payloadHash) {
      throw new OperationConflictError("Operation ID reused with a different payload");
    }
    return { record: existing, isRetry: true };
  }

  const now = new Date().toISOString();
  const record: OperationRecord = {
    operationId,
    kind: input.kind,
    cooperativeId: input.cooperativeId,
    payloadHash,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
  await store.put(record);
  return { record, isRetry: false };
}

/**
 * Persists the transaction hash immediately after submission so an ambiguous
 * timeout can be recovered without submitting a second on-chain action.
 */
export async function recordSubmission(
  store: OperationStore,
  operationId: string,
  transactionHash: string,
): Promise<OperationRecord> {
  const existing = await store.get(operationId);
  if (!existing) {
    throw new Error(`Operation ${operationId} not found`);
  }
  if (existing.transactionHash && existing.transactionHash !== transactionHash) {
    throw new OperationConflictError("Operation already submitted with a different transaction hash");
  }
  const updated: OperationRecord = {
    ...existing,
    status: "submitted",
    transactionHash,
    updatedAt: new Date().toISOString(),
  };
  await store.put(updated);
  return updated;
}

export async function recordResult(
  store: OperationStore,
  operationId: string,
  status: Extract<OperationStatus, "confirmed" | "failed">,
  result?: unknown,
  error?: string,
): Promise<OperationRecord> {
  const existing = await store.get(operationId);
  if (!existing) {
    throw new Error(`Operation ${operationId} not found`);
  }
  const updated: OperationRecord = {
    ...existing,
    status,
    result: result ?? existing.result,
    error,
    updatedAt: new Date().toISOString(),
  };
  await store.put(updated);
  return updated;
}

export async function getOperationForCooperative(
  store: OperationStore,
  operationId: string,
  cooperativeId: string,
): Promise<OperationRecord | undefined> {
  const record = await store.get(operationId);
  if (!record) return undefined;
  if (record.cooperativeId !== cooperativeId) {
    throw new OperationAuthorizationError("Operation does not belong to this cooperative");
  }
  return record;
}
