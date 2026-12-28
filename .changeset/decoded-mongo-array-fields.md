---
'@redemeine/projection-runtime-store-mongodb': patch
'@redemeine/projection-transport': patch
---

Preserve JSON objects inside MongoDB projection arrays named `constructor`, `toString`, or other inherited property names when reading standalone and hosted snapshots.
