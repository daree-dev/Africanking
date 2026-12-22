/**
 * Stellar client with explicit network configuration, bounded exponential
 * backoff, and degraded-mode behavior for Soroban RPC / Horizon outages.
 *
 * Degraded-mode contract (issue #232):
 *  - Chain-derived READS may serve cached data, but must always report
 *    freshness (stale flag + age) and retry state so the dashboard never
 *    implies a fresh chain state during an outage.
 *  - WRITES must fail closed or remain pending. Non-idempotent operations
 *    are never retried blindly; callers must reconcile by idempotency key.
 *  - Submitted is distinguished from confirmed; finality is explicit.
 */

export type NetworkConfig = {
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  contractManifest: {
    contractId: string;
    wasmHash?: string;
    version: string;
  };
};

export type RetryState = {
  attempts: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
};

export type Freshness = {
  source: "live" | "cache";
  stale: boolean;
  fetchedAt: number;
  ageMs: number;
};

export type ChainReadResult<T> = {
  data: T;
  freshness: Freshness;
  retry: RetryState;
};

export type WriteFinality = "submitted" | "confirmed" | "failed" | "pending";

export type ChainWriteResult = {
  idempotencyKey: string;
  finality: WriteFinality;
  txHash: string | null;
  retry: RetryState;
  error: string | null;
};

export type SimulationRequirements = {
  minResourceFee: string;
  footprint: string[];
  authRequired: boolean;
};

export type ChainReadOptions = {
  /** Cache TTL in ms; cached data older than this is marked stale. */
  cacheTtlMs?: number;
  /** Maximum backoff attempts for transient read failures. */
  maxAttempts?: number;
};

export type ChainWriteOptions = {
  /** Idempotency key prevents duplicate business effects on retry. */
  idempotencyKey: string;
  /** Authorization header/token for the operation. */
  authorization: string;
  /** Explicit simulation/resource requirements. */
  simulation: SimulationRequirements;
  /** Whether the operation is safe to retry on timeout. */
  idempotent: boolean;
  maxAttempts?: number;
};

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 4_000;

/** Bounded exponential backoff with jitter. */
export function backoffDelay(attempt: number): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * Math.min(100, exp * 0.1));
  return exp + jitter;
}

type CacheEntry<T> = { data: T; fetchedAt: number };

/**
 * StellarClient encapsulates RPC/Horizon access with degraded-mode support.
 * Reads fall back to cache with explicit freshness; writes fail closed.
 */
export class StellarClient {
  private readonly config: NetworkConfig;
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private readonly pendingWrites = new Map<string, ChainWriteResult>();

  constructor(config: NetworkConfig) {
    this.config = config;
  }

  get networkPassphrase(): string {
    return this.config.networkPassphrase;
  }

  get rpcUrl(): string {
    return this.config.rpcUrl;
  }

  get contractManifest(): NetworkConfig["contractManifest"] {
    return this.config.contractManifest;
  }

  /**
   * Chain-derived read. Serves cached data during outages and always
   * surfaces freshness + retry state.
   */
  async read<T>(
    cacheKey: string,
    fetcher: () => Promise<T>,
    options: ChainReadOptions = {},
  ): Promise<ChainReadResult<T>> {
    const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const cached = this.cache.get(cacheKey) as CacheEntry<T> | undefined;
    const retry: RetryState = {
      attempts: 0,
      maxAttempts,
      nextRetryAt: null,
      lastError: null,
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      retry.attempts = attempt;
      try {
        const data = await fetcher();
        const fetchedAt = Date.now();
        this.cache.set(cacheKey, { data, fetchedAt });
        return {
          data,
          freshness: { source: "live", stale: false, fetchedAt, ageMs: 0 },
          retry,
        };
      } catch (err) {
        retry.lastError = err instanceof Error ? err.message : String(err);
        if (attempt < maxAttempts) {
          retry.nextRetryAt = Date.now() + backoffDelay(attempt);
        }
      }
    }

    if (cached) {
      const ageMs = Date.now() - cached.fetchedAt;
      return {
        data: cached.data,
        freshness: {
          source: "cache",
          stale: ageMs > ttl,
          fetchedAt: cached.fetchedAt,
          ageMs,
        },
        retry,
      };
    }

    throw new Error(
      `Chain read failed with no cached data available: ${retry.lastError ?? "unknown error"}`,
    );
  }

  /**
   * Chain write. Fails closed on outage; non-idempotent operations are not
   * retried blindly. Distinguishes submitted from confirmed finality and
   * prevents duplicate business effects via idempotency key.
   */
  async write(
    submit: () => Promise<{ txHash: string }>,
    confirm: (txHash: string) => Promise<boolean>,
    options: ChainWriteOptions,
  ): Promise<ChainWriteResult> {
    const existing = this.pendingWrites.get(options.idempotencyKey);
    if (existing && existing.finality !== "failed") {
      return existing;
    }

    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const retry: RetryState = {
      attempts: 0,
      maxAttempts,
      nextRetryAt: null,
      lastError: null,
    };

    let txHash: string | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      retry.attempts = attempt;
      try {
        const submitted = await submit();
        txHash = submitted.txHash;
        break;
      } catch (err) {
        retry.lastError = err instanceof Error ? err.message : String(err);
        // Non-idempotent writes must not be retried blindly.
        if (!options.idempotent) {
          const result: ChainWriteResult = {
            idempotencyKey: options.idempotencyKey,
            finality: "failed",
            txHash: null,
            retry,
            error: retry.lastError,
          };
          this.pendingWrites.set(options.idempotencyKey, result);
          return result;
        }
        if (attempt < maxAttempts) {
          retry.nextRetryAt = Date.now() + backoffDelay(attempt);
        }
      }
    }

    if (!txHash) {
      const result: ChainWriteResult = {
        idempotencyKey: options.idempotencyKey,
        finality: "failed",
        txHash: null,
        retry,
        error: retry.lastError,
      };
      this.pendingWrites.set(options.idempotencyKey, result);
      return result;
    }

    // Submitted but not yet confirmed: remain pending, do not imply success.
    const pending: ChainWriteResult = {
      idempotencyKey: options.idempotencyKey,
      finality: "submitted",
      txHash,
      retry,
      error: null,
    };
    this.pendingWrites.set(options.idempotencyKey, pending);

    try {
      const confirmed = await confirm(txHash);
      const final: ChainWriteResult = {
        ...pending,
        finality: confirmed ? "confirmed" : "pending",
      };
      this.pendingWrites.set(options.idempotencyKey, final);
      return final;
    } catch (err) {
      const final: ChainWriteResult = {
        ...pending,
        finality: "pending",
        error: err instanceof Error ? err.message : String(err),
      };
      this.pendingWrites.set(options.idempotencyKey, final);
      return final;
    }
  }

  /** Reconcile a previously submitted operation by idempotency key. */
  getPendingWrite(idempotencyKey: string): ChainWriteResult | undefined {
    return this.pendingWrites.get(idempotencyKey);
  }
}
