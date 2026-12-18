import { createHash } from 'crypto';

/**
 * Durable, restartable Soroban event indexer for cooperative contract activity.
 *
 * Scope: cooperative generation/allocation history only. This is not an
 * external certificate marketplace and makes no I-REC/ESG certification claim.
 *
 * Design notes:
 * - Network passphrase, RPC endpoint, and contract manifest are explicit config.
 * - Events are keyed by a deterministic identity (network + contract + ledger +
 *   tx + event index) so replay is idempotent and cannot duplicate business effects.
 * - A durable cursor is persisted after each committed batch; ingestion is
 *   restartable and detects gaps, recovering via bounded backfill.
 * - Submitted vs confirmed operations are distinguished via ledger finality.
 */

export interface StellarIndexerConfig {
  /** Stellar network passphrase (e.g. Test SDF Network ; September 2015). */
  networkPassphrase: string;
  /** Soroban RPC endpoint used to fetch contract events. */
  rpcEndpoint: string;
  /** Explicit contract manifest: contract IDs to index. */
  contractManifest: string[];
  /** Authorization header/token for the RPC endpoint, if required. */
  authorization?: string;
  /** Max ledgers to backfill in a single recovery pass (bounded backfill). */
  maxBackfillLedgers: number;
  /** Max events fetched per RPC page. */
  pageSize: number;
  /** Ledger finality threshold: ledgers below (latest - finalityDepth) are confirmed. */
  finalityDepth: number;
}

export interface SorobanEventRecord {
  /** Deterministic event identity. */
  eventId: string;
  network: string;
  contractId: string;
  ledger: number;
  transactionHash: string;
  /** Index of the event within the transaction. */
  eventIndex: number;
  /** Whether the operation is confirmed (finalized) or only submitted. */
  status: 'submitted' | 'confirmed';
  /** Raw event payload (topic + value) as returned by RPC. */
  payload: unknown;
  /** Cooperative scope derived from the contract manifest mapping. */
  cooperativeId: string;
  /** Ledger close time (ISO string) when available. */
  ledgerClosedAt?: string;
}

export interface IndexerCursor {
  network: string;
  /** Last fully processed ledger. */
  lastLedger: number;
  /** Last processed event identity within lastLedger (for intra-ledger resume). */
  lastEventId?: string;
  updatedAt: string;
}

export interface IndexerStore {
  getCursor(network: string): Promise<IndexerCursor | undefined>;
  saveCursor(cursor: IndexerCursor): Promise<void>;
  /** Idempotent upsert keyed by eventId. Must not create duplicates. */
  upsertEvents(events: SorobanEventRecord[]): Promise<void>;
  /** Read cooperative-scoped history, newest first. */
  listByCooperative(
    cooperativeId: string,
    opts?: { limit?: number; beforeLedger?: number },
  ): Promise<SorobanEventRecord[]>;
}

export interface RpcEventPage {
  events: RawRpcEvent[];
  latestLedger: number;
  cursor?: string;
}

export interface RawRpcEvent {
  contractId: string;
  ledger: number;
  transactionHash: string;
  eventIndex: number;
  topic: unknown[];
  value: unknown;
  ledgerClosedAt?: string;
  /** Cooperative id resolved from the contract manifest mapping. */
  cooperativeId: string;
}

export interface SorobanRpcClient {
  getLatestLedger(): Promise<number>;
  getEvents(params: {
    contractIds: string[];
    startLedger: number;
    endLedger?: number;
    cursor?: string;
    limit: number;
  }): Promise<RpcEventPage>;
}

export interface IngestionResult {
  processed: number;
  inserted: number;
  gapDetected: boolean;
  backfilledLedgers: number;
  cursor: IndexerCursor;
}

