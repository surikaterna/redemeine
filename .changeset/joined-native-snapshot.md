---
'@redemeine/projection-runtime-core': patch
'@redemeine/projection-worker-core': patch
'@redemeine/projection-runtime-store-mongodb': patch
'@redemeine/projection-runtime-store-inmemory': patch
---

Load joined memberships and their candidate projection documents in one MongoDB snapshot on uncontended turns. Keep projection callbacks outside the read transaction and reload under ordered target lanes on contention. Fence omitted, absent candidates in the atomic commit so independent turns cannot both act on mutually stale absence assumptions. MongoDB claims and removes temporary document keys in the same transaction. No marker is left in the projection collection or included in projection change receipts; raw collection change streams may expose the internal insert and delete operations.
