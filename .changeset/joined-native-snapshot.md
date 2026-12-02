---
'@redemeine/projection-runtime-core': major
'@redemeine/projection-worker-core': major
'@redemeine/projection-runtime-store-mongodb': major
'@redemeine/projection-runtime-store-inmemory': minor
---

Load joined memberships and their candidate projection documents in one MongoDB snapshot on uncontended turns. Keep projection callbacks outside the read transaction and reload under ordered target lanes on contention. A separate transactional presence fence serializes omitted-candidate absence checks with creations and deletes without writing anything synthetic to views or membership. Provision the reserved `_redemeine_join_document_fences` collection and upgrade all writers of a set-v1 view together. Custom adapters must explicitly attest atomic absence support on snapshots before receiving absent-candidate fences.

Initialize joined Mongo stores before consumption to verify sidecar write access without rotating the fence. Joined fallback commits preserve the original incarnation of each target even when another document in the same turn requires legacy adoption; a replaced document triggers a reload instead of a stale write.

This changes the core and worker set-v1 adapter contract. Adapters must advertise `joinedCommitEvidenceCapability: 'read-bound-original-v2'`, support `atomic-all-joined-witnessed`, and forward the original same-store snapshot unchanged. Missing commit evidence or negotiation is rejected rather than treated as a raw `atomic-all` write.

Witnessed plans carry the exact read's opaque ID. A different genuine read of the same turn cannot substitute for the read used to reduce the plan.

MongoDB's upgrade requires provisioning the sidecar with worker update and upsert grants before startup and stopping old writers before starting upgraded ones. The stock InMemory store adds witnessed-mode support without changing existing authored `atomic-all` requests or adding a deployment prerequisite. Upgrade InMemory before using the new coordinator for set-v1 turns; adapters wrapping it must still honor the new forwarding contract.
