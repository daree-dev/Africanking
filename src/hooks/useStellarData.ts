import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Stellar network configuration made explicit for every chain-derived read/write.
 * Network passphrase, RPC endpoint, and contract manifest are required so that
 * callers cannot silently target the wrong network or contract.
 */
export interface StellarNetworkConfig {
  networkPassphrase: string;
  rpcEndpoint: string;
  horizonEndpoint?: string;
  contractManifest: {
    contractId: string;
    /** Optional manifest version/hash for auditability. */
    version?: string;
  };
}

/**
 * Freshness/retry state surfaced to the dashboard for chain-derived data.
 */
export type ChainFreshness = 'fresh' | 'stale' | 'unavailable';

export interface ChainRetryState {
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
}

/**
 * Distinguishes submitted from confirmed operations so timeout/retry recovery
 * cannot duplicate business effects.
 */
export type OperationStatus =
  | 'idle'
  | 'simulating'
  | 'submitted'
  | 'confirmed'
  | 'pending'
  | 'failed';

export interface ChainOperationState {
  status: OperationStatus;
  /** Idempotency key used to prevent duplicate business effects on retry. */
  idempotencyKey: string | null;
  txHash: string | null;
  /** Explicit finality: submitted != confirmed. */
  finality: 'unsubmitted' | 'submitted' | 'confirmed' | 'failed';
  error: string | null;
}

/**
 * Reads that may serve cached data during an outage. Writes are intentionally
 * excluded: they must fail closed or remain pending until confirmed.
 */
export const CACHEABLE_READS = [
  'getAccountBalance',
  'getGenerationCredits',
  'getCooperativeMembers',
  'getContractManifest',
] as const;

export type CacheableRead = (typeof CACHEABLE_READS)[number];

/**
 * Writes that must fail closed or remain pending. They are never retried
 * blindly because they are non-idempotent business operations.
 */
export const FAIL_CLOSED_WRITES = [
  'assignGenerationCredit',
  'transferGenerationCredit',
  'revokeGenerationCredit',
] as const;

export type FailClosedWrite = (typeof FAIL_CLOSED_WRITES)[number];

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_ATTEMPTS = 5;

/** Bounded exponential backoff with jitter. */
export function computeBackoffMs(attempt: number): number {
  const exp = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
  const jitter = Math.floor(Math.random() * Math.min(exp, 1_000));
  return Math.min(exp + jitter, MAX_BACKOFF_MS);
}

export interface UseStellarDataOptions {
  config: StellarNetworkConfig;
  /** Optional cache TTL in ms for chain-derived reads. */
  cacheTtlMs?: number;
  /** Injectable fetch for testing; defaults to global fetch. */
  fetcher?: typeof fetch;
}

export interface UseStellarDataResult<T> {
  data: T | null;
  freshness: ChainFreshness;
  retry: ChainRetryState;
  isLoading: boolean;
  error: string | null;
  /** Manually trigger a bounded retry of a cacheable read. */
  retryNow: () => void;
  /** Execute a fail-closed write; never retried blindly. */
  executeWrite: <R>(
    write: FailClosedWrite,
    payload: unknown,
    idempotencyKey: string,
  ) => Promise<ChainOperationState & { result?: R }>;
}

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

/**
 * Hook for chain-derived Stellar data with degraded-mode behavior.
 *
 * - Cacheable reads serve cached data with explicit freshness during outages.
 * - Writes fail closed or remain pending; they are never retried blindly.
 * - Retries use bounded exponential backoff.
 */
