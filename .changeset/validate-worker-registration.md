---
'@redemeine/projection-worker-core': patch
---

Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections. Observe rejected initial state promises and thenables before failing the turn without writing progress.
