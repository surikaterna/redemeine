---
'@redemeine/projection-worker-core': major
---

Remove the indexed commit coordinator, definition executor, source commit reducer and their exclusive types. The Greenfield coordinator does not provide indexed ordering, gap recovery or source-wide receipts.
