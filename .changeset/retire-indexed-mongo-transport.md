---
'@redemeine/projection-transport': major
'@redemeine/projection-worker-core': major
---

Remove the indexed Mongo transport store, registry hashes, accepted-boundary probes, coverage metadata and joined cutover APIs, and the worker's `joinSeedDeployments` mapper. Complete range reads and authenticated seed reader binding remain. Target-local replay does not replace source admission or coverage.
