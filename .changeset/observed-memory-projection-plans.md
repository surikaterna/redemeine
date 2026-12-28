---
'@redemeine/projection-runtime-store-inmemory': patch
---

Reject invalid projection plans before staging, require observed versions for updates, and expire lazy membership reads when the snapshot callback exits. In-memory fixtures can optionally enforce projection and history registrations.
