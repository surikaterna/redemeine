---
'@redemeine/projection': minor
'@redemeine/projection-runtime-core': minor
'@redemeine/projection-worker-core': minor
'@redemeine/projection-runtime-store-inmemory': minor
'@redemeine/projection-runtime-store-mongodb': minor
'@redemeine/projection-transport': minor
---

Support typed aggregate snapshot and named view initialization on effective first attach in the single-owner projection service. Bind one reader to each declared seed and use either target-local progress placement. The service commits membership provenance, state, progress and optional history together. Indexed deployments still require `own_record` for initialization.
