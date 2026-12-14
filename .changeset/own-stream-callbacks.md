---
'@redemeine/projection-worker-core': patch
---

Preserve non-enumerable own event handlers and candidate selectors when registering indexed and greenfield projections, so matching deliveries no longer silently skip their effects.