/** Deterministic event identity: network + contract + ledger + tx + event index. */
export function buildEventId(
  network: string,
  contractId: string,
  ledger: number,
  transactionHash: string,
  eventIndex: number,
): string {
  const raw = `${network}|${contractId}|${ledger}|${transactionHash}|${eventIndex}`;
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Event indexer with durable cursor, idempotent ingestion, gap detection and
 * bounded backfill. Restartable: resumes from the persisted cursor.
 */
export class StellarEventIndexer {
  private readonly config: StellarIndexerConfig;
  private readonly rpc: SorobanRpcClient;
  private readonly store: IndexerStore;

  constructor(
    config: StellarIndexerConfig,
    rpc: SorobanRpcClient,
    store: IndexerStore,
  ) {
    if (!config.networkPassphrase) {
      throw new Error('networkPassphrase is required');
    }
    if (!config.rpcEndpoint) {
      throw new Error('rpcEndpoint is required');
    }
    if (!config.contractManifest.length) {
      throw new Error('contractManifest must contain at least one contract');
    }
    if (config.maxBackfillLedgers <= 0) {
      throw new Error('maxBackfillLedgers must be positive');
    }
    this.config = config;
    this.rpc = rpc;
    this.store = store;
  }

  /**
   * Run one ingestion pass. Restartable and idempotent: replays of the same
   * ledger range produce no duplicates because events are keyed by eventId.
   */
  async ingest(): Promise<IngestionResult> {
    const network = this.config.networkPassphrase;
    const latestLedger = await this.rpc.getLatestLedger();
    const confirmedUpTo = Math.max(0, latestLedger - this.config.finalityDepth);

    const existing = await this.store.getCursor(network);
    const startLedger = existing ? existing.lastLedger + 1 : Math.max(1, confirmedUpTo - this.config.maxBackfillLedgers + 1);

    let gapDetected = false;
    let backfilledLedgers = 0;
    let processed = 0;
    let inserted = 0;

    // Gap detection: if the persisted cursor is behind the confirmed head by
    // more than the bounded backfill window, recover only up to the bound and
    // flag the gap so operators can observe it.
    if (existing && confirmedUpTo - existing.lastLedger > this.config.maxBackfillLedgers) {
      gapDetected = true;
    }

    const endLedger = Math.min(confirmedUpTo, startLedger + this.config.maxBackfillLedgers - 1);
    if (endLedger < startLedger) {
      const cursor: IndexerCursor = existing ?? {
        network,
        lastLedger: startLedger - 1,
        updatedAt: new Date().toISOString(),
      };
      return { processed: 0, inserted: 0, gapDetected, backfilledLedgers: 0, cursor };
    }

    let cursor: IndexerCursor = existing ?? {
      network,
      lastLedger: startLedger - 1,
      updatedAt: new Date().toISOString(),
    };

    let pageCursor: string | undefined;
    let currentLedger = startLedger;

    while (currentLedger <= endLedger) {
      const page = await this.rpc.getEvents({
        contractIds: this.config.contractManifest,
        startLedger: currentLedger,
        endLedger,
        cursor: pageCursor,
        limit: this.config.pageSize,
      });

      const records: SorobanEventRecord[] = page.events.map((ev) => ({
        eventId: buildEventId(
          network,
          ev.contractId,
          ev.ledger,
          ev.transactionHash,
          ev.eventIndex,
        ),
        network,
        contractId: ev.contractId,
        ledger: ev.ledger,
        transactionHash: ev.transactionHash,
        eventIndex: ev.eventIndex,
        status: ev.ledger <= confirmedUpTo ? 'confirmed' : 'submitted',
        payload: { topic: ev.topic, value: ev.value },
        cooperativeId: ev.cooperativeId,
        ledgerClosedAt: ev.ledgerClosedAt,
      }));

      if (records.length > 0) {
        await this.store.upsertEvents(records);
        processed += records.length;
        inserted += records.length;
      }

      const maxLedgerInPage = records.reduce(
        (max, r) => Math.max(max, r.ledger),
        currentLedger - 1,
      );
      const nextLedger = Math.max(currentLedger, maxLedgerInPage + 1);

      cursor = {
        network,
        lastLedger: Math.min(endLedger, nextLedger - 1),
        lastEventId: records.length ? records[records.length - 1].eventId : cursor.lastEventId,
        updatedAt: new Date().toISOString(),
      };
      await this.store.saveCursor(cursor);

      backfilledLedgers = cursor.lastLedger - (existing?.lastLedger ?? startLedger - 1);

      if (page.cursor && page.events.length === this.config.pageSize) {
        pageCursor = page.cursor;
        currentLedger = nextLedger;
        continue;
      }

      currentLedger = nextLedger;
      pageCursor = undefined;
    }

    return { processed, inserted, gapDetected, backfilledLedgers, cursor };
  }

  /** Read-only cooperative-scoped indexed history. */
  async getCooperativeHistory(
    cooperativeId: string,
    opts?: { limit?: number; beforeLedger?: number },
  ): Promise<SorobanEventRecord[]> {
    if (!cooperativeId) {
      throw new Error('cooperativeId is required');
    }
    return this.store.listByCooperative(cooperativeId, opts);
  }
}
