/**
 * External telemetry provider polling worker.
 *
 * Design goals (issue #87 / tracker):
 * - Each provider is isolated behind a typed TelemetryProvider adapter.
 * - Per-provider polling intervals, request budgets, and error classification
 *   are declared in ProviderPollingConfig.
 * - Bounded exponential backoff with full jitter prevents retry storms.
 * - A checkpoint (cursor + last-seen timestamp) is persisted *before* the
 *   next-run timestamp advances so a crash replays safely.
 * - Operator-visible state (last_success, next_run, failure_state) is
 *   persisted in a provider_poll_state store.
 * - Duplicate poll responses (same external event ID returned twice) are
 *   silently de-duplicated; callers receive the idempotency outcome.
 *
 * Product note: generation credits are assigned to cooperative members.
 * This module ingests external meter telemetry to support that assignment.
 * It does not issue, transfer, or represent any formal I-REC/ESG certificate.
 */

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/**
 * Terminal errors must NOT be retried; they indicate a permanent rejection
 * (bad credentials, unknown device, schema mismatch, etc.).  The scheduler
 * pauses the provider and surfaces a failure_state so operators can act.
 *
 * Retryable errors (network glitches, 429, 5xx) trigger bounded backoff.
 */
export type ProviderErrorKind =
  | "retryable_network"   // timeout, ECONNRESET, etc.
  | "retryable_rate_limit" // HTTP 429
  | "retryable_server"    // HTTP 5xx
  | "terminal_auth"       // 401 / 403 — credentials invalid or revoked
  | "terminal_not_found"  // 404 — device / resource does not exist
  | "terminal_schema"     // response shape incompatible with adapter
  | "terminal_other";     // any other non-retryable condition

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly status?: number;
  readonly cause?: unknown;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    opts: { status?: number; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.retryable = kind.startsWith("retryable_");
    this.status = opts.status;
    this.cause = opts.cause;
  }
}

/** Classify a raw error (HTTP status object, Error, or unknown) into a ProviderError. */
export function classifyProviderError(raw: unknown): ProviderError {
  if (raw instanceof ProviderError) return raw;

  const status = extractHttpStatus(raw);
  const rawMsg = raw instanceof Error ? raw.message : "";
  const suffix = rawMsg ? `: ${rawMsg}` : "";

  if (status === 401 || status === 403) {
    return new ProviderError("terminal_auth", `Provider rejected credentials (HTTP ${status})${suffix}`, { status, cause: raw });
  }
  if (status === 404) {
    return new ProviderError("terminal_not_found", `Provider resource not found (HTTP ${status})${suffix}`, { status, cause: raw });
  }
  if (status === 429) {
    return new ProviderError("retryable_rate_limit", `Provider rate limited (HTTP 429)${suffix}`, { status, cause: raw });
  }
  if (status !== undefined && status >= 500 && status <= 599) {
    return new ProviderError("retryable_server", `Provider server error (HTTP ${status})${suffix}`, { status, cause: raw });
  }
  if (status !== undefined && status >= 400 && status <= 499) {
    return new ProviderError("terminal_other", `Provider client error (HTTP ${status})${suffix}`, { status, cause: raw });
  }

  // Network-level errors
  const msg = raw instanceof Error ? raw.message : String(raw);
  const name = raw instanceof Error ? raw.name : "";
  if (name === "AbortError" || name === "TimeoutError" || /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    return new ProviderError("retryable_network", `Provider network error: ${msg}`, { cause: raw });
  }

  return new ProviderError("terminal_other", `Provider error: ${msg}`, { cause: raw });
}

function extractHttpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as Record<string, unknown>;
  const candidates = [e["status"], e["statusCode"], (e["response"] as Record<string, unknown> | undefined)?.["status"]];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Telemetry types
// ---------------------------------------------------------------------------

/** A single telemetry reading returned by a provider poll. */
export interface TelemetryReading {
  /**
   * Stable provider-assigned event ID. The worker uses this for idempotent
   * de-duplication: if the same id is returned in a later poll, it is ignored.
   */
  externalEventId: string;
  /** Milliseconds since UNIX epoch for the measurement. */
  measuredAtMs: number;
  /** kWh generated in this interval, as reported by the provider. */
  kwhGenerated: number;
  /** kWh injected to the grid, if the provider reports it separately. */
  kwhInjected?: number;
  /** Provider-defined device identifier (meter serial, plant id, etc.) */
  deviceId: string;
  /** Free-form metadata the adapter wants to persist alongside the reading. */
  metadata?: Record<string, unknown>;
}

