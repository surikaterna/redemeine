---
'@redemeine/projection-worker-core': patch
'@redemeine/projection-runtime-core': patch
---

Keep finalized greenfield projection state between handlers and in storage, including equal-content replacements that change object key order. Record unchanged primitive visits as no-ops and preserve distinct equal-array replacements. History replays JSON values, including array order, without requiring object key order or materializing content-noop join candidates.
