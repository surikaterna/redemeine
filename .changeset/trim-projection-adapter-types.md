---
'@redemeine/projection-transport': major
'@redemeine/projection-runtime-store-mongodb': major
---

Remove unused named type exports from the private adapter roots. Transport no longer exports `ProjectionRabbitWorkerOptions`, `ProjectionDeploymentDefinition`, `AcceptedBaselineReadiness`, `ProjectionTransportBaselineDocument`, `ProjectionTransportBindingDocument`, `ProjectionTransportCoverageDocument`, `ApprovedJoinedInventory` or `JoinedLinkTuple`. MongoDB no longer exports `MongoJoinedSourceCommitBootstrap`, `MongoProjectionDedupeWarning` or `MongoSourceCommitReconciliation`.

The corresponding constructor options, return types, callback parameters and document shapes remain available through inference. Runtime exports and behavior are unchanged.
