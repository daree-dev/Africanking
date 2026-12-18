# Energy Distribution Contract

Cooperative-scoped energy distribution contract for Soroban. Generation credits are assigned to cooperative members; this is not an external certificate marketplace or a claim of I-REC/ESG certification.

## Generation entry point

`record_generation` accepts a cooperative-scoped `operation_id` (or source-period identifier) alongside the generation payload. The operation ID is persisted with its result so that client or network retries are replay-safe:

- **Identical replay** — reusing an `operation_id` with the same payload returns the previously persisted result without re-applying state changes.
- **Conflicting replay** — reusing an `operation_id` with a different payload is rejected (fail-closed) and leaves state unchanged.
- **Event** — a generation event is emitted linking the `operation_id` to the total generated amount and the resulting allocation version.

## Storage and retention

Operation results are stored in persistent contract storage keyed by cooperative scope and `operation_id`. Entries are retained for the lifetime of the contract unless explicitly expired; callers should treat operation IDs as permanently reserved within their cooperative scope. No migration is required for existing generation records, which remain readable as before.

## Authorization

All state transitions remain explicit and authorization is fail-closed: only authorized cooperative members may record generation, and replay handling never bypasses authorization checks.

## Testing

Contract tests cover the expected path, duplicate and conflicting replays, invalid inputs, and storage expiry/retention assumptions. Run the contract test suite before deployment and verify event/storage compatibility and WASM-size impact.
