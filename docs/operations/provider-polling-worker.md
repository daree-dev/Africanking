# Provider Polling Worker

Operational reference for the external telemetry provider polling worker (`apps/api/server/providers/polling-worker.ts`).

> **Product note.** Generation credits are assigned to cooperative members. This worker ingests external meter telemetry to support that assignment. It does not issue, transfer, or represent any formal I-REC/ESG certificate.

---

## Overview

The polling worker fetches energy telemetry from external APIs (inverter portals, smart meter platforms, distribution-company APIs, etc.) on predictable schedules while respecting provider rate limits and remaining safe to restart after crashes.

Each provider is isolated behind a `TelemetryProvider` adapter. The scheduler calls each registered adapter in turn, enforcing per-provider intervals and request budgets.

---

## Architecture

```
Scheduler (runScheduler)
  └─ per provider: runProviderPoll
       ├─ ProviderPollStore.getState          ← load cursor + schedule state
       ├─ [skip if nextRunAt in future]
       ├─ loop up to maxAttemptsPerRun times
       │    ├─ TelemetryProvider.poll(cursor, budget)
       │    ├─ ProviderPollStore.upsertReading  ← persist BEFORE cursor advance
       │    └─ (advance cursor)
       └─ ProviderPollStore.saveState          ← persist schedule state
```

---

## Per-provider configuration

Each provider is configured with a `ProviderPollingConfig`:

| Field | Default | Description |
|---|---|---|
| `intervalMs` | 15 min | Minimum time between poll runs. |
| `requestBudget` | 500 | Max readings requested per poll call. |
| `maxAttemptsPerRun` | 5 | Max poll calls per scheduler invocation. |
| `baseBackoffMs` | 1 s | Base delay for exponential backoff on retryable errors. |
| `maxBackoffMs` | 60 s | Maximum backoff cap. |
| `timeoutMs` | 30 s | Per-call timeout. |

Override these per-provider by passing a `Map<providerId, ProviderPollingConfig>` to `runScheduler`.

---

## Error classification

| HTTP status / condition | Kind | Retryable |
|---|---|---|
| 401, 403 | `terminal_auth` | No — credentials revoked/invalid |
| 404 | `terminal_not_found` | No — device does not exist |
| 429 | `retryable_rate_limit` | Yes |
| 5xx | `retryable_server` | Yes |
| Other 4xx | `terminal_other` | No |
| Timeout / network | `retryable_network` | Yes |
| Unknown / schema | `terminal_other` / `terminal_schema` | No |

**Retryable errors** apply bounded exponential backoff with full jitter before the next attempt. The `consecutiveFailures` counter increments; on success it resets to zero.

**Terminal errors** set `failureState = "terminal"`. The scheduler skips the provider on subsequent runs until an operator resets the state (see Recovery below).

---

## Persistent state fields (operator visibility)

The `ProviderPollState` stored per provider contains:

| Field | Meaning |
|---|---|
| `cursor` | Opaque checkpoint from the last successful poll. |
| `lastSuccessAt` | ISO-8601 timestamp of the last completed poll. |
| `nextRunAt` | The scheduler will not start a run before this time. |
| `failureState` | `ok` / `backoff` / `terminal` / `paused` |
| `consecutiveFailures` | Failures since last success. |
| `lastErrorMessage` | Human-readable message from the last failure. |
| `lastErrorKind` | Machine-readable error kind (see table above). |
| `lastFailureAt` | ISO-8601 timestamp of the last failure. |

Expose these fields through the health / admin API to give operators immediate visibility.

---

## Crash safety

Readings are upserted to the store **before** the cursor is advanced. If the process crashes between the upsert and the cursor save, the last page replays on restart. `upsertReading` is idempotent on `(providerId, externalEventId)` — duplicates are silently skipped and counted in `readingsDuplicate`.

---

## Implementing a TelemetryProvider adapter

