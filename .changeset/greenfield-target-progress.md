---
'@redemeine/projection-runtime-core': minor
'@redemeine/projection-worker-core': minor
'@redemeine/projection-runtime-store-inmemory': minor
---

Add a greenfield commit path with target-local replay for both marker placements, binding-local join cardinality over one membership record shape, and optional per-application JSON Patch history. Expose a transport-independent dispatch port and an atomic persistence contract with an in-memory reference implementation.

Greenfield admission rejects indexed join seed configuration and ambiguous mixing of `.joinRight()` with plain sibling joins in shared DSL definitions. The indexed coordinator and its seed semantics remain available separately.