/**
 * Opaque cursor returned by the provider that marks the last-seen position.
 * May be a timestamp string, page token, sequence number, etc.
 */
export type ProviderCursor = string | null;

/** Result of a single poll call to a provider. */
export interface ProviderPollResult {
  readings: TelemetryReading[];
  /** Updated cursor to pass on the next call. Null means "start from the beginning". */
  nextCursor: ProviderCursor;
  /** True when the provider indicates there are no more pages in this run. */
  caughtUp: boolean;
}

// ---------------------------------------------------------------------------
// Provider adapter interface
// ---------------------------------------------------------------------------

/**
 * Typed adapter interface that isolates each external provider.
 *
 * Implementations must:
 * - Never surface raw provider credentials in errors or logs.
 * - Throw ProviderError (or any error that classifyProviderError understands)
 *   on failure.
 * - Be stateless: all state lives in the cursor, not in the adapter instance.
 */
export interface TelemetryProvider {
  /** Stable identifier for this provider (e.g. "fronius", "solar_edge"). */
  readonly id: string;
  /** Human-readable display name for logs and operator dashboards. */
  readonly displayName: string;

  /**
   * Poll the provider for new readings since the given cursor.
   * Must be safe to call multiple times with the same cursor (idempotent fetch).
   * @param cursor - Checkpoint from the last successful poll, or null for initial poll.
   * @param budget - Maximum readings to fetch in this call (rate-budget enforcement).
   */
  poll(cursor: ProviderCursor, budget: number): Promise<ProviderPollResult>;
}

// ---------------------------------------------------------------------------
// Per-provider polling configuration
// ---------------------------------------------------------------------------

export interface ProviderPollingConfig {
  /** Minimum milliseconds between poll attempts (wall-clock interval). */
  intervalMs: number;
  /**
   * Maximum readings to request per poll call.  Bounds provider API usage
   * and prevents unbounded memory growth on initial backfill.
   */
  requestBudget: number;
  /** Maximum poll attempts per scheduler run (bounds total request budget). */
  maxAttemptsPerRun: number;
  /** Base backoff in ms for the first retry. Doubles each attempt, capped at maxBackoffMs. */
  baseBackoffMs: number;
  /** Maximum backoff cap in ms. */
  maxBackoffMs: number;
  /** Per-call timeout in ms. */
  timeoutMs: number;
}

export const DEFAULT_POLLING_CONFIG: ProviderPollingConfig = {
  intervalMs: 15 * 60 * 1000,  // 15 minutes
  requestBudget: 500,
  maxAttemptsPerRun: 5,
  baseBackoffMs: 1_000,
  maxBackoffMs: 60_000,
  timeoutMs: 30_000,
};

// ---------------------------------------------------------------------------
// Persistent worker state
// ---------------------------------------------------------------------------

export type ProviderFailureState =
  | "ok"
  | "backoff"      // transient failure, will retry after backoff
  | "terminal"     // terminal error, operator action required
  | "paused";      // operator-paused

/** Mutable scheduler state persisted between runs. */
export interface ProviderPollState {
  providerId: string;
  /**
   * Cursor from the last successful poll.  Null means no successful poll yet
   * or cursor was explicitly reset.
   */
  cursor: ProviderCursor;
  /** ISO-8601 timestamp of the last successful poll completion. */
  lastSuccessAt: string | null;
  /**
   * ISO-8601 timestamp after which the next run is permitted.
   * The scheduler must not start a run before this time.
   */
  nextRunAt: string | null;
  /** Current failure state of this provider's schedule. */
  failureState: ProviderFailureState;
  /** Number of consecutive failures (reset on success). */
  consecutiveFailures: number;
  /** Error message from the last failure, if any. */
  lastErrorMessage: string | null;
  /** Error kind from the last failure, if any. */
  lastErrorKind: ProviderErrorKind | null;
  /** ISO-8601 timestamp of the last failure. */
  lastFailureAt: string | null;
}

