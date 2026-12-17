# Projection Runtime v3 Crash/Chaos Safety Matrix (B7Y-12)

This historical matrix records v3 safety targets, not current guarantees. Shard leases, hydration status, generation switches and configurable poison classification are retired. For hosted Rabbit/Mongo, follow the [single-owner ADR](projection-runtime-simplicity.md) and [hosted recovery procedure](projection-runtime-vnext-runbook.md#hosted-recovery-and-incident-evidence).

Related references:

- [Projection Runtime v3 Operational Runbook and Release Gates](/docs/architecture/projection-runtime-vnext-runbook)
- [Projection Runtime v3 Contracts and Invariants](/docs/architecture/projection-runtime-v3-contracts-and-invariants)

## How to use this matrix

For each failure mode:

1. identify contract scope,
2. verify durable evidence,
3. execute playbook,
4. confirm the referenced conformance/integration tests stay green.

The B7Y rows preserve historical evidence for adapters implementing those contracts. They do not describe an automatic polling handoff. Shadow generation cutover remains a separate control. The class-based poison policy below does not apply to the [hosted owner](projection-runtime-simplicity.md): invalid input is rejected before dispatch, while terminal failure on a valid commit pauses admission for recovery.

For hosted Rabbit/Mongo incidents use [hosted recovery and incident evidence](projection-runtime-vnext-runbook.md#hosted-recovery-and-incident-evidence). Keep admission closed for unresolved writes. On safe replay, current recipients with covered target-local progress skip; uncovered recipients may apply. An empty recipient set is valid, but a saved membership with no corresponding view is terminal, not an indexed router warning.

## Failure-mode matrix

| Failure / chaos mode | Contract area (B7Y) | Durable evidence | In-memory risk surface | Expected outcome / guarantee | Recovery playbook |
|---|---|---|---|---|---|
| Consumer crash after ingest but before durable ack barrier completion | B7Y-01, B7Y-10 | Durable publish/commit outcome and ack barrier decision trail | In-flight message handling and retry timers | Message is not falsely acked; replay is safe once durable boundary is restored | Runbook Playbook A |
| Malformed/garbage/oversized/binary payload flood | B7Y-02, B7Y-10 | Poison class/action decisions in adapter/store boundary logs/metrics | Parser/decode buffers and local transient classification context | Deterministic class->action behavior (retry/dead-letter/drop) with no silent success | Runbook Playbook B |
| Lease owner death and shard takeover churn | B7Y-03, B7Y-10 | Lease owner token/epoch and checkpoint monotonic history | Local lease heartbeat loop and in-memory scheduling backlog | New owner can continue from checkpoint without reordering guarantees violation | Runbook Playbook C |
| Replay overlap during adapter restart | B7Y-04, B7Y-10 | Durable dedupe key/retention markers and checkpoint progression | Hot dedupe cache and in-flight fanout | Retained durable keys suppress covered duplicates | Runbook Playbook A |
| Hydration interrupted mid-transition | B7Y-05, B7Y-11 | `_projection.status` persisted with hydration status fields | Temporary hydration buffers and local state assembly | Status remains externally visible; resume does not invent hidden transition states | Runbook Playbook E |
| Shadow rebuild interrupted near cutover | B7Y-06, B7Y-11 | Generation id + readiness status + cutover/rollback state | Local rebuild executor and cutover coordination queue | Cutover only when readiness criteria met; rollback-safe path preserved | Runbook Playbook E |
| OCC conflict storm (high write contention) | B7Y-07, B7Y-11 | Failure category (`conflict`) and write precondition evidence | Stale snapshot and retry queue pressure | Retryable conflict behavior deterministic; terminal vs retryable remains explicit | Runbook Playbook D |
| Transient store instability | B7Y-07, B7Y-11 | Failure category (`transient`) and retry outcome trail | Queue-local backoff state | Known retryable failures allow a fresh attempt; unresolved writes block admission | Runbook Playbook D |
| Terminal write failures (invalid requests) | B7Y-07, B7Y-11 | Failure category (`terminal`) in write outcomes | Message-local transient state | Terminal failures do not endlessly retry/requeue | Runbook Playbook D |

## Observability checklist per incident

- Delivery identity, durable outcome and settlement timeline
- Last known durable checkpoint and shard ownership state for sharded adapters; owner pause, target progress and any explicit recovery interval for hosted deployments
- Dedupe marker progression for affected stream/document keys
- OCC/transient/terminal error category distribution
- Poison class/action distribution and recent outliers
- Relevant test suite references for the impacted contract area

## Minimum evidence for closure

Before closing an incident as mitigated:

1. durable boundary integrity is verified,
2. recovery playbook steps are executed and logged,
3. no contradiction is found against B7Y contract tests,
4. all [mandatory release gates](projection-runtime-vnext-runbook.md#release-gate-checklist-commands--evidence) are green.
