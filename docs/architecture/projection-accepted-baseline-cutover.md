# Accepted existing-state baseline (redemeine-yscg, foundation)

**Standalone Mongo controls only.** The indexed Rabbit worker and source-tail poller are retired.
This is not a deployment path for the [hosted service](greenfield-projection-service.md).
An accepted baseline does not enable consumption, enforce continuity or authorize migration.

This is an **operator acceptance of existing state**, not a historical audit. Choose a complete
Tapeworm commit boundary B for each existing source UUID; a legacy event-level checkpoint does
not establish B. The operator accepts all pre-B omissions, duplicate effects, state and links
as-is. A wrong B can permanently skip commits. Never advertise pre-cutover completeness or
exactly-once processing. There is no automatic rollback that restores historical correctness.

Before admitting a source, stop and drain **every** old writer, including possible restarts.
Record operator identity/time and the old-writer stop declaration; this is an operational
attestation, **not** a fence or cryptographic proof. Prefer revoking old write credentials and
probing with the actual old identity where available. The same old collection remains writable:
an old writer continuing after cutover invalidates post-cutover guarantees. First-touch Mongo
transactions compare the original legacy state, checkpoint and updatedAt; detected stale writes
are rejected for operator inspection. Subsequent writes detect changed checkpoint/updatedAt
when possible; unchanged or deliberately restored values cannot prove an old writer absent.

Configure a **nonempty finite explicit list of UUIDs** bound to the same immutable queue; no
all-source enumeration or dynamic birth inference.
An operator may explicitly accept B=-1 on an existing empty source with its historical risk.
New-source birth registration is disabled until authoritative creation and absent-target evidence
can be checked. A seq0 commit or a queue delivery alone is not such evidence.
`installAcceptedBaseline` persists a per-(queue, UUID) v2 immutable majority-acknowledged row;
v1 rows are rejected because their caller-declared tail readiness did not prove source availability.
The unique non-TTL Tapeworm index supports an exact-B lookup (B>=0) and a descending per-source
high-watermark query H. H=-1 is genuine empty history only for B=-1. Missing B, `H<B`, malformed
boundaries and incomplete requested ranges fail closed. A probe alone does not scan for interior gaps. Observed H and index identity are persisted separately as diagnostic
readiness, not a promise of future publication.

Standalone admission checks the immutable registry proof, accepted record and joined adoption,
then probes the source before reading or creating coverage. The coordinator can request bounded
complete predecessors for an explicit commit. Coverage starts at B+1 and advances by expected
predecessor only after definitions complete. Neither probes nor coverage drive a background tail.

There is no startup/reconnect catch-up, source polling, Rabbit registry/B/coverage admission or
pre-ACK coverage gate. Optional indexed payload equality, verified pre-B `none` redispatch and
durable delayed-retry confirmation were removed with the worker. This does **not** suppress
manual effects: the standalone coordinator's `process()` can still dispatch a `none` input
at or before B without comparing it to the historical commit. Do not treat readiness probes
as payload verification. Target-local hosted replay
cannot repair an overtaken gap. Do not lower progress; follow the
[operator recovery procedure](greenfield-projection-service.md#owner-lifecycle-and-proof).

For `in_document`, immutable direct one-source-to-one-target routing and stable target lifetime are
deployment assumptions; no joins, fanout or link mutation. For `own_record`, the first post-B
transaction writes the final sequence for this source even if it has no target. `none` has no
projection dedupe marker or checkpoint. Handler effects must remain pure and warnings advisory.

The prior draft rebuild migration modules, CLI, receipts and generation pointer have been removed.
Opt-in fresh-generation rebuild is tracked separately as `redemeine-awq1`, not inferred from
accepted existing documents. Do not run mixed writers. No sharding, saga, SDK removal, automatic
spill, or historical verification is included.
