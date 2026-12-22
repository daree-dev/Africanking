import { randomUUID } from "crypto";

export type OperationStatus =
  | "pending"
  | "submitted"
  | "confirmed"
  | "failed"
  | "unknown";

export type OperationKind = "mint" | "allocation" | "transfer";

export interface OperationRecord {
  id: string;
  kind: OperationKind;
  status: OperationStatus;
  txHash: string | null;
  networkPassphrase: string;
  rpcUrl: string;
  contractId: string;
  amount: string;
  actor: string;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
  failureReason: string | null;
}

export interface AuditLogEntry {
  id: string;
  operationId: string;
  action: "reconcile";
  previousStatus: OperationStatus;
  newStatus: OperationStatus;
  reason: string;
  evidence: ReconciliationEvidence;
  createdAt: string;
}

export interface ReconciliationEvidence {
  txHash: string | null;
  txStatus: "confirmed" | "failed" | "missing" | "conflicting";
  ledger: number | null;
  eventMatched: boolean;
  networkPassphrase: string;
  rpcUrl: string;
  contractId: string;
  finality: "finalized" | "unfinalized" | "unknown";
  detail: string;
}

export interface ReconciliationRule {
  networkPassphrase: string;
  rpcUrl: string;
  contractId: string;
  requireFinality: boolean;
  requireEventMatch: boolean;
}

export interface ReconciliationResult {
  operationId: string;
  kind: OperationKind;
  previousStatus: OperationStatus;
  newStatus: OperationStatus;
  changed: boolean;
  safeToApply: boolean;
  reason: string;
  evidence: ReconciliationEvidence;
}

export interface ReconciliationReport {
  dryRun: boolean;
  rule: ReconciliationRule;
  results: ReconciliationResult[];
  mismatches: number;
  repaired: number;
  skipped: number;
}

export interface OperationStore {
  listOperations(): Promise<OperationRecord[]>;
  updateOperationStatus(
    id: string,
    status: OperationStatus,
    patch: Partial<Pick<OperationRecord, "confirmedAt" | "failureReason" | "updatedAt">>,
  ): Promise<void>;
  appendAuditLog(entry: AuditLogEntry): Promise<void>;
}

export interface LedgerEvidenceProvider {
  getTransactionEvidence(
    txHash: string,
    rule: ReconciliationRule,
  ): Promise<ReconciliationEvidence>;
}

const SAFE_TRANSITIONS: Record<OperationStatus, OperationStatus[]> = {
  pending: ["submitted", "confirmed", "failed", "unknown"],
  submitted: ["confirmed", "failed", "unknown"],
  confirmed: ["failed"],
  failed: ["confirmed"],
  unknown: ["submitted", "confirmed", "failed"],
};

