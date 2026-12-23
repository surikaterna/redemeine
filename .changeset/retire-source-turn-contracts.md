---
'@redemeine/projection-runtime-core': major
'@redemeine/projection-worker-core': patch
---

Remove the legacy source-turn store, receipts, witnessed fences, native capture proofs and private warning types. Capture options are now the fifth argument to `captureProjectionSourceEvent`; the worker uses this signature. Unified commits and per-application history do not provide source-wide receipts.
