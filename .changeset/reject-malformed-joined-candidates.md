---
'@redemeine/projection-runtime-store-inmemory': patch
---

Validate malformed joined candidate absence lists before inspecting snapshot evidence. Witnessed commits now return a terminal rejection without writing any state, matching MongoDB.
