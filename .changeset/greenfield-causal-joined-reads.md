---
'@redemeine/projection-runtime-store-mongodb': minor
'@redemeine/projection-transport': patch
---

Add an explicit exclusive-owner Mongo store factory and use it in the greenfield Rabbit service to replace the joined read-only transaction with sequential causal majority reads. A new owner establishes a causal floor on first joined use. The raw constructor retains snapshot reads, and direct writes, joined write atomicity and unknown-outcome fail-stop are unchanged.

At either definition width, joined observations (including re-observation after seed reads) inherit the epoch floor and completed owner operation times without sharing an active session. Delivery remains serial by default.

The hosted service requires a discovery-enabled Mongo URI with an explicit `replicaSet`. It rejects `directConnection=true`, `loadBalanced=true`, and unnamed topologies before admission so a demoted primary cannot decide an ACK.
