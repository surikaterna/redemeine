---
'@redemeine/projection-runtime-core': minor
'@redemeine/projection-runtime-store-mongodb': major
'@redemeine/projection-runtime-store-inmemory': major
'@redemeine/projection-worker-core': major
'@redemeine/projection-transport': major
---

Use the dedicated Mongo and in-memory joined store factories for set-v1. The coordinator receives a scoped snapshot-and-witnessed-turn port; readiness stays with the host. The old Mongo constructor rejects joined options and the old in-memory adapter no longer handles set-v1. Direct, scalar, and legacy batch APIs remain available on separate resources.

Approve an empty joined namespace and build it through complete source turns. The stopped inventory import API and revision-zero seed rows are no longer supported. Typed first-attach initialization still reads aggregate snapshots or named projections and writes the result in the admitted turn. Mongo retains the joined presence fence, its read-only catalog preflight and its separate transactional startup probe.

Use `storeBindings` for every definition in a multi-definition queue that includes set-v1. The coordinator resolves and validates the bindings at registration, before dispatch. Single-definition and non-set shared-store registrations still use `store`. Coverage advances only once all definitions finish.
