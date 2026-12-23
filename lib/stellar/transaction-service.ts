import { randomUUID } from "crypto";

export type MintOperationState =
  | "queued"
  | "submitted"
  | "confirmed"
  | "failed"
  | "reconciliation_required";

export interface MintOperationRecord {
  id: string;
  requestId: string;
  cooperativeId: string;
  state: MintOperationState;
  transactionHash: string | null;
  attempts: number;
  terminalReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StellarSubmissionResult {
  hash: string;
  status: "pending" | "confirmed" | "failed";
  reason?: string;
}

export interface StellarRpcClient {
  submitTransaction(payload: unknown): Promise<StellarSubmissionResult>;
  getTransaction(hash: string): Promise<StellarSubmissionResult>;
}

export interface MintOperationStore {
  create(record: MintOperationRecord): Promise<MintOperationRecord>;
  getById(id: string): Promise<MintOperationRecord | null>;
  update(id: string, patch: Partial<MintOperationRecord>): Promise<MintOperationRecord>;
}

export class InMemoryMintOperationStore implements MintOperationStore {
  private readonly records = new Map<string, MintOperationRecord>();

  async create(record: MintOperationRecord): Promise<MintOperationRecord> {
    this.records.set(record.id, record);
    return record;
  }

  async getById(id: string): Promise<MintOperationRecord | null> {
    return this.records.get(id) ?? null;
  }

  async update(id: string, patch: Partial<MintOperationRecord>): Promise<MintOperationRecord> {
    const existing = this.records.get(id);
    if (!existing) {
      throw new Error(`Mint operation not found: ${id}`);
    }
    const updated: MintOperationRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(id, updated);
    return updated;
  }
}

export interface MintOperationServiceOptions {
  store: MintOperationStore;
  rpc: StellarRpcClient;
  maxAttempts?: number;
}

export class MintOperationService {
  private readonly store: MintOperationStore;
  private readonly rpc: StellarRpcClient;
  private readonly maxAttempts: number;

  constructor(options: MintOperationServiceOptions) {
    this.store = options.store;
    this.rpc = options.rpc;
    this.maxAttempts = options.maxAttempts ?? 3;
  }

  async enqueue(input: {
    requestId: string;
    cooperativeId: string;
    payload: unknown;
  }): Promise<MintOperationRecord> {
    const now = new Date().toISOString();
    const record: MintOperationRecord = {
      id: randomUUID(),
      requestId: input.requestId,
      cooperativeId: input.cooperativeId,
      state: "queued",
      transactionHash: null,
      attempts: 0,
      terminalReason: null,
      createdAt: now,
      updatedAt: now,
    };
    return this.store.create(record);
  }

  async submit(operationId: string, payload: unknown): Promise<MintOperationRecord> {
    const operation = await this.store.getById(operationId);
    if (!operation) {
      throw new Error(`Mint operation not found: ${operationId}`);
    }
    if (operation.state === "confirmed" || operation.state === "failed") {
      return operation;
    }
    if (operation.attempts >= this.maxAttempts) {
      return this.store.update(operationId, {
        state: "reconciliation_required",
        terminalReason: "max_attempts_exceeded",
      });
    }

    const attempts = operation.attempts + 1;
    try {
      const result = await this.rpc.submitTransaction(payload);
      if (result.status === "confirmed") {
        return this.store.update(operationId, {
          state: "confirmed",
          transactionHash: result.hash,
          attempts,
          terminalReason: null,
        });
      }
      if (result.status === "failed") {
        return this.store.update(operationId, {
          state: "failed",
          transactionHash: result.hash,
          attempts,
          terminalReason: result.reason ?? "submission_failed",
        });
      }
      return this.store.update(operationId, {
        state: "submitted",
        transactionHash: result.hash,
        attempts,
        terminalReason: null,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "submission_error";
      const nextState: MintOperationState =
        attempts >= this.maxAttempts ? "reconciliation_required" : "queued";
      return this.store.update(operationId, {
        state: nextState,
        attempts,
        terminalReason: nextState === "reconciliation_required" ? reason : null,
      });
    }
  }

  async reconcile(operationId: string): Promise<MintOperationRecord> {
    const operation = await this.store.getById(operationId);
    if (!operation) {
      throw new Error(`Mint operation not found: ${operationId}`);
    }
    if (!operation.transactionHash) {
      return operation;
    }
    const result = await this.rpc.getTransaction(operation.transactionHash);
    if (result.status === "confirmed") {
      return this.store.update(operationId, {
        state: "confirmed",
        terminalReason: null,
      });
    }
    if (result.status === "failed") {
      return this.store.update(operationId, {
        state: "failed",
        terminalReason: result.reason ?? "transaction_failed",
      });
    }
    return this.store.update(operationId, {
      state: "reconciliation_required",
      terminalReason: "pending_confirmation",
    });
  }

  async getStatus(operationId: string, cooperativeId: string): Promise<MintOperationRecord | null> {
    const operation = await this.store.getById(operationId);
    if (!operation || operation.cooperativeId !== cooperativeId) {
      return null;
    }
    return operation;
  }
}
