---
"@redemeine/testing": patch
---

Run test depot projections through the hosted commit coordinator in memory. Commands now project their events together with per-stream sequences. Unsupported registrations fail at setup, and a failed projection stops further dispatches.
