# ADR: Keep one projection owner and recover explicitly

**Accepted — #195, redemeine-50t2.55.10.** This decision supersedes the [v3 baseline](projection-runtime-v3-contracts-and-invariants.md) for the hosted Rabbit/Mongo path. The [greenfield contract](greenfield-projection-contract.md) governs that path.

## Decision

Retire the generic worker and redundant indexed execution machinery rather than maintain a second executor or compatibility shims. This is a retirement decision, not a claim that every legacy export has gone. Preserve shared projection semantics, complete-range access for recovery, distinct safety tests and reproducible benchmark controls. Historical adapter evidence is not a hosted feature list or a waiver of qualification.

One owner keeps ordering and write outcomes understandable without coordinating independent writers. The cost is deliberate downtime when safety cannot be established.

- **Admission:** One exclusive owner controls live delivery and offline recovery. Production admits one delivery at a time. Definitions run serially by default; width two may overlap only adjacent, proven independent definitions within a commit. Drain both before proceeding or settling. Qualification experiments do not authorize more consumers.
- **Durability:** Each definition atomically commits affected views, membership, progress and optional history. Siblings may become visible independently. ACK individually only after all definitions succeed durably or prove no work. On safe replay start at the first definition, recompute recipients and skip covered targets per generation and source. New recipients may apply. Progress proves neither source continuity nor payload equality.
- **Failure:** Reject malformed or wrong-partition input before dispatch with one non-requeue NACK. For a valid commit, retry only definitive retryable failures at the head; exhaustion pauses unsettled. Terminal failure pauses and attempts a non-requeue NACK. An unresolved mutation takes precedence: leave unsettled, block admission and retain ownership until the original outcome is proven. Never attempt settlement twice.
- **Recovery:** With admission drained, validate an independently identified, bounded, contiguous range before applying it in order without ACK. Resume explicitly only after establishing continuity. For an overtaken gap or lost proof, keep unsafe namespaces offline and follow the [owner recovery procedure](greenfield-projection-service.md#unknown-outcome-or-lost-identity) for an isolated rebuild. Never lower markers.

## When to reconsider

These are reasons to revisit the design, not settings or planned features.

| Capability | Evidence needed |
| --- | --- |
| Sharding, leases and rebalancing | One owner misses a measured capacity or availability target, and safe partitioning, fencing and handoff can be demonstrated. |
| Cross-turn caching | Repeated reads dominate profiles and invalidation preserves causal observations across replay and handoff. |
| Batching | Per-commit round trips dominate and failure tests preserve ordering, atomicity and individual settlement. |
| Adaptive concurrency | Fixed widths miss latency or throughput targets under changing load despite proven independent work. |
| Automated cutover | Repeated manual transitions exceed downtime limits and a verifiable continuity boundary and rollback exist. |
| Configurable poison policy | Real invalid-input classes require different actions without allowing valid failures to be skipped. |
| Continuous verification | Observed drift or an assurance requirement demands detection sooner than offline checks provide, with an independent source of truth. |
