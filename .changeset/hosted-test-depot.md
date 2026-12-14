---
"@redemeine/testing": minor
---

Run test depot projections through the hosted commit coordinator in memory. Each command projects its events together with per-stream sequences. Primary events without a matching handler no longer create a view or run `afterEach`; querying a missing view returns `null`. Register a handler for each event that should trigger the hook.

Unsupported registrations fail at setup. After event application starts, a failed dispatch invalidates the depot, including queued commands and reads. Create a fresh depot instead of retrying against potentially partial state. Clean command decision rejections remain recoverable.
