---
'@redemeine/projection': major
---

Remove `ProjectionDedupeWarningPolicy` and the optional `warnings` field from `in_document` and `own_record` deduplication. Delete warning thresholds from typed configurations and keep the selected strategy. The thresholds had no runtime effect and have no replacement.
