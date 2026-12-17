---
'@redemeine/projection-runtime-core': major
---

Remove `ProjectionIngress`, its push results, decisions and acknowledgement lifecycle types, and `ProjectionCatchupPollingAdapter`. Use the greenfield commit coordinator for authored source commits. `ProjectionIngressEnvelope`, `ProjectionIngressPriority` and the standalone `EventStoreCatchUpSubscription` remain available.
