---
'@redemeine/projection-runtime-store-mongodb': patch
---

Fence stale joined reductions against supported Mongo saves even when checkpoint and timestamp are unchanged. Add a read-only deployment preflight for the joined-document fence catalog, separate from the worker's startup permission probe.
