---
'@redemeine/projection-runtime-core': major
---

Remove the private polling executor, its options and batch statistics exports. Use the hosted source-commit coordinator for target-local progress, atomic definition writes and membership routing. It does not emulate polling cutover, scalar link replacement or missing-target warning callbacks. Shared subscription and store contracts remain available. No public authoring, testing or CLI exports change.
