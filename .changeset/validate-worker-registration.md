---
'@redemeine/projection-worker-core': patch
'@redemeine/projection-transport': patch
'@redemeine/testing': patch
---

Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections with the worker, hosted service or test depot. The depot now preserves non-enumerable hooks. Standalone `testProjection` fixtures still resolve callable aliases lazily. Observe rejected initial state promises and thenables before failing the turn without writing progress.
