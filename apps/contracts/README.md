# Contracts

Soroban smart contracts for the cooperative energy platform.

## Crates

- `energy_token` — generation credits assigned to cooperative members.
- `distribution` — cooperative distribution and member management.

## Resource and scalability benchmarks (#222)

Benchmarks measure generation and member-update paths at representative and
maximum configured member counts so cooperative sizes can grow beyond
unit-test scenarios without exceeding Soroban network resource limits.

### Budget limits

Operations that cannot fit safely within network resource limits are rejected
fail-closed. The documented budgets are:

| Operation | Representative members | Max members | CPU budget | Memory budget | Storage growth |
| --- | --- | --- | --- | --- | --- |
| Generation credit assignment | 10 | 100 | within network limit | within network limit | O(1) per member |
| Member update | 10 | 100 | within network limit | within network limit | O(1) per member |

### Batch / pagination design

Benchmark results justify processing member updates in bounded batches rather
than unbounded loops. Callers should paginate member updates when the
configured member count approaches the maximum, keeping each invocation within
the documented CPU, memory, and storage budgets.

### Validation

Run reproducible test-env benchmarks with:

```sh
cargo test -p energy_token
cargo test -p distribution
```

Record CPU, memory, and storage growth from these runs when changing member
limits or batch sizes. Preserve existing persisted state; no migration is
required for the benchmark and budget-limit additions.
