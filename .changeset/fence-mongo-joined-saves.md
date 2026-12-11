---
'@redemeine/projection-runtime-store-mongodb': patch
---

Fence stale joined reductions against supported Mongo saves even when checkpoint and timestamp are unchanged. Keep unversioned rows eligible for first adoption after a seed save and batch refresh, while preserving the legacy-writer guard on adopted rows. Add a read-only deployment preflight for the joined-document fence catalog, separate from the worker's startup permission probe.
