---
'@redemeine/projection-runtime-store-mongodb': patch
'@redemeine/projection-transport': patch
---

Read decoded greenfield views and let MongoDB enforce their final size on updates. Outgoing limits remain local. Transaction-body overflow rolls back and is terminal; direct overflow now pauses the owner without settlement or automatic replay, including unchanged single-recipient joins.