export function useStellarData<T = unknown>(
  read: CacheableRead,
  options: UseStellarDataOptions,
): UseStellarDataResult<T> {
  const { config, cacheTtlMs = 60_000, fetcher } = options;
  const [data, setData] = useState<T | null>(null);
  const [freshness, setFreshness] = useState<ChainFreshness>('unavailable');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState<ChainRetryState>({
    attempt: 0,
    maxAttempts: MAX_ATTEMPTS,
    nextRetryAt: null,
    lastError: null,
  });

  const cacheRef = useRef<CacheEntry<T> | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);

  const doFetch = useCallback(async () => {
    const fetchImpl = fetcher ?? fetch;
    setIsLoading(true);
    try {
      const response = await fetchImpl(config.rpcEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: read,
          params: {
            networkPassphrase: config.networkPassphrase,
            contractId: config.contractManifest.contractId,
          },
        }),
      });
      if (!response.ok) {
        throw new Error(`RPC responded with ${response.status}`);
      }
      const json = (await response.json()) as { result?: T; error?: { message?: string } };
      if (json.error) {
        throw new Error(json.error.message ?? 'RPC error');
      }
      const result = json.result as T;
      if (!mountedRef.current) return;
      cacheRef.current = { data: result, fetchedAt: Date.now() };
      setData(result);
      setFreshness('fresh');
      setError(null);
      attemptRef.current = 0;
      setRetry({ attempt: 0, maxAttempts: MAX_ATTEMPTS, nextRetryAt: null, lastError: null });
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err instanceof Error ? err.message : 'Unknown network error';
      setError(message);
      const cached = cacheRef.current;
      if (cached) {
        setData(cached.data);
        const age = Date.now() - cached.fetchedAt;
        setFreshness(age > cacheTtlMs ? 'stale' : 'stale');
      } else {
        setFreshness('unavailable');
      }
      attemptRef.current += 1;
      const attempt = attemptRef.current;
      if (attempt < MAX_ATTEMPTS) {
        const delay = computeBackoffMs(attempt);
        setRetry({
          attempt,
          maxAttempts: MAX_ATTEMPTS,
          nextRetryAt: Date.now() + delay,
          lastError: message,
        });
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          void doFetch();
        }, delay);
      } else {
        setRetry({
          attempt,
          maxAttempts: MAX_ATTEMPTS,
          nextRetryAt: null,
          lastError: message,
        });
      }
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, [config, read, cacheTtlMs, fetcher]);

  useEffect(() => {
    mountedRef.current = true;
    attemptRef.current = 0;
    void doFetch();
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [doFetch]);

  const retryNow = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    attemptRef.current = 0;
    void doFetch();
  }, [doFetch]);

  const executeWrite = useCallback(
    async <R,>(
      write: FailClosedWrite,
      payload: unknown,
      idempotencyKey: string,
    ): Promise<ChainOperationState & { result?: R }> => {
      const fetchImpl = fetcher ?? fetch;
      const base: ChainOperationState = {
        status: 'simulating',
        idempotencyKey,
        txHash: null,
        finality: 'unsubmitted',
        error: null,
      };
      try {
        // Explicit simulation/resource requirements before submission.
        const simResponse = await fetchImpl(config.rpcEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'simulateTransaction',
            params: {
              networkPassphrase: config.networkPassphrase,
              contractId: config.contractManifest.contractId,
              write,
              payload,
              idempotencyKey,
            },
          }),
        });
        if (!simResponse.ok) {
          throw new Error(`Simulation failed with ${simResponse.status}`);
        }
        const simJson = (await simResponse.json()) as { error?: { message?: string } };
        if (simJson.error) {
          throw new Error(simJson.error.message ?? 'Simulation error');
        }

        // Submit once. Never retried blindly; caller must reconcile by idempotencyKey.
        const submitResponse = await fetchImpl(config.rpcEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'sendTransaction',
            params: {
              networkPassphrase: config.networkPassphrase,
              contractId: config.contractManifest.contractId,
              write,
              payload,
              idempotencyKey,
            },
          }),
        });
        if (!submitResponse.ok) {
          throw new Error(`Submission failed with ${submitResponse.status}`);
        }
        const submitJson = (await submitResponse.json()) as {
          result?: { hash?: string; status?: string };
          error?: { message?: string };
        };
        if (submitJson.error) {
          throw new Error(submitJson.error.message ?? 'Submission error');
        }
        const txHash = submitJson.result?.hash ?? null;
        const submitted: ChainOperationState = {
          ...base,
          status: 'submitted',
          txHash,
          finality: 'submitted',
        };
        // Confirmation is a separate step; until confirmed, operation remains pending.
        return { ...submitted, status: 'pending', finality: 'submitted' };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown write error';
        return {
          ...base,
          status: 'failed',
          finality: 'failed',
          error: message,
        };
      }
    },
    [config, fetcher],
  );

  return {
    data,
    freshness,
    retry,
    isLoading,
    error,
    retryNow,
    executeWrite,
  };
}
