---
'@redemeine/projection-worker-core': patch
'@redemeine/projection-runtime-core': patch
---

Keep finalized greenfield projection state between handlers, including equal-content replacements that change object key order. Record unchanged primitive visits as no-ops and preserve distinct equal-array replacements. Replay finalized key order using localized history edits without materializing content-noop join candidates.
