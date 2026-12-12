---
'@redemeine/projection-runtime-core': major
'@redemeine/projection-worker-core': major
'@redemeine/projection-runtime-store-mongodb': major
'@redemeine/projection-runtime-store-inmemory': minor
---

Load joined memberships and their candidate projection documents in one MongoDB snapshot on uncontended turns. Keep projection callbacks outside the read transaction and reload under ordered target lanes on contention. A separate transactional presence fence serializes omitted-candidate absence checks with creations without writing anything synthetic to views or membership. Provision the reserved `_redemeine_join_document_fences` collection. Custom adapters must explicitly attest atomic absence support on snapshots before receiving absent-candidate fences.

Initialize joined Mongo stores before consumption to verify sidecar write access without rotating the fence. Joined fallback commits preserve the original write identity of each target; a concurrent turn triggers a reload instead of a stale write.

This changes the core and worker set-v1 adapter contract. Adapters must advertise `joinedCommitEvidenceCapability: 'read-bound-original-v2'`, support `atomic-all-joined-witnessed`, and forward the original same-store snapshot unchanged. Missing commit evidence or negotiation is rejected rather than treated as a raw `atomic-all` write.

Witnessed plans carry the exact read's opaque ID. A different genuine read of the same turn cannot substitute for the read used to reduce the plan.

MongoDB startup requires provisioning the sidecar with worker update and upsert grants. Both stock joined stores accept only witnessed set-v1 turns. Wrappers must honor the new forwarding contract.
