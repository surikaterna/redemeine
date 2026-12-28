---
"@redemeine/projection": major
---

Keep the returned builder when first binding a factory-free projection: use `const view = base.mirror(source)` or `const view = base.initialState(factory)`, not a separate call followed by `base.build()`. Each first binding now forks the configuration so old handles cannot accidentally reuse a different state or hook.

Let TypeScript infer the stage returned by `createProjection(name)`. `ProjectionBuilder<T>` and `ProjectionCommitBuilder<T>` now always describe bound state, even for `unknown`. A mirror preserves compatible extra fields and checks every possible source and view branch for incompatible reads and writes.