// ---------------------------------------------------------------------------
// State store interface
// ---------------------------------------------------------------------------

/** Storage interface for worker state. Implementations must be idempotent. */
export interface ProviderPollStore {
  /** Load state for a provider. Returns null if no state exists yet. */
  getState(providerId: string): Promise<ProviderPollState | null>;
  /** Persist state. Must upsert on (providerId). */
  saveState(state: ProviderPollState): Promise<void>;
  /**
   * Record a successfully ingested reading.  Must ignore (providerId, externalEventId)
   * pairs that already exist — idempotent de-duplication.
   * Returns true when the row is newly inserted, false when it was a duplicate.
   */
  upsertReading(providerId: string, reading: TelemetryReading): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Backoff utility
// ---------------------------------------------------------------------------

/** Returns a jittered backoff duration using the full-jitter strategy. */
export function jitteredBackoff(
  consecutiveFailures: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  // Full jitter: uniform in [0, min(cap, base * 2^n)]
  const cap = Math.min(maxMs, baseMs * 2 ** consecutiveFailures);
  return Math.floor(random() * cap);
}

// ---------------------------------------------------------------------------
// Worker run result
// ---------------------------------------------------------------------------

export type ReadingOutcome = "inserted" | "duplicate";

export interface PollingRunResult {
  providerId: string;
  /** Number of poll calls made in this run. */
  pollsIssued: number;
  /** Total readings fetched across all polls. */
  readingsFetched: number;
  /** Number of readings newly inserted. */
  readingsInserted: number;
  /** Number of readings already present (duplicates). */
  readingsDuplicate: number;
  /** True when the provider reported it is fully caught up for this run. */
  caughtUp: boolean;
  /** True when the run ended because the request budget was exhausted. */
  budgetExhausted: boolean;
  /** Error that caused the run to fail, if any. */
  error: ProviderError | null;
  /** State snapshot after this run. */
  state: ProviderPollState;
}

// ---------------------------------------------------------------------------
// Core polling worker
// ---------------------------------------------------------------------------

export interface PollingWorkerOptions {
  provider: TelemetryProvider;
  config: ProviderPollingConfig;
  store: ProviderPollStore;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable sleep for deterministic backoff tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run one polling pass for the given provider.
 *
 * The worker:
 * 1. Loads existing state; initialises it if this is the first run.
 * 2. Skips the run if nextRunAt is in the future (scheduler interval enforcement).
 * 3. Polls the provider up to maxAttemptsPerRun times, persisting each
 *    batch before advancing the cursor.
 * 4. On success: updates lastSuccessAt, resets failure counters, schedules
 *    nextRunAt = now + intervalMs.
 * 5. On retryable error: applies bounded backoff with jitter, increments
 *    consecutiveFailures, sets failureState = "backoff".
 * 6. On terminal error: sets failureState = "terminal" so operators can act.
 *
 * Crash safety: readings are upserted before saveCursor is called. A crash
 * between the two replays the last page — duplicates are silently ignored.
 */
export async function runProviderPoll(opts: PollingWorkerOptions): Promise<PollingRunResult> {
  const { provider, config, store } = opts;
  const nowFn = opts.now ?? Date.now;
  const sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const id = provider.id;
  const now = nowFn();

  // Load or initialise state.
  let state: ProviderPollState = (await store.getState(id)) ?? {
    providerId: id,
    cursor: null,
    lastSuccessAt: null,
    nextRunAt: null,
    failureState: "ok",
    consecutiveFailures: 0,
    lastErrorMessage: null,
    lastErrorKind: null,
    lastFailureAt: null,
  };

  const result: PollingRunResult = {
    providerId: id,
    pollsIssued: 0,
    readingsFetched: 0,
    readingsInserted: 0,
    readingsDuplicate: 0,
    caughtUp: false,
    budgetExhausted: false,
    error: null,
    state,
  };

  // Skip if paused (operator action required).
  if (state.failureState === "paused") {
    return result;
  }

  // Skip if nextRunAt is in the future (interval enforcement).
  if (state.nextRunAt !== null && now < new Date(state.nextRunAt).getTime()) {
    return result;
  }

  // Terminal providers are paused; operator must reset.
  if (state.failureState === "terminal") {
    return result;
  }

  let cursor = state.cursor;
  let totalFetched = 0;
  let caughtUp = false;
  let budgetExhausted = false;

  for (let attempt = 0; attempt < config.maxAttemptsPerRun; attempt++) {
    let pollResult: ProviderPollResult;

    try {
      pollResult = await withTimeout(
        provider.poll(cursor, config.requestBudget),
        config.timeoutMs,
        id,
      );
    } catch (raw) {
      const err = classifyProviderError(raw);
      result.error = err;
      state = applyFailure(state, err, config, nowFn);
      await store.saveState(state);
      result.state = state;
      return result;
    }

    result.pollsIssued += 1;
    totalFetched += pollResult.readings.length;
    result.readingsFetched = totalFetched;

    // Persist readings BEFORE advancing cursor (crash-safe replay).
    for (const reading of pollResult.readings) {
      const inserted = await store.upsertReading(id, reading);
      if (inserted) {
        result.readingsInserted += 1;
      } else {
        result.readingsDuplicate += 1;
      }
    }

    // Advance cursor only after readings are durably stored.
    cursor = pollResult.nextCursor;

    if (pollResult.caughtUp) {
      caughtUp = true;
      break;
    }

    if (totalFetched >= config.requestBudget * config.maxAttemptsPerRun) {
      budgetExhausted = true;
      break;
    }
  }

  result.caughtUp = caughtUp;
  result.budgetExhausted = budgetExhausted;

  // Success: update state.
  state = {
    ...state,
    cursor,
    lastSuccessAt: new Date(nowFn()).toISOString(),
    nextRunAt: new Date(nowFn() + config.intervalMs).toISOString(),
    failureState: "ok",
    consecutiveFailures: 0,
    lastErrorMessage: null,
    lastErrorKind: null,
    lastFailureAt: state.lastFailureAt, // preserve for audit
  };

  await store.saveState(state);
  result.state = state;
  return result;
}

// ---------------------------------------------------------------------------
// Multi-provider scheduler
// ---------------------------------------------------------------------------

export interface SchedulerOptions {
  providers: TelemetryProvider[];
  configs: Map<string, ProviderPollingConfig>;
  store: ProviderPollStore;
  /** Default config for providers with no entry in configs. */
  defaultConfig?: ProviderPollingConfig;
  /** Injectable clock. */
  now?: () => number;
  /** Injectable sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export interface SchedulerRunSummary {
  ranAt: string;
  results: PollingRunResult[];
}

/**
 * Run one scheduling pass: attempt a poll for every registered provider.
 * Each provider is run sequentially to bound total concurrency and avoid
 * shared-resource contention. Providers past their nextRunAt interval are
 * polled; others are skipped.
 */
export async function runScheduler(opts: SchedulerOptions): Promise<SchedulerRunSummary> {
  const { providers, configs, store } = opts;
  const defaultConfig = opts.defaultConfig ?? DEFAULT_POLLING_CONFIG;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));

  const results: PollingRunResult[] = [];

  for (const provider of providers) {
    const config = configs.get(provider.id) ?? defaultConfig;
    const r = await runProviderPoll({ provider, config, store, now, sleep });
    results.push(r);
  }

  return { ranAt: new Date(now()).toISOString(), results };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, providerId: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`Provider "${providerId}" poll timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function applyFailure(
  state: ProviderPollState,
  err: ProviderError,
  config: ProviderPollingConfig,
  now: () => number,
): ProviderPollState {
  const failures = state.consecutiveFailures + 1;
  const failureState: ProviderFailureState = err.retryable ? "backoff" : "terminal";

  // Backoff is applied only for retryable errors.
  let nextRunAt = state.nextRunAt;
  if (err.retryable) {
    const delay = jitteredBackoff(failures, config.baseBackoffMs, config.maxBackoffMs);
    nextRunAt = new Date(now() + delay).toISOString();
  }

  return {
    ...state,
    failureState,
    consecutiveFailures: failures,
    nextRunAt,
    lastErrorMessage: err.message,
    lastErrorKind: err.kind,
    lastFailureAt: new Date(now()).toISOString(),
  };
}
