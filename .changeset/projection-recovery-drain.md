---
'@redemeine/projection-transport': patch
'@redemeine/projection-worker-core': patch
---

Keep requested recovery offline through failed Rabbit drains, resolution and clean owner handoff. Require the exact exhausted delivery in the first successful recovery interval and explicit continuity confirmation before live admission. Report sanitized ingress rejection categories after successful non-requeue NACK calls without changing readiness.

When concurrent definitions fail on the same delivery, proving one uncertain commit does not clear the other definition's replay requirement.
