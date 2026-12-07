---
'@redemeine/projection-runtime-store-mongodb': patch
---

Reuse the exclusive serialized owner's causal primary-majority read protocol for direct projections with separate cursor records. The ordinary constructor keeps multi-command snapshot reads; view, cursor and history writes still commit atomically.
