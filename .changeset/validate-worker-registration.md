---
'@redemeine/projection-worker-core': patch
'@redemeine/projection-transport': patch
'@redemeine/testing': patch
'@redemeine/projection': patch
---

Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections with the worker, hosted service or test depot. The depot now preserves non-enumerable hooks. Standalone `testProjection` fixtures still resolve callable aliases lazily. Observe rejected initial state promises and thenables before failing the turn without writing progress.

Preserve hidden deduplication and join membership fields. Reject asynchronous or generator results from inherited handlers before `inherit.extend` runs the extension. `testProjection` also enforces synchronous initial state factories.
