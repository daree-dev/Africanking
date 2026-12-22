import { createHash } from "crypto";

/**
 * Stellar reconciliation helpers (issue #228).
 *
 * Reconciles persisted database operation states against finalized ledger
 * evidence from the configured network. All network parameters (RPC endpoint,
 * network passphrase, contract manifest) are explicit so operators can verify
 * which network evidence was used.
 */

export type OperationStatus =
  | "pending"
  | "submitted"
  | "confirmed"
  | "failed";

export interface PersistedOperation {
  id: string;
  /** Business effect kind, e.g. "mint" or "allocation". */
  kind: string;
  status: OperationStatus;
  /** Transaction hash submitted for this operation, if any. */
  txHash?: string;
  /** Idempotency key used to prevent duplicate business effects on retry. */
  idempotencyKey?: string;
  /** Derived state fields that may be safely corrected. */
  derived?: Record<string, unknown>;
}

export interface NetworkConfig {
  rpcUrl: string;
  networkPassphrase: string;
  /** Contract manifest (contract id -> wasm hash) used to validate evidence. */
  contractManifest: Record<string, string>;
}

export interface FinalizedTxEvidence {
  txHash: string;
  /** Finalized ledger sequence the transaction was included in. */
  ledger: number;
  /** Whether the transaction succeeded on-chain. */
  successful: boolean;
  /** Contract events emitted by the transaction. */
  events: Array<{
    contractId: string;
    type: string;
    /** Business effect kind this event represents, if any. */
    effectKind?: string;
  }>;
}

export type ReconciliationOutcome =
  | "confirmed"
  | "failed"
  | "missing"
  | "conflicting";

export interface ReconciliationResult {
  operationId: string;
  previousStatus: OperationStatus;
  outcome: ReconciliationOutcome;
  /** New status to persist, or undefined when no safe correction applies. */
  nextStatus?: OperationStatus;
  /** Whether the derived state was safely corrected. */
  corrected: boolean;
  /** Human-readable explanation for operators. */
  reason: string;
  /** Prior values preserved for the audit log. */
  audit: {
    previousStatus: OperationStatus;
    previousDerived?: Record<string, unknown>;
    evidence?: FinalizedTxEvidence;
  };
}

export interface ReconciliationReport {
  network: NetworkConfig;
  dryRun: boolean;
  results: ReconciliationResult[];
  summary: {
    confirmed: number;
    failed: number;
    missing: number;
    conflicting: number;
    corrected: number;
  };
}

/**
 * Deterministic idempotency key for a business effect so timeout/retry
 * recovery cannot duplicate effects. Derived from network + operation identity.
 */
export function deriveIdempotencyKey(
  network: NetworkConfig,
  operation: Pick<PersistedOperation, "id" | "kind">,
): string {
  return createHash("sha256")
    .update(`${network.networkPassphrase}:${operation.kind}:${operation.id}`)
    .digest("hex");
}

/**
 * Classify finalized evidence for a single operation. Pure and deterministic so
 * it can be exercised with fixtures.
 */
export function reconcileOperation(
  network: NetworkConfig,
  operation: PersistedOperation,
  evidence: FinalizedTxEvidence | undefined,
): ReconciliationResult {
  const audit = {
    previousStatus: operation.status,
    previousDerived: operation.derived,
    evidence,
  };

  if (!evidence) {
    return {
      operationId: operation.id,
      previousStatus: operation.status,
      outcome: "missing",
      corrected: false,
      reason: "No finalized transaction evidence found for operation.",
      audit,
    };
  }

  // Validate evidence belongs to a known contract in the manifest.
  const unknownContracts = evidence.events.filter(
    (e) => !(e.contractId in network.contractManifest),
  );
  if (unknownContracts.length > 0) {
    return {
      operationId: operation.id,
      previousStatus: operation.status,
      outcome: "conflicting",
      corrected: false,
      reason: `Evidence references contracts not in manifest: ${unknownContracts
        .map((e) => e.contractId)
        .join(", ")}.`,
      audit,
    };
  }

  // Conflicting: transaction failed but events claim the effect completed.
  const effectEvents = evidence.events.filter(
    (e) => e.effectKind === operation.kind,
  );
  if (!evidence.successful && effectEvents.length > 0) {
    return {
      operationId: operation.id,
      previousStatus: operation.status,
      outcome: "conflicting",
      corrected: false,
      reason:
        "Transaction failed on-chain but emitted completion events; manual review required.",
      audit,
    };
  }

  if (evidence.successful) {
    const nextStatus: OperationStatus = "confirmed";
    const corrected = operation.status !== nextStatus;
    return {
      operationId: operation.id,
      previousStatus: operation.status,
      outcome: "confirmed",
      nextStatus,
      corrected,
      reason: corrected
        ? `Marked confirmed from finalized ledger ${evidence.ledger}.`
        : "Already confirmed; no change.",
      audit,
    };
  }

  const nextStatus: OperationStatus = "failed";
  const corrected = operation.status !== nextStatus;
  return {
    operationId: operation.id,
    previousStatus: operation.status,
    outcome: "failed",
    nextStatus,
    corrected,
    reason: corrected
      ? `Marked failed from finalized ledger ${evidence.ledger}.`
      : "Already failed; no change.",
    audit,
  };
}

/**
 * Reconcile a batch of operations. When dryRun is true, no corrections are
 * applied (nextStatus is reported but corrected is false) so operators can
 * review per-operation output before persisting.
 */
export function reconcileOperations(
  network: NetworkConfig,
  operations: PersistedOperation[],
  evidenceByTxHash: Record<string, FinalizedTxEvidence | undefined>,
  options: { dryRun?: boolean } = {},
): ReconciliationReport {
  const dryRun = options.dryRun ?? true;
  const results = operations.map((op) => {
    const evidence = op.txHash ? evidenceByTxHash[op.txHash] : undefined;
    const result = reconcileOperation(network, op, evidence);
    if (dryRun && result.corrected) {
      return { ...result, corrected: false };
    }
    return result;
  });

  const summary = {
    confirmed: results.filter((r) => r.outcome === "confirmed").length,
    failed: results.filter((r) => r.outcome === "failed").length,
    missing: results.filter((r) => r.outcome === "missing").length,
    conflicting: results.filter((r) => r.outcome === "conflicting").length,
    corrected: results.filter((r) => r.corrected).length,
  };

  return { network, dryRun, results, summary };
}