export function isSafeTransition(
  from: OperationStatus,
  to: OperationStatus,
): boolean {
  if (from === to) return false;
  return SAFE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function validateReconciliationRule(rule: ReconciliationRule): void {
  if (!rule.networkPassphrase) {
    throw new Error("Reconciliation rule requires an explicit network passphrase");
  }
  if (!rule.rpcUrl) {
    throw new Error("Reconciliation rule requires an explicit RPC endpoint");
  }
  if (!rule.contractId) {
    throw new Error("Reconciliation rule requires an explicit contract manifest id");
  }
}

export function deriveReconciledStatus(
  operation: OperationRecord,
  evidence: ReconciliationEvidence,
  rule: ReconciliationRule,
): { status: OperationStatus; safeToApply: boolean; reason: string } {
  if (evidence.networkPassphrase !== rule.networkPassphrase) {
    return {
      status: operation.status,
      safeToApply: false,
      reason: "Evidence network passphrase does not match configured network",
    };
  }
  if (evidence.rpcUrl !== rule.rpcUrl) {
    return {
      status: operation.status,
      safeToApply: false,
      reason: "Evidence RPC endpoint does not match configured endpoint",
    };
  }
  if (evidence.contractId !== rule.contractId) {
    return {
      status: operation.status,
      safeToApply: false,
      reason: "Evidence contract manifest does not match configured contract",
    };
  }
  if (rule.requireFinality && evidence.finality !== "finalized") {
    return {
      status: operation.status,
      safeToApply: false,
      reason: "Transaction evidence is not finalized",
    };
  }

  switch (evidence.txStatus) {
    case "confirmed":
      if (rule.requireEventMatch && !evidence.eventMatched) {
        return {
          status: operation.status,
          safeToApply: false,
          reason: "Confirmed transaction lacks matching contract event evidence",
        };
      }
      if (operation.status === "confirmed") {
        return {
          status: operation.status,
          safeToApply: false,
          reason: "Operation already confirmed; no repair required",
        };
      }
      return {
        status: "confirmed",
        safeToApply: isSafeTransition(operation.status, "confirmed"),
        reason: "Finalized transaction and event evidence confirm operation",
      };
    case "failed":
      if (operation.status === "failed") {
        return {
          status: operation.status,
          safeToApply: false,
          reason: "Operation already marked failed; no repair required",
        };
      }
      return {
        status: "failed",
        safeToApply: isSafeTransition(operation.status, "failed"),
        reason: "Finalized transaction evidence shows failure",
      };
    case "missing":
      if (operation.status === "pending" || operation.status === "submitted") {
        return {
          status: "unknown",
          safeToApply: isSafeTransition(operation.status, "unknown"),
          reason: "No finalized transaction evidence found for submitted operation",
        };
      }
      return {
        status: operation.status,
        safeToApply: false,
        reason: "No transaction evidence found; preserving existing state",
      };
    case "conflicting":
      return {
        status: operation.status,
        safeToApply: false,
        reason: "Conflicting transaction evidence; manual review required",
      };
    default:
      return {
        status: operation.status,
        safeToApply: false,
        reason: "Unrecognized transaction evidence",
      };
  }
}

export async function reconcileOperations(options: {
  store: OperationStore;
  evidenceProvider: LedgerEvidenceProvider;
  rule: ReconciliationRule;
  dryRun: boolean;
  operationIds?: string[];
}): Promise<ReconciliationReport> {
  const { store, evidenceProvider, rule, dryRun, operationIds } = options;
  validateReconciliationRule(rule);

  const allOperations = await store.listOperations();
  const operations = operationIds
    ? allOperations.filter((op) => operationIds.includes(op.id))
    : allOperations;

  const results: ReconciliationResult[] = [];
  let mismatches = 0;
  let repaired = 0;
  let skipped = 0;

  for (const operation of operations) {
    const evidence = operation.txHash
      ? await evidenceProvider.getTransactionEvidence(operation.txHash, rule)
      : {
          txHash: null,
          txStatus: "missing" as const,
          ledger: null,
          eventMatched: false,
          networkPassphrase: rule.networkPassphrase,
          rpcUrl: rule.rpcUrl,
          contractId: rule.contractId,
          finality: "unknown" as const,
          detail: "Operation has no transaction hash",
        };

    const derived = deriveReconciledStatus(operation, evidence, rule);
    const changed = derived.status !== operation.status;
    const safeToApply = changed && derived.safeToApply;

    if (changed) mismatches += 1;

    if (safeToApply && !dryRun) {
      const now = new Date().toISOString();
      await store.updateOperationStatus(operation.id, derived.status, {
        confirmedAt: derived.status === "confirmed" ? now : operation.confirmedAt,
        failureReason:
          derived.status === "failed" ? derived.reason : operation.failureReason,
        updatedAt: now,
      });
      await store.appendAuditLog({
        id: randomUUID(),
        operationId: operation.id,
        action: "reconcile",
        previousStatus: operation.status,
        newStatus: derived.status,
        reason: derived.reason,
        evidence,
        createdAt: now,
      });
      repaired += 1;
    } else if (changed && !safeToApply) {
      skipped += 1;
    }

    results.push({
      operationId: operation.id,
      kind: operation.kind,
      previousStatus: operation.status,
      newStatus: derived.status,
      changed,
      safeToApply,
      reason: derived.reason,
      evidence,
    });
  }

  return {
    dryRun,
    rule,
    results,
    mismatches,
    repaired,
    skipped,
  };
}

export function formatReconciliationReport(report: ReconciliationReport): string {
  const lines: string[] = [];
  lines.push(
    `Reconciliation ${report.dryRun ? "(dry-run)" : "(applied)"} for ${report.rule.contractId} on ${report.rule.networkPassphrase}`,
  );
  lines.push(
    `Mismatches: ${report.mismatches}, Repaired: ${report.repaired}, Skipped: ${report.skipped}`,
  );
  for (const result of report.results) {
    const status = result.changed
      ? `${result.previousStatus} -> ${result.newStatus}`
      : `${result.previousStatus} (unchanged)`;
    const action = result.safeToApply
      ? report.dryRun
        ? "would repair"
        : "repaired"
      : result.changed
        ? "skipped"
        : "ok";
    lines.push(
      `- ${result.operationId} [${result.kind}] ${status} [${action}]: ${result.reason}`,
    );
  }
  return lines.join("\n");
}
