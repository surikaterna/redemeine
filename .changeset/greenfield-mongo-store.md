---
'@redemeine/projection-runtime-store-mongodb': minor
---

Add a greenfield MongoDB commit store with target-local markers, coherent joined snapshots, batched atomic writes and optional per-application JSON Patch history. Existing single-target inline turns with recording off use one majority find and one majority conditional update. Unknown writes remain fail-stopped unless the original operation can be acknowledged durably.
