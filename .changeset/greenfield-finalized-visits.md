---
'@redemeine/projection-worker-core': patch
---

Keep finalized greenfield projection state between handlers, including equal-content replacements that change object key order. Preserve captured replacements and make history replay reproduce the finalized key order without materializing content-noop join candidates.
