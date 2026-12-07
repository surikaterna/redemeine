---
'@redemeine/projection-runtime-store-mongodb': patch
'@redemeine/projection-worker-core': patch
'@redemeine/projection-runtime-core': patch
---

Use revision- and incarnation-fenced Mongo field updates for controlled greenfield projection turns. Preserve finalized BSON member order without changing JSON-value history, keep no-op writes metadata-only, and retain full writes for commands that cannot be lowered safely.

Lower ordered field additions and removals from copied objects and tail edits from copied arrays without resending retained payloads. Reuse snapshot validation for unchanged primitive operands.
