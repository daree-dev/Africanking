import { createHash } from 'crypto';

/**
 * Stellar operation reconciliation against finalized ledger data.
 *
 * Rules (all evidence is scoped to the configured network):
 *  - A database row may only be marked `confirmed` when a finalized transaction
 *    on the configured network passphrase contains a successful operation whose
 *    event evidence matches the row's business intent (mint/allocation).
 *  - A row claiming `confirmed` whose transaction is finalized but failed, or
 *    whose transaction is missing from finalized ledger data, is a mismatch and
 *    is safely reverted to `failed` / `pending` respectively.
 *  - Conflicting evidence (multiple finalized transactions for the same intent,
 *    or a confirmed row whose evidence disagrees) is reported but never
 *    auto-corrected.
 *  - Submitted-but-unfinalized transactions are never treated as confirmed, and
 *    retries reuse the same idempotency key so business effects cannot duplicate.
 */

export type OperationState = 'pending' | 'submitted' | 'confirmed' | 'failed';

export type ReconciliationAction =
  | 'noop'
  | 'confirm'
  | 'revert_to_failed'
  | 'revert_to_pending'
  | 'conflict';

export interface NetworkConfig {
  /** Stellar network passphrase the evidence must belong to. */
  networkPassphrase: string;
  /** Soroban RPC endpoint used to fetch finalized ledger data. */
  rpcUrl: string;
  /** Contract manifest (contract id + wasm hash) the operation targets. */
  contractManifest: { contractId: string; wasmHash: string };
  /** Authorization scope required to read ledger evidence. */
  authorization: { actor: string; scopes: string[] };
  /** Explicit finality: minimum ledger sequence considered finalized. */
  finality: { minLedgerSequence: number };
}

export interface OperationRecord {
  id: string;
  /** Business intent key; retries must reuse this to avoid duplicate effects. */
  idempotencyKey: string;
  kind: 'mint' | 'allocation';
  state: OperationState;
  /** Transaction hash submitted for this operation, if any. */
  txHash?: string;
  /** Ledger sequence the operation was submitted at, if known. */
  submittedLedger?: number;
  /** Resource requirements captured at simulation time. */
  simulation?: { resourceFee: string; minResourceFee: string };
  /** Derived business state that reconciliation may safely correct. */
  derived?: { creditedAmount?: string; recipient?: string };
}

export interface FinalizedTransaction {
  hash: string;
  networkPassphrase: string;
  ledgerSequence: number;
  successful: boolean;
  contractId: string;
  wasmHash: string;
  idempotencyKey: string;
  events: Array<{ type: string; idempotencyKey: string; amount?: string; recipient?: string }>;
}

export interface AuditEntry {
  operationId: string;
  action: ReconciliationAction;
  previousState: OperationState;
  nextState: OperationState;
  previousDerived?: OperationRecord['derived'];
  nextDerived?: OperationRecord['derived'];
  evidenceTxHash?: string;
  reason: string;
}

export interface ReconciliationResult {
  operationId: string;
  action: ReconciliationAction;
  previousState: OperationState;
  nextState: OperationState;
  evidenceTxHash?: string;
  reason: string;
}

export interface ReconciliationReport {
  dryRun: boolean;
  networkPassphrase: string;
  rpcUrl: string;
  results: ReconciliationResult[];
  audit: AuditEntry[];
}

export interface LedgerEvidenceSource {
  /** Fetch finalized transactions for the configured network. */
  fetchFinalizedTransactions(config: NetworkConfig): Promise<FinalizedTransaction[]>;
}

function isFinalized(tx: FinalizedTransaction, config: NetworkConfig): boolean {
  return (
    tx.networkPassphrase === config.networkPassphrase &&
    tx.ledgerSequence >= config.finality.minLedgerSequence
  );
}

function matchesManifest(tx: FinalizedTransaction, config: NetworkConfig): boolean {
  return (
    tx.contractId === config.contractManifest.contractId &&
    tx.wasmHash === config.contractManifest.wasmHash
  );
}

function hasMatchingEvent(tx: FinalizedTransaction, op: OperationRecord): boolean {
  return tx.events.some(
    (event) =>
      event.idempotencyKey === op.idempotencyKey &&
      (op.derived?.creditedAmount === undefined ||
        event.amount === op.derived.creditedAmount) &&
      (op.derived?.recipient === undefined || event.recipient === op.derived.recipient),
  );
}

function evidenceFor(
  op: OperationRecord,
  transactions: FinalizedTransaction[],
  config: NetworkConfig,
): FinalizedTransaction[] {
  return transactions.filter(
    (tx) =>
      isFinalized(tx, config) &&
      matchesManifest(tx, config) &&
      tx.idempotencyKey === op.idempotencyKey,
  );
}

