---
'@redemeine/projection-transport': patch
'@redemeine/projection-worker-core': patch
---

Keep requested recovery offline through failed Rabbit drains, resolution and clean owner handoff. Require the exact exhausted delivery in the first successful recovery interval and explicit continuity confirmation before live admission. Report sanitized ingress rejection categories after successful non-requeue NACK calls without changing readiness.

Replay the exact uncertain delivery during recovery if a serial tail was skipped or a parallel sibling may have been fenced. If applying a required recovery interval fails, repeat its full ordered commit identities after proof. Preserve `retryInterval` alongside `retryHead` on standalone handoff. Hosted owners read existing markers and write a bounded `v2` marker for interrupted intervals; finish recovery before downgrading.

Without an armed recovery, proof still permits normal redelivery. Preserve `pendingRedelivery` across standalone handoff; hosted owners persist the exact identity in a `v3` marker until replay completes. Complete redelivery before downgrading.
