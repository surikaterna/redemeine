---
'@redemeine/projection-runtime-core': patch
'@redemeine/projection-worker-core': patch
'@redemeine/projection-transport': patch
---

Reuse immutable event data for greenfield first attach and offline recovery without duplicating payloads. A lean recovery reader now transfers the complete result graph (including aliases) to the worker before replay; dispatch receives deeply frozen commits. Indexed coordinators configured with join initializers likewise take ownership of their dispatched commits and gap results, and invoke selectors without a receiver. Providers must return plain JSON with dense built-in arrays, not subclass instances or host objects, and must not mutate transferred data after handing it off. Projection drafts and seed-state provider contracts are unchanged.
