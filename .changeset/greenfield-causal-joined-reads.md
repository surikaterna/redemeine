---
'@redemeine/projection-runtime-store-mongodb': minor
'@redemeine/projection-transport': patch
---

Add an explicit exclusive-owner Mongo store factory and use it in the greenfield Rabbit service to replace the joined read-only transaction with sequential causal majority reads. A new owner establishes a causal floor on first joined use. The raw constructor retains snapshot reads, and direct writes, joined write atomicity and unknown-outcome fail-stop are unchanged.