/**
 * Reconcile a single operation against finalized ledger evidence.
 * Returns the safe action and the derived state to persist.
 */
export function reconcileOperation(
  op: OperationRecord,
  transactions: FinalizedTransaction[],
  config: NetworkConfig,
): { result: ReconciliationResult; nextDerived?: OperationRecord['derived'] } {
  const evidence = evidenceFor(op, transactions, config);

  if (evidence.length > 1) {
    return {
      result: {
        operationId: op.id,
        action: 'conflict',
        previousState: op.state,
        nextState: op.state,
        reason: `multiple finalized transactions (${evidence.length}) for idempotency key ${op.idempotencyKey}`,
      },
    };
  }

  const tx = evidence[0];

  if (!tx) {
    if (op.state === 'confirmed') {
      return {
        result: {
          operationId: op.id,
          action: 'revert_to_pending',
          previousState: op.state,
          nextState: 'pending',
          reason: 'confirmed row has no finalized transaction evidence on configured network',
        },
      };
    }
    return {
      result: {
        operationId: op.id,
        action: 'noop',
        previousState: op.state,
        nextState: op.state,
        reason: 'no finalized evidence yet; submitted operations remain unconfirmed',
      },
    };
  }

  if (!tx.successful) {
    if (op.state === 'confirmed') {
      return {
        result: {
          operationId: op.id,
          action: 'revert_to_failed',
          previousState: op.state,
          nextState: 'failed',
          evidenceTxHash: tx.hash,
          reason: 'finalized transaction failed on network',
        },
      };
    }
    return {
      result: {
        operationId: op.id,
        action: 'noop',
        previousState: op.state,
        nextState: op.state,
        evidenceTxHash: tx.hash,
        reason: 'finalized transaction failed; state already reflects failure',
      },
    };
  }

  if (!hasMatchingEvent(tx, op)) {
    return {
      result: {
        operationId: op.id,
        action: 'conflict',
        previousState: op.state,
        nextState: op.state,
        evidenceTxHash: tx.hash,
        reason: 'finalized transaction event evidence does not match operation intent',
      },
    };
  }

  if (op.state === 'confirmed') {
    return {
      result: {
        operationId: op.id,
        action: 'noop',
        previousState: op.state,
        nextState: op.state,
        evidenceTxHash: tx.hash,
        reason: 'confirmed state matches finalized evidence',
      },
    };
  }

  const event = tx.events.find((e) => e.idempotencyKey === op.idempotencyKey);
  const nextDerived: OperationRecord['derived'] = {
    ...op.derived,
    ...(event?.amount !== undefined ? { creditedAmount: event.amount } : {}),
    ...(event?.recipient !== undefined ? { recipient: event.recipient } : {}),
  };

  return {
    result: {
      operationId: op.id,
      action: 'confirm',
      previousState: op.state,
      nextState: 'confirmed',
      evidenceTxHash: tx.hash,
      reason: 'finalized successful transaction matches operation intent',
    },
    nextDerived,
  };
}

/**
 * Reconcile all operations. In dry-run mode no state is mutated and the report
 * describes what would change; audit entries always preserve prior values.
 */
export async function reconcileOperations(
  operations: OperationRecord[],
  config: NetworkConfig,
  source: LedgerEvidenceSource,
  options: { dryRun: boolean },
): Promise<ReconciliationReport> {
  const transactions = await source.fetchFinalizedTransactions(config);
  const results: ReconciliationResult[] = [];
  const audit: AuditEntry[] = [];

  for (const op of operations) {
    const { result, nextDerived } = reconcileOperation(op, transactions, config);
    results.push(result);

    if (result.action !== 'noop') {
      audit.push({
        operationId: op.id,
        action: result.action,
        previousState: result.previousState,
        nextState: result.nextState,
        previousDerived: op.derived,
        nextDerived,
        evidenceTxHash: result.evidenceTxHash,
        reason: result.reason,
      });
    }

    if (!options.dryRun && result.action !== 'noop' && result.action !== 'conflict') {
      op.state = result.nextState;
      if (nextDerived) {
        op.derived = nextDerived;
      }
    }
  }

  return {
    dryRun: options.dryRun,
    networkPassphrase: config.networkPassphrase,
    rpcUrl: config.rpcUrl,
    results,
    audit,
  };
}

/**
 * Deterministic idempotency key for a business intent. Retries and timeout
 * recovery must reuse this key so the network cannot apply the effect twice.
 */
export function deriveIdempotencyKey(
  kind: OperationRecord['kind'],
  recipient: string,
  amount: string,
  nonce: string,
): string {
  return createHash('sha256')
    .update(`${kind}:${recipient}:${amount}:${nonce}`)
    .digest('hex');
}
