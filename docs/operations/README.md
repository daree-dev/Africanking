# Operations Runbook

Operational guidance for running the cooperative-management platform. Generation credits are assigned to cooperative members; this is not an external certificate marketplace and makes no I-REC/ESG certification claim.

## Backup, Restore, and Disaster Recovery

### RPO / RTO targets

| Data class | RPO | RTO | Notes |
| --- | --- | --- | --- |
| Relational database (Supabase Postgres) | 15 min (PITR) | 2 h | Daily full snapshot + WAL/PITR window |
| Migrations (`supabase/migrations`) | 0 (versioned in git) | 30 min | Replayed from the tagged release commit |
| Audit records | 15 min | 2 h | Stored in DB; also reconciled against Stellar evidence |
| Contract manifests | 0 (versioned in git) | 30 min | Immutable once deployed; source of truth is the repo + Stellar |

### Backup scope

- **Database**: automated daily snapshots plus point-in-time recovery (PITR) enabled on the Supabase project. Retain at least 30 days.
- **Migrations**: every migration is committed under `supabase/migrations` and tagged with the release. Never edit an applied migration; add a new one.
- **Audit records**: covered by the database backup. Because audit rows reference on-chain activity, they are additionally reconcilable against Stellar (see below).
- **Contract manifests**: committed to the repo and recorded on Stellar. The deployed contract IDs and wasm hashes are the immutable evidence; the repo manifest must match them.

### Restore order

1. **Provision** a fresh Supabase project (do not restore over production).
2. **Restore the database** from the most recent snapshot, then replay PITR to the target timestamp.
3. **Apply migrations** from the release tag up to the restored schema version; verify `supabase_migrations.schema_migrations` matches the expected set.
4. **Restore configuration** (env vars, secrets, contract manifests) from the release tag. Do not copy secrets into tickets or evidence.
5. **Reconcile against Stellar** (see below) before cutting traffic over.
6. **Cut over** DNS/connection strings only after consistency checks pass.

### Reconciliation against immutable Stellar evidence

Stellar is the source of truth for on-chain events (credit assignments, contract invocations). After restore:

- For each audit record that references a transaction hash, confirm the transaction exists on the expected network and its ledger close time is consistent with the restored row.
- Compare the restored contract manifest (contract IDs + wasm hashes) against the on-chain contract data. Any mismatch is a data gap — do not cut over.
- Record any audit rows present on-chain but missing in the restored DB (or vice versa) as explicit data gaps in the rehearsal log.

### Post-restore consistency checks

Automate these checks and run them as part of every rehearsal and restore:

- Schema version matches the release tag's migration set.
- Row counts for core tables (members, credit assignments, audit records) are within expected bounds of the pre-restore snapshot.
- Every audit record with a `tx_hash` resolves on Stellar.
- Contract manifest hashes match on-chain wasm hashes.
- No orphaned foreign keys (run the standard integrity queries).

### Staged restore rehearsal

Run a rehearsal at least quarterly and before any high-risk migration:

1. Restore the latest snapshot into a staging project and replay PITR to a chosen timestamp.
2. Apply migrations and configuration from the release tag.
3. Run the post-restore consistency checks above.
4. Record measurable results in the rehearsal log:
   - **Recovery time**: wall-clock from restore start to checks passing (compare against RTO).
   - **Data gap**: rows/events present on-chain but missing after restore, and vice versa (compare against RPO).
5. Attach **sanitized** evidence (no secrets, no PII): check output, timings, and gap counts.

### Rehearsal log template

```
Date:
Release tag:
Snapshot / PITR target:
Restore start / checks-passed (recovery time):
RTO target vs actual:
Data gaps (on-chain vs restored):
Consistency checks: PASS / FAIL (attach sanitized output)
Follow-ups:
```

### Risk and rollout

This is a high-risk area. Preserve existing data: never restore over production, always restore into a fresh project first. Any migration or rollout requirement must be documented in the release notes and validated by a rehearsal before it reaches production.

## Incident Runbooks

These runbooks cover the three operational incident classes: meter ingestion outages, chain (Stellar) delays, and data corrections that affect issued allocations. Generation credits are assigned to cooperative members; nothing here implies an external certificate marketplace or I-REC/ESG certification.

### Prerequisites (all incident classes)

- Access to the Supabase project (read-only by default; write access only via the approved tooling below).
- Access to the Stellar network explorer / Horizon endpoint for the target network.
- Membership in the `#ops-incidents` channel and the on-call rotation.
- A clean checkout of the release tag currently deployed:

```bash
git clone <repo-url> && cd <repo>
git checkout <release-tag>
cp .env.example .env   # fill from the secret manager; never commit
```

### Ownership

| Role | Responsibility |
| --- | --- |
| On-call operator | Detection, triage, safe retry, initial customer comms |
| Cooperative admin | Approval for any action that mutates member credits or allocations |
| Engineering lead | Escalation owner for unresolved or data-integrity incidents |

### Hard rule: no manual database edits