```typescript
import type { TelemetryProvider, ProviderPollResult, ProviderCursor } from "@/server/providers/polling-worker";
import { ProviderError } from "@/server/providers/polling-worker";

export class FroniusAdapter implements TelemetryProvider {
  readonly id = "fronius";
  readonly displayName = "Fronius Solar.web";

  constructor(private readonly apiKey: string, private readonly plantId: string) {}

  async poll(cursor: ProviderCursor, budget: number): Promise<ProviderPollResult> {
    // cursor is a timestamp string or null (start from beginning)
    const since = cursor ?? "1970-01-01T00:00:00Z";
    const response = await fetch(
      `https://api.solarweb.com/plants/${this.plantId}/data?since=${since}&limit=${budget}`,
      { headers: { Authorization: `Bearer ${this.apiKey}` } },
    );

    if (!response.ok) {
      // classifyProviderError infers terminal vs retryable from the status
      throw Object.assign(new Error(response.statusText), { status: response.status });
    }

    const body = await response.json();
    const readings = body.data.map((d: Record<string, unknown>) => ({
      externalEventId: String(d.id),
      measuredAtMs: new Date(d.timestamp as string).getTime(),
      kwhGenerated: Number(d.kwh_generated),
      deviceId: this.plantId,
    }));

    return {
      readings,
      nextCursor: body.next_cursor ?? null,
      caughtUp: !body.next_cursor,
    };
  }
}
```

**Adapter rules:**
- Never surface raw API credentials in thrown errors or log output.
- Be stateless: all state lives in the cursor, not in the adapter instance.
- Throw errors with a `status` property (HTTP status code) or use `ProviderError` directly so `classifyProviderError` can classify them correctly.

---

## Recovery

### Resetting a terminal provider

When `failureState = "terminal"`, update the stored state directly:

```sql
UPDATE provider_poll_states
SET failure_state = 'ok',
    consecutive_failures = 0,
    last_error_message = NULL,
    last_error_kind = NULL,
    next_run_at = NOW()
WHERE provider_id = 'fronius';
```

After fixing the underlying cause (credential rotation, device registration, etc.), the next scheduler run will attempt a poll.

### Resetting the cursor

To re-fetch from the beginning (e.g. after a data gap):

```sql
UPDATE provider_poll_states
SET cursor = NULL,
    next_run_at = NOW()
WHERE provider_id = 'fronius';
```

### Pausing a provider

Set `failure_state = 'paused'` to stop polling without touching the cursor or failure counters. The scheduler will skip the provider until the state is changed.

---

## Supabase migration

Create the state and readings tables:

```sql
-- Provider scheduler state (one row per provider)
CREATE TABLE provider_poll_states (
  provider_id         TEXT PRIMARY KEY,
  cursor              TEXT,
  last_success_at     TIMESTAMPTZ,
  next_run_at         TIMESTAMPTZ,
  failure_state       TEXT NOT NULL DEFAULT 'ok',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error_message  TEXT,
  last_error_kind     TEXT,
  last_failure_at     TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Raw telemetry readings from providers (append-only, keyed by provider + event ID)
CREATE TABLE provider_telemetry_readings (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id          TEXT NOT NULL,
  external_event_id    TEXT NOT NULL,
  measured_at          TIMESTAMPTZ NOT NULL,
  kwh_generated        NUMERIC(14, 6) NOT NULL,
  kwh_injected         NUMERIC(14, 6),
  device_id            TEXT NOT NULL,
  metadata             JSONB,
  ingested_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (provider_id, external_event_id)
);

CREATE INDEX ON provider_telemetry_readings (provider_id, measured_at DESC);
```

**No migration needed for existing data.** This is a new table. Existing readings ingested through the API (`/api/meters/readings`) are unaffected.

---

## Deployment checklist

- [ ] Run the migration above on staging, verify table structure.
- [ ] Configure adapter instances with credentials from environment variables — never hardcode API keys.
- [ ] Wire `runScheduler` to a cron endpoint (follow the pattern of `/api/indexer/run/route.ts`).
- [ ] Add a Supabase-backed `ProviderPollStore` implementation (mirror the pattern in `event-store-supabase.ts`).
- [ ] Expose `provider_poll_states` through a health or admin API route.
- [ ] Test the endpoint with `curl -H "Authorization: Bearer $CRON_SECRET"` before enabling the cron schedule.
- [ ] Run the migration and deploy simultaneously; there is no data to migrate.

---

## Alert rules

Add these to `src/lib/observability/alerts.ts`:

| Name | Condition | Action |
|---|---|---|
| `provider_terminal_failure` | Any provider `failure_state = terminal` | Check credentials, device registration |
| `provider_poll_stale` | `last_success_at` > 2× `intervalMs` ago | Check backoff state, network connectivity |
| `provider_duplicate_rate_high` | `readingsDuplicate / readingsFetched > 0.5` over 1h | Cursor may be stuck; check and reset if needed |

---

## Validation commands

```bash
# Run all polling worker tests
cd apps/api && ./node_modules/.bin/vitest run __tests__/providers

# Run all Stellar indexer tests (must remain green)
cd apps/api && ./node_modules/.bin/vitest run __tests__/stellar

# Run the full API test suite
cd apps/api && ./node_modules/.bin/vitest run __tests__
```
