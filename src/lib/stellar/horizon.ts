/**
 * Horizon client with explicit network configuration, bounded exponential
 * backoff, and degraded-mode semantics for chain-derived reads.
 *
 * Degraded-mode contract (issue #232):
 * - Reads (account, balances, transactions, ledger) may serve cached data
 *   when Horizon is unreachable, but MUST be tagged with freshness metadata
 *   so the dashboard never implies live chain state.
 * - Writes (submitTransaction) MUST fail closed. They are never retried
 *   blindly because submission is non-idempotent; callers must reconcile
 *   using the returned transaction hash before re-submitting.
 */

export interface HorizonConfig {
  /** Horizon base URL, e.g. https://horizon-testnet.stellar.org */
  horizonUrl: string;
  /** Stellar network passphrase (explicit, never inferred). */
  networkPassphrase: string;
  /** Max retry attempts for idempotent reads. */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff. */
  baseDelayMs?: number;
  /** Max delay in ms for exponential backoff. */
  maxDelayMs?: number;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
}

export type Freshness = 'live' | 'cached' | 'stale';

export interface ChainReadResult<T> {
  data: T;
  freshness: Freshness;
  /** ISO timestamp of when the underlying data was fetched from Horizon. */
  fetchedAt: string;
  /** Present when the read fell back to cache or failed. */
  degradedReason?: string;
  /** Number of retry attempts performed. */
  retries: number;
}

export class HorizonUnavailableError extends Error {
  readonly retries: number;
  constructor(message: string, retries: number) {
    super(message);
    this.name = 'HorizonUnavailableError';
    this.retries = retries;
  }
}

export class HorizonWriteError extends Error {
  /** Transaction hash if the submission may have reached the network. */
  readonly txHash?: string;
  /** True when the outcome is unknown and must be reconciled, not retried. */
  readonly outcomeUnknown: boolean;
  constructor(message: string, opts: { txHash?: string; outcomeUnknown: boolean }) {
    super(message);
    this.name = 'HorizonWriteError';
    this.txHash = opts.txHash;
    this.outcomeUnknown = opts.outcomeUnknown;
  }
}

interface CacheEntry<T> {
  data: T;
  fetchedAt: string;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 4000;
const DEFAULT_TIMEOUT_MS = 10000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bounded exponential backoff delay: base * 2^attempt, capped at maxDelayMs. */
export function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const raw = baseDelayMs * Math.pow(2, attempt);
  return Math.min(raw, maxDelayMs);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export class HorizonClient {
  private readonly config: Required<HorizonConfig>;
  private readonly cache = new Map<string, CacheEntry<unknown>>();

  constructor(config: HorizonConfig) {
    if (!config.horizonUrl) throw new Error('horizonUrl is required');
    if (!config.networkPassphrase) throw new Error('networkPassphrase is required');
    this.config = {
      horizonUrl: config.horizonUrl.replace(/\/$/, ''),
      networkPassphrase: config.networkPassphrase,
      maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
      baseDelayMs: config.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
      maxDelayMs: config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
  }

  get networkPassphrase(): string {
    return this.config.networkPassphrase;
  }

  get horizonUrl(): string {
    return this.config.horizonUrl;
  }

  /**
   * Idempotent GET with bounded exponential backoff. On exhaustion, falls back
   * to cached data (marked stale) if available; otherwise throws.
   */
  async get<T>(path: string, opts: { allowCache?: boolean } = {}): Promise<ChainReadResult<T>> {
    const allowCache = opts.allowCache ?? true;
    const url = `${this.config.horizonUrl}${path}`;
    let lastError: unknown;
    let retries = 0;

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      if (attempt > 0) {
        retries = attempt;
        await sleep(backoffDelay(attempt - 1, this.config.baseDelayMs, this.config.maxDelayMs));
      }
      try {
        const res = await this.fetchWithTimeout(url);
        if (res.ok) {
          const data = (await res.json()) as T;
          const fetchedAt = new Date().toISOString();
          this.cache.set(path, { data, fetchedAt });
          return { data, freshness: 'live', fetchedAt, retries };
        }
        if (!isRetryableStatus(res.status)) {
          throw new HorizonUnavailableError(
            `Horizon returned ${res.status} for ${path}`,
            retries,
          );
        }
        lastError = new Error(`Horizon returned ${res.status}`);
      } catch (err) {
        if (err instanceof HorizonUnavailableError) throw err;
        lastError = err;
      }
    }

    const cached = this.cache.get(path) as CacheEntry<T> | undefined;
    if (allowCache && cached) {
      return {
        data: cached.data,
        freshness: 'stale',
        fetchedAt: cached.fetchedAt,
        degradedReason: lastError instanceof Error ? lastError.message : 'Horizon unavailable',
        retries,
      };
    }
    throw new HorizonUnavailableError(
      `Horizon unavailable for ${path}: ${lastError instanceof Error ? lastError.message : 'unknown error'}`,
      retries,
    );
  }

  /**
   * Non-idempotent write. Fails closed and is NEVER retried automatically.
   * If the request times out after the transaction may have been accepted,
   * throws HorizonWriteError with outcomeUnknown=true so callers reconcile
   * by tx hash instead of re-submitting (prevents duplicate business effects).
   */
  async submitTransaction(signedXdr: string, txHash: string): Promise<{ hash: string; ledger?: number }> {
    const url = `${this.config.horizonUrl}/transactions`;
    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ tx: signedXdr }).toString(),
      });
    } catch (err) {
      // Network failure/timeout: outcome unknown, do not retry.
      throw new HorizonWriteError(
        `Transaction submission outcome unknown: ${err instanceof Error ? err.message : 'network error'}`,
        { txHash, outcomeUnknown: true },
      );
    }

    if (res.ok) {
      const body = (await res.json()) as { hash: string; ledger?: number };
      return { hash: body.hash ?? txHash, ledger: body.ledger };
    }

    // 5xx/429 may mean the tx was accepted but response lost; treat as unknown.
    if (isRetryableStatus(res.status)) {
      throw new HorizonWriteError(
        `Transaction submission returned ${res.status}; outcome unknown`,
        { txHash, outcomeUnknown: true },
      );
    }

    // 4xx: definitively rejected, safe to surface as failed.
    const text = await res.text().catch(() => '');
    throw new HorizonWriteError(
      `Transaction rejected (${res.status}): ${text}`,
      { txHash, outcomeUnknown: false },
    );
  }

  /**
   * Reconcile a submitted transaction by hash. Used after outcomeUnknown
   * errors to determine finality without re-submitting.
   */
  async getTransaction(txHash: string): Promise<ChainReadResult<{ hash: string; ledger?: number; successful?: boolean } | null>> {
    return this.get(`/transactions/${encodeURIComponent(txHash)}`, { allowCache: false });
  }

  private async fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
