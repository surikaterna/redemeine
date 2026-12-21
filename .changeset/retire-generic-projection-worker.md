---
'@redemeine/projection-worker-core': major
---

Remove `createProjectionWorkerCore`, `createProjectionWorkerReplayPollingAdapter` and their push, batching, state-cache, replay and routing contracts. Use `createGreenfieldProjectionCommitCoordinator` for authored source commits. There is no push or polling compatibility layer. The indexed commit coordinator and hosted recovery remain available.