**Never** edit production rows directly (SQL console, `psql`, ad-hoc scripts) to fix ingestion, chain, or allocation state. Manual edits bypass the audit trail and chain reconciliation, and will be flagged as data corruption. All corrections must go through the audited reconciliation tooling below, which writes audit records and reconciles against Stellar. If the tooling cannot express a correction, escalate to the engineering lead — do not hand-edit.

---

### Incident class 1: Meter ingestion stopped

**Detection**

- Ingestion health check fails or no new readings for a meter beyond its expected interval.
- Alert: `ingestion_stale` (no readings received within 2x the meter's reporting interval).

**Triage**

1. Confirm scope: single meter, a cooperative, or all meters.
2. Check the ingestion worker logs and the last successful reading timestamp per meter.
3. Verify upstream meter/gateway connectivity and credentials (do not paste secrets into tickets).

**Safe retry**

Dry-run first, then retry only the affected window:

```bash
# Dry-run: show what would be ingested, no writes
npm run ingest -- --dry-run --since <ISO-timestamp> --meter <meter-id>

# Safe retry after dry-run output is reviewed
npm run ingest -- --since <ISO-timestamp> --meter <meter-id>
```

Expected outcome: dry-run lists the pending readings and exits without writing; the retry ingests them idempotently (duplicate readings are ignored) and writes audit records.

**Escalation**

- Single meter unresolved after retry → notify the cooperative admin.
- Cooperative-wide or all-meter outage → escalate to the engineering lead immediately.

**Customer communication**

- Notify the affected cooperative that readings are delayed, the affected window, and the expected resolution. Do not estimate credit amounts until ingestion is reconciled.

---

### Incident class 2: Transactions pending / chain delay

**Detection**

- Submitted Stellar transactions remain pending beyond the expected ledger close window.
- Alert: `chain_tx_pending` (transaction unconfirmed after N ledgers).

**Triage**

1. Identify the pending transaction hashes and their intended effect (credit assignment, contract invocation).
2. Check the Stellar network status and Horizon for the transaction's current state (pending, failed, or dropped).
3. Confirm the transaction was not already applied on-chain before retrying (avoid double-application).

**Safe retry**

Reconcile first, then resubmit only transactions confirmed absent on-chain:

```bash
# Dry-run reconciliation: compare local pending state against Stellar
npm run reconcile -- --dry-run --network <testnet|mainnet>

# Resubmit confirmed-absent transactions
npm run reconcile -- --resubmit --network <testnet|mainnet>
```

Expected outcome: dry-run reports each pending tx as `applied`, `failed`, or `absent`; resubmit only acts on `absent` transactions and records audit entries.

**Escalation**

- Network-wide Stellar degradation → escalate to the engineering lead and monitor the Stellar status page.
- Any transaction whose on-chain state conflicts with local state → stop and escalate; do not force-resolve.

**Customer communication**

- Inform affected cooperatives that credit assignments are delayed due to network conditions, and that no credits are lost — assignments will reconcile once the chain confirms.

---

### Incident class 3: Data correction affecting an issued allocation

**Detection**

- A corrected meter reading or member record is found to affect an allocation already issued to a cooperative member.
- Reported via support ticket or discovered during reconciliation.

**Triage**

1. Identify the corrected reading/record and the affected allocation(s) and member(s).
2. Determine whether the allocation was already recorded on-chain (check Stellar evidence).
3. Document the discrepancy before any change.

**Cooperative approval required**

Any correction that changes an issued allocation **requires explicit cooperative admin approval** before execution. Record the approval (who, when, ticket reference) in the incident log. Do not proceed without it.

**Safe correction (dry-run then apply)**

```bash
# Dry-run: show the proposed correction and affected allocations, no writes
npm run reconcile -- --dry-run --correction <correction-id>

# Apply after cooperative approval is recorded
npm run reconcile -- --apply-correction <correction-id>
```

Expected outcome: dry-run lists the before/after allocation values and affected members; apply writes the correction, emits audit records, and reconciles the resulting state against Stellar.

**Escalation**

- Correction that cannot be reconciled against on-chain evidence → escalate to the engineering lead.
- Disagreement with the cooperative on the correction → hold and escalate; never apply unilaterally.

**Customer communication**

- Notify the affected cooperative member(s) of the correction, the reason, and the resulting allocation change, after approval and application.

---

### Validation: staging rehearsal

Before relying on these runbooks, rehearse at least one scenario in staging and update this document with any observed gaps:

1. From a clean checkout of the release tag, run the dry-run command for the chosen scenario and confirm it makes no writes.
2. Run the corresponding apply/retry command in staging and confirm audit records are written and state reconciles against Stellar testnet.
3. Record the observed gaps and update the relevant runbook section.

### Risk and rollout

These procedures are high-risk. Preserve existing data: always dry-run before applying, never hand-edit the database, and require cooperative approval for any change to issued allocations. Any migration or rollout requirement must be documented in the release notes and validated by a staging rehearsal before production use.
