---
'@redemeine/projection-runtime-store-mongodb': major
---

Remove the independent Mongo CRUD, scalar link, checkpoint, dedupe and atomic-many stores, patch planner, telemetry and associated exports. Only the unified store remains; target progress does not provide batch watermarks or migrate old collections.
