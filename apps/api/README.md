# API

## Health and readiness endpoints

The API exposes separate endpoints so deployments can distinguish a live process from a service that cannot reach its required dependencies.

### `GET /health/live`

Liveness probe. Returns `200 OK` with a minimal process-alive payload (e.g. `{ "status": "ok" }`). It performs no dependency checks and never includes dependency names, URLs, credentials, or error details.

### `GET /health/ready`

Readiness probe. Checks the mandatory dependencies required to serve traffic:

- **Database** — connectivity check with a bounded timeout.
- **Stellar** — reachability check with a bounded timeout.

Returns `200 OK` when all mandatory dependencies are healthy and `503 Service Unavailable` when any mandatory dependency fails or times out. Each check is bounded by a short timeout so a hung dependency cannot block the probe indefinitely.

### Optional integrations

Optional integrations (e.g. non-core external services) are reported separately from core API readiness. Degradation of an optional integration is surfaced in the readiness payload under an `optional` section but does **not** cause the endpoint to return `503`; core readiness depends only on mandatory dependencies.

### Response safety

Health responses never expose secrets, credentials, connection strings, or internal dependency URLs. Dependency entries report only a status (e.g. `ok`, `failed`, `timeout`) and, where useful, a non-sensitive reason code.

### Example readiness payload

```json
{
  "status": "ok",
  "dependencies": {
    "database": { "status": "ok" },
    "stellar": { "status": "ok" }
  },
  "optional": {
    "exampleIntegration": { "status": "degraded" }
  }
}
```

When a mandatory dependency fails or times out, `status` is `"unavailable"` and the endpoint responds with `503`.

### Rollout notes

No data migration is required. Configure deployment liveness probes against `/health/live` and readiness probes against `/health/ready`. Ensure the API's outbound network access to the database and Stellar endpoints is available before enabling readiness gating.
