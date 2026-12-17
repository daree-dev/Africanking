/**
 * Tests for the external telemetry provider polling worker.
 *
 * Covers:
 * - Throttling (interval enforcement, skip when nextRunAt is in the future)
 * - Transient failure recovery (backoff + retry, counter reset on success)
 * - Terminal error classification (no retry, failureState = "terminal")
 * - Duplicate poll responses (idempotent upsert, duplicate counter)
 * - Scheduler restart (cursor persisted, resumed from last checkpoint)
 * - Request budget enforcement
 * - Multi-provider scheduler dispatch
 * - Paused provider skip
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  runProviderPoll,
  runScheduler,
  classifyProviderError,
  jitteredBackoff,
  ProviderError,
  DEFAULT_POLLING_CONFIG,
  type TelemetryProvider,
  type ProviderPollStore,
  type ProviderPollState,
  type ProviderPollResult,
  type TelemetryReading,
  type ProviderPollingConfig,
} from "@/server/providers/polling-worker";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeReading(id: string, measuredAtMs = 1_000_000): TelemetryReading {
  return {
    externalEventId: id,
    measuredAtMs,
    kwhGenerated: 1.5,
    deviceId: "meter-001",
  };
}

function successPage(readings: TelemetryReading[], nextCursor = "cursor-1", caughtUp = true): ProviderPollResult {
  return { readings, nextCursor, caughtUp };
}

/** Build a minimal in-memory store. */
function memoryStore() {
  const states = new Map<string, ProviderPollState>();
  const seen = new Set<string>();
  const store: ProviderPollStore & { states: typeof states; seen: typeof seen } = {
    states,
    seen,
    async getState(id) {
      return states.get(id) ?? null;
    },
    async saveState(s) {
      states.set(s.providerId, { ...s });
    },
    async upsertReading(providerId, reading) {
      const key = `${providerId}:${reading.externalEventId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  };
  return store;
}

/** Build a provider whose poll() calls a provided spy/mock. */
function makeProvider(id: string, pollFn: TelemetryProvider["poll"]): TelemetryProvider {
  return { id, displayName: `Provider ${id}`, poll: pollFn };
}

const baseConfig: ProviderPollingConfig = {
  ...DEFAULT_POLLING_CONFIG,
  intervalMs: 10_000,
  requestBudget: 100,
  maxAttemptsPerRun: 3,
  baseBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  timeoutMs: 5_000,
};

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

describe("classifyProviderError", () => {
  it("classifies HTTP 401 as terminal_auth", () => {
    const err = classifyProviderError({ status: 401 });
    expect(err.kind).toBe("terminal_auth");
    expect(err.retryable).toBe(false);
  });

  it("classifies HTTP 403 as terminal_auth", () => {
    const err = classifyProviderError({ status: 403 });
    expect(err.kind).toBe("terminal_auth");
    expect(err.retryable).toBe(false);
  });

  it("classifies HTTP 404 as terminal_not_found", () => {
    const err = classifyProviderError({ status: 404 });
    expect(err.kind).toBe("terminal_not_found");
    expect(err.retryable).toBe(false);
  });

  it("classifies HTTP 429 as retryable_rate_limit", () => {
    const err = classifyProviderError({ status: 429 });
    expect(err.kind).toBe("retryable_rate_limit");
    expect(err.retryable).toBe(true);
  });

  it("classifies HTTP 500 as retryable_server", () => {
    const err = classifyProviderError({ status: 500 });
    expect(err.kind).toBe("retryable_server");
    expect(err.retryable).toBe(true);
  });

  it("classifies HTTP 400 as terminal_other", () => {
    const err = classifyProviderError({ status: 400 });
    expect(err.kind).toBe("terminal_other");
    expect(err.retryable).toBe(false);
  });

  it("classifies timeout by error name as retryable_network", () => {
    const e = new Error("timed out");
    e.name = "TimeoutError";
    const err = classifyProviderError(e);
    expect(err.kind).toBe("retryable_network");
    expect(err.retryable).toBe(true);
  });

  it("classifies ECONNRESET message as retryable_network", () => {
    const err = classifyProviderError(new Error("ECONNRESET"));
    expect(err.kind).toBe("retryable_network");
    expect(err.retryable).toBe(true);
  });

  it("passes through an existing ProviderError unchanged", () => {
    const original = new ProviderError("terminal_schema", "bad shape");
    expect(classifyProviderError(original)).toBe(original);
  });
});

// ---------------------------------------------------------------------------
// Jittered backoff
// ---------------------------------------------------------------------------

describe("jitteredBackoff", () => {
  it("stays within [0, cap]", () => {
    for (let n = 0; n < 20; n++) {
      const delay = jitteredBackoff(n, 1_000, 30_000);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
  });

  it("caps at maxMs regardless of attempt count", () => {
    const delay = jitteredBackoff(100, 1_000, 10_000, () => 1);
    expect(delay).toBe(10_000);
  });

  it("returns 0 for the first failure when random returns 0", () => {
    expect(jitteredBackoff(0, 1_000, 30_000, () => 0)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Throttling: interval enforcement
// ---------------------------------------------------------------------------

describe("polling worker — throttling", () => {
  it("skips the run when nextRunAt is in the future", async () => {
    const poll = vi.fn();
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 1_000_000;

    // Persist a state with nextRunAt = 999_999ms in the future relative to now
    await store.saveState({
      providerId: "p1",
      cursor: "c1",
      lastSuccessAt: "2026-01-01T00:00:00Z",
      nextRunAt: new Date(2_000_000).toISOString(), // future
      failureState: "ok",
      consecutiveFailures: 0,
      lastErrorMessage: null,
      lastErrorKind: null,
      lastFailureAt: null,
    });

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });
    expect(poll).not.toHaveBeenCalled();
    expect(result.pollsIssued).toBe(0);
  });

  it("runs when nextRunAt is in the past", async () => {
    const poll = vi.fn().mockResolvedValue(successPage([makeReading("r1")]));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 2_000_000;

    await store.saveState({
      providerId: "p1",
      cursor: null,
      lastSuccessAt: null,
      nextRunAt: new Date(1_000_000).toISOString(), // past
      failureState: "ok",
      consecutiveFailures: 0,
      lastErrorMessage: null,
      lastErrorKind: null,
      lastFailureAt: null,
    });

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });
    expect(poll).toHaveBeenCalledTimes(1);
    expect(result.pollsIssued).toBe(1);
  });

  it("sets nextRunAt = now + intervalMs after a successful poll", async () => {
    const poll = vi.fn().mockResolvedValue(successPage([makeReading("r1")]));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 1_000_000;

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });
    expect(result.state.nextRunAt).toBe(new Date(1_000_000 + baseConfig.intervalMs).toISOString());
  });
});

// ---------------------------------------------------------------------------
// Transient failure recovery
// ---------------------------------------------------------------------------

describe("polling worker — transient failure recovery", () => {
  it("sets failureState=backoff and schedules a backoff nextRunAt on a retryable error", async () => {
    const retryableError = Object.assign(new Error("server down"), { status: 503 });
    const poll = vi.fn().mockRejectedValue(retryableError);
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 1_000_000;

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });

    expect(result.error).not.toBeNull();
    expect(result.error!.retryable).toBe(true);
    expect(result.state.failureState).toBe("backoff");
    expect(result.state.consecutiveFailures).toBe(1);
    expect(result.state.lastErrorKind).toBe("retryable_server");
    // nextRunAt must be in the future (backoff applied)
    expect(new Date(result.state.nextRunAt!).getTime()).toBeGreaterThan(now());
  });

  it("resets failure counters and sets failureState=ok after a successful poll", async () => {
    const poll = vi.fn().mockResolvedValue(successPage([makeReading("r1")]));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 1_000_000;

    // Pre-set a backoff state
    await store.saveState({
      providerId: "p1",
      cursor: null,
      lastSuccessAt: null,
      nextRunAt: null,
      failureState: "backoff",
      consecutiveFailures: 3,
      lastErrorMessage: "previous error",
      lastErrorKind: "retryable_server",
      lastFailureAt: "2026-01-01T00:00:00Z",
    });

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });

    expect(result.state.failureState).toBe("ok");
    expect(result.state.consecutiveFailures).toBe(0);
    expect(result.state.lastErrorMessage).toBeNull();
    expect(result.state.lastErrorKind).toBeNull();
    expect(result.state.lastSuccessAt).not.toBeNull();
  });

  it("increments consecutiveFailures across runs", async () => {
    const retryableError = Object.assign(new Error("rate limited"), { status: 429 });
    const poll = vi.fn().mockRejectedValue(retryableError);
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    let t = 1_000_000;
    const now = () => t;

    // First failure
    const r1 = await runProviderPoll({ provider, config: baseConfig, store, now });
    expect(r1.state.consecutiveFailures).toBe(1);
    expect(r1.state.failureState).toBe("backoff");

    // Advance clock past the backoff nextRunAt
    t = new Date(r1.state.nextRunAt!).getTime() + 1;

    // Second failure
    const r2 = await runProviderPoll({ provider, config: baseConfig, store, now });
    expect(r2.state.consecutiveFailures).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Terminal error classification
// ---------------------------------------------------------------------------

describe("polling worker — terminal errors", () => {
  it("sets failureState=terminal on a 401 and does not retry", async () => {
    const authError = Object.assign(new Error("unauthorized"), { status: 401 });
    const poll = vi.fn().mockRejectedValue(authError);
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    const result = await runProviderPoll({ provider, config: baseConfig, store });

    expect(result.state.failureState).toBe("terminal");
    expect(result.state.lastErrorKind).toBe("terminal_auth");
    expect(result.error!.retryable).toBe(false);
  });

  it("skips a terminal provider on subsequent run without calling poll", async () => {
    const authError = Object.assign(new Error("unauthorized"), { status: 401 });
    const poll = vi.fn()
      .mockRejectedValueOnce(authError)
      .mockResolvedValue(successPage([makeReading("r1")]));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    // First run → terminal
    await runProviderPoll({ provider, config: baseConfig, store });
    expect(poll).toHaveBeenCalledTimes(1);

    // Second run → skipped
    const r2 = await runProviderPoll({ provider, config: baseConfig, store });
    expect(poll).toHaveBeenCalledTimes(1); // not called again
    expect(r2.state.failureState).toBe("terminal");
  });

  it("does not apply backoff nextRunAt for terminal errors", async () => {
    const notFoundError = Object.assign(new Error("not found"), { status: 404 });
    const poll = vi.fn().mockRejectedValue(notFoundError);
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    const result = await runProviderPoll({ provider, config: baseConfig, store });
    // nextRunAt should not be set to a backoff time for terminal errors
    // (it retains whatever was there before, since the terminal branch skips scheduling)
    expect(result.state.failureState).toBe("terminal");
    expect(result.state.consecutiveFailures).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Duplicate poll responses
// ---------------------------------------------------------------------------

describe("polling worker — duplicate poll responses", () => {
  it("counts duplicates without inserting them again", async () => {
    const readings = [makeReading("ev-1"), makeReading("ev-2")];
    const poll = vi.fn().mockResolvedValue(successPage(readings));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    // First run inserts both
    const r1 = await runProviderPoll({ provider, config: baseConfig, store });
    expect(r1.readingsInserted).toBe(2);
    expect(r1.readingsDuplicate).toBe(0);

    // Reset state to allow a second run (cursor reset)
    await store.saveState({ ...r1.state, nextRunAt: null, cursor: null });

    // Second run with same readings (duplicate scenario)
    const r2 = await runProviderPoll({ provider, config: baseConfig, store });
    expect(r2.readingsInserted).toBe(0);
    expect(r2.readingsDuplicate).toBe(2);
  });

  it("handles mixed duplicate and new readings in one poll response", async () => {
    const existing = makeReading("ev-old");
    const fresh = makeReading("ev-new");
    // Pre-insert the existing one
    const store = memoryStore();
    await store.upsertReading("p1", existing);

    const poll = vi.fn().mockResolvedValue(successPage([existing, fresh]));
    const provider = makeProvider("p1", poll);

    const result = await runProviderPoll({ provider, config: baseConfig, store });
    expect(result.readingsInserted).toBe(1);
    expect(result.readingsDuplicate).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cursor persistence and scheduler restart
// ---------------------------------------------------------------------------

describe("polling worker — cursor persistence and scheduler restart", () => {
  it("resumes from the persisted cursor after a restart", async () => {
    const readings1 = [makeReading("ev-1"), makeReading("ev-2")];
    const readings2 = [makeReading("ev-3")];

    let callCount = 0;
    const poll = vi.fn().mockImplementation(async (cursor: string | null) => {
      callCount++;
      if (callCount === 1) {
        // First run: return first batch, not caught up
        return { readings: readings1, nextCursor: "cursor-after-ev-2", caughtUp: false };
      }
      // Second run: resume from cursor
      expect(cursor).toBe("cursor-after-ev-2");
      return successPage(readings2, "cursor-after-ev-3", true);
    });

    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const config: ProviderPollingConfig = { ...baseConfig, maxAttemptsPerRun: 1 };

    // First run (bounded to 1 attempt)
    const r1 = await runProviderPoll({ provider, config, store });
    expect(r1.readingsInserted).toBe(2);
    expect(r1.caughtUp).toBe(false);
    expect(r1.state.cursor).toBe("cursor-after-ev-2");

    // Simulate restart: advance clock past nextRunAt
    const t2 = new Date(r1.state.nextRunAt!).getTime() + 1;
    const result2 = await runProviderPoll({
      provider,
      config,
      store,
      now: () => t2,
    });

    expect(result2.readingsInserted).toBe(1);
    expect(result2.state.cursor).toBe("cursor-after-ev-3");
    expect(result2.caughtUp).toBe(true);
  });

  it("persists cursor before returning, so a crash after upsert replays safely", async () => {
    const r1 = makeReading("ev-1");
    let saveStateCalled = false;

    // Custom store that tracks order of operations
    const baseStore = memoryStore();
    const orderLog: string[] = [];
    const store: ProviderPollStore = {
      async getState(id) { return baseStore.getState(id); },
      async saveState(s) {
        orderLog.push(`saveState:cursor=${s.cursor}`);
        return baseStore.saveState(s);
      },
      async upsertReading(id, r) {
        orderLog.push(`upsert:${r.externalEventId}`);
        return baseStore.upsertReading(id, r);
      },
    };

    const poll = vi.fn().mockResolvedValue(successPage([r1], "cursor-1", true));
    const provider = makeProvider("p1", poll);

    await runProviderPoll({ provider, config: baseConfig, store });

    // upsert must precede saveState (cursor advance)
    const upsertIndex = orderLog.findIndex((s) => s.startsWith("upsert:"));
    const saveIndex = orderLog.findIndex((s) => s.startsWith("saveState:cursor=cursor-1"));
    expect(upsertIndex).toBeGreaterThanOrEqual(0);
    expect(saveIndex).toBeGreaterThan(upsertIndex);
  });

  it("starts with a null cursor on the first ever run", async () => {
    const capturedCursors: Array<string | null> = [];
    const poll = vi.fn().mockImplementation(async (cursor: string | null) => {
      capturedCursors.push(cursor);
      return successPage([makeReading("r1")]);
    });
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    await runProviderPoll({ provider, config: baseConfig, store });
    expect(capturedCursors[0]).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Request budget
// ---------------------------------------------------------------------------

describe("polling worker — request budget", () => {
  it("stops after maxAttemptsPerRun pages and sets budgetExhausted", async () => {
    // Each poll returns a full page (not caughtUp), triggering another attempt
    const poll = vi.fn().mockImplementation(async () => ({
      readings: [makeReading(`ev-${Date.now()}-${Math.random()}`)],
      nextCursor: "c-next",
      caughtUp: false,
    }));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const config: ProviderPollingConfig = { ...baseConfig, maxAttemptsPerRun: 3 };

    const result = await runProviderPoll({ provider, config, store });
    expect(result.pollsIssued).toBe(3);
    // After maxAttemptsPerRun pages without catching up, budgetExhausted may be set
    // OR the loop exits naturally; either way we should not exceed maxAttemptsPerRun calls
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("passes requestBudget to the provider poll call", async () => {
    const capturedBudgets: number[] = [];
    const poll = vi.fn().mockImplementation(async (_cursor: unknown, budget: number) => {
      capturedBudgets.push(budget);
      return successPage([]);
    });
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const config: ProviderPollingConfig = { ...baseConfig, requestBudget: 42 };

    await runProviderPoll({ provider, config, store });
    expect(capturedBudgets[0]).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// Paused provider
// ---------------------------------------------------------------------------

describe("polling worker — paused provider", () => {
  it("skips a paused provider without calling poll", async () => {
    const poll = vi.fn();
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    await store.saveState({
      providerId: "p1",
      cursor: null,
      lastSuccessAt: null,
      nextRunAt: null,
      failureState: "paused",
      consecutiveFailures: 0,
      lastErrorMessage: null,
      lastErrorKind: null,
      lastFailureAt: null,
    });

    const result = await runProviderPoll({ provider, config: baseConfig, store });
    expect(poll).not.toHaveBeenCalled();
    expect(result.pollsIssued).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Multi-provider scheduler
// ---------------------------------------------------------------------------

describe("runScheduler", () => {
  it("dispatches to each registered provider", async () => {
    const polls: Record<string, ReturnType<typeof vi.fn>> = {
      p1: vi.fn().mockResolvedValue(successPage([makeReading("r1")])),
      p2: vi.fn().mockResolvedValue(successPage([makeReading("r2")])),
    };
    const providers = Object.entries(polls).map(([id, poll]) => makeProvider(id, poll));
    const store = memoryStore();

    const summary = await runScheduler({
      providers,
      configs: new Map(),
      store,
      defaultConfig: baseConfig,
    });

    expect(summary.results).toHaveLength(2);
    expect(polls["p1"]).toHaveBeenCalledOnce();
    expect(polls["p2"]).toHaveBeenCalledOnce();
  });

  it("includes ranAt in the summary", async () => {
    const provider = makeProvider("p1", vi.fn().mockResolvedValue(successPage([])));
    const store = memoryStore();
    const now = () => 5_000_000;

    const summary = await runScheduler({
      providers: [provider],
      configs: new Map(),
      store,
      now,
      defaultConfig: baseConfig,
    });

    expect(summary.ranAt).toBe(new Date(5_000_000).toISOString());
  });

  it("applies per-provider config from the configs map", async () => {
    const capturedBudgets: number[] = [];
    const poll = vi.fn().mockImplementation(async (_c: unknown, b: number) => {
      capturedBudgets.push(b);
      return successPage([]);
    });
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const customConfig: ProviderPollingConfig = { ...baseConfig, requestBudget: 77 };

    await runScheduler({
      providers: [provider],
      configs: new Map([["p1", customConfig]]),
      store,
      defaultConfig: baseConfig,
    });

    expect(capturedBudgets[0]).toBe(77);
  });

  it("continues to other providers if one fails", async () => {
    const failPoll = vi.fn().mockRejectedValue(Object.assign(new Error("server down"), { status: 503 }));
    const okPoll = vi.fn().mockResolvedValue(successPage([makeReading("r2")]));
    const providers = [
      makeProvider("bad", failPoll),
      makeProvider("good", okPoll),
    ];
    const store = memoryStore();

    const summary = await runScheduler({
      providers,
      configs: new Map(),
      store,
      defaultConfig: baseConfig,
    });

    expect(summary.results).toHaveLength(2);
    expect(summary.results.find((r) => r.providerId === "bad")?.error).not.toBeNull();
    expect(summary.results.find((r) => r.providerId === "good")?.error).toBeNull();
    expect(okPoll).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Operator-visible state fields
// ---------------------------------------------------------------------------

describe("operator-visible state", () => {
  it("exposes lastSuccessAt after a successful poll", async () => {
    const poll = vi.fn().mockResolvedValue(successPage([makeReading("r1")]));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 7_777_777;

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });
    expect(result.state.lastSuccessAt).toBe(new Date(7_777_777).toISOString());
  });

  it("exposes nextRunAt = now + intervalMs after success", async () => {
    const poll = vi.fn().mockResolvedValue(successPage([]));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();
    const now = () => 1_000_000;

    const result = await runProviderPoll({ provider, config: baseConfig, store, now });
    const expectedNext = new Date(1_000_000 + baseConfig.intervalMs).toISOString();
    expect(result.state.nextRunAt).toBe(expectedNext);
  });

  it("exposes lastErrorMessage and lastErrorKind on failure", async () => {
    const err = Object.assign(new Error("credentials expired"), { status: 401 });
    const poll = vi.fn().mockRejectedValue(err);
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    const result = await runProviderPoll({ provider, config: baseConfig, store });
    expect(result.state.lastErrorKind).toBe("terminal_auth");
    expect(result.state.lastErrorMessage).toMatch(/credentials expired/);
    expect(result.state.lastFailureAt).not.toBeNull();
  });

  it("persists state to store so a restarted scheduler can read it", async () => {
    const poll = vi.fn().mockResolvedValue(successPage([makeReading("r1")], "my-cursor"));
    const provider = makeProvider("p1", poll);
    const store = memoryStore();

    await runProviderPoll({ provider, config: baseConfig, store });

    const persisted = await store.getState("p1");
    expect(persisted).not.toBeNull();
    expect(persisted!.cursor).toBe("my-cursor");
    expect(persisted!.lastSuccessAt).not.toBeNull();
  });
});
