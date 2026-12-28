# @redemeine/projection

## 1.0.0-pre.6

### Major Changes

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`d7cfb08`](https://github.com/surikaterna/redemeine/commit/d7cfb081a47efaf78da40196bc0e72c8d83c6a4f) Thanks [@spralle](https://github.com/spralle)! - Keep the returned builder when first binding a factory-free projection: use `const view = base.mirror(source)` or `const view = base.initialState(factory)`, not a separate call followed by `base.build()`. Each first binding now forks the configuration so old handles cannot accidentally reuse a different state or hook.

  Let TypeScript infer the stage returned by `createProjection(name)`. `ProjectionBuilder<T>` and `ProjectionCommitBuilder<T>` now always describe bound state, even for `unknown`. A mirror preserves compatible extra fields and checks every possible source and view branch for incompatible reads and writes.

- [#211](https://github.com/surikaterna/redemeine/pull/211) [`a4ad62b`](https://github.com/surikaterna/redemeine/commit/a4ad62bc16bd42de453b66b80297c8554a0fec36) Thanks [@spralle](https://github.com/spralle)! - Remove `ProjectionDedupeWarningPolicy` and the optional `warnings` field from `in_document` and `own_record` deduplication. Delete warning thresholds from typed configurations and keep the selected strategy. The thresholds had no runtime effect and have no replacement.

### Minor Changes

- [#178](https://github.com/surikaterna/redemeine/pull/178) [`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8) Thanks [@spralle](https://github.com/spralle)! - Initialize an explicitly attached native projection join from either a typed aggregate snapshot or a named projection document. Keep live aggregate events, ordinary forward-only subscriptions, and membership controls unchanged. Deployment-bound readers choose exact inclusive source-commit proof or explicit unknown coverage; both native stores persist initialized membership provenance atomically with the target, progress, and configured change history.

  Prepared native turns reuse a fenced read set across seed waits, and recorded turns recover exact durable receipts after a seed provider failure. New Mongo receipts with seed provenance intern repeated descriptors on disk without changing public ordered transitions. Upgrade raw readers before using the new encoding; forward-only cutover and seed reads do not bridge pre-activation events.

  An initialized attach resolves unknown membership after the handler returns, before `afterEach` or the next event can observe an uninitialized draft. Membership discovery can batch keys from sibling handlers on the same event without applying their edits, initializers, or hooks.

  Growing the validated required membership set no longer consumes the ordinary replan allowance. This lets retained fanout with non-portable state complete even when sibling probing cannot batch it; snapshot counts are not reduced.

  Reject inherited or accessor seed write metadata without invoking it. A reader must return `null` to request a retry for an unavailable seed; `undefined` is malformed. Do not mutate in-flight source-commit inputs; the coordinator path does not add a full-target copy.

  Validate optional write-envelope fields even on raw requests without a seed version. Transparent outer proxies can still forward ordinary unversioned requests.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`7c687e6`](https://github.com/surikaterna/redemeine/commit/7c687e6072f1f7586a978987674399850bd9d9e8) Thanks [@spralle](https://github.com/spralle)! - Add the definition-only `@redemeine/projection/seed-contract` entry point for runtime integrations, with ESM and CommonJS support. Keep the existing root authoring API unchanged and use its definitions for both runtime dispatch and CLI schema discovery.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1) Thanks [@spralle](https://github.com/spralle)! - Support typed aggregate snapshot and named view initialization on effective first attach in the single-owner projection service. Bind one reader to each declared seed and use either target-local progress placement. The service commits membership provenance, state, progress and optional history together. Indexed deployments still require `own_record` for initialization.

- [#177](https://github.com/surikaterna/redemeine/pull/177) [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6) Thanks [@spralle](https://github.com/spralle)! - Add opt-in native projection join membership sets. `.joinRight()` selects candidate targets from typed events; joined handlers receive the deduplicated union with saved members and explicitly attach or detach their current target. Registration rejects selector maps without set-mode opt-in. Native stores fence even empty membership observations atomically with document writes, source progress and change receipts. Existing singleton generations stay unchanged; set generations require an explicit forward cutover and dedicated Mongo collections.

  After explicit `.deduplication(...)`, `.build()` infers a commit-native definition through subsequent fluent calls; `.buildCommitDefinition()` remains available. MongoDB confirms an unknown set-turn outcome only from its durable receipt or an attempt-specific progress witness with matching document and membership writes.

  Source-order ports now require an authoritative, versioned dispatch binding proof before admitting coverage. Set-mode writes reject malformed Unicode identifiers, and deterministic persisted membership validation failures are terminal.

  Matching durable receipts take precedence over capacity errors from a stale membership snapshot. Final staged sets are validated at event boundaries; idempotent edge operations do not rebuild the set. Scalar manifest field order is preserved on disk for compatibility with older binders.

  Public authored join definitions register with the native coordinator without a cast. Raw selector output is bounded before deduplication. After native admission, workers check durable approval identity without reading the view or membership collections.

  Native set startup verifies empty document and membership collections with simple collation. Aggregate final membership fence budgets match the snapshot read budgets in both stores.

  Native workers replan from the original event keys and candidates after a write conflict. They also retry an over-capacity discovery once from the original keys when accumulated discovery keys may be stale, even with change recording disabled. A stored JSON `null` is not reinitialized as a missing document.

  Native workers reject promise-returning handlers before hooks or persistence. Legacy projection executors and the single-document testing fixture reject raw candidate-selector fields, even empty maps without set-mode opt-in.

### Patch Changes

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b) Thanks [@spralle](https://github.com/spralle)! - Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections with the worker, hosted service or test depot. The depot now preserves non-enumerable hooks. Standalone `testProjection` fixtures still resolve callable aliases lazily. Observe rejected initial state promises and thenables before failing the turn without writing progress.

  Preserve hidden deduplication and join membership fields. Reject asynchronous or generator results from inherited handlers before `inherit.extend` runs the extension. `testProjection` also enforces synchronous initial state factories.

## 0.2.0-pre.5

### Minor Changes

- [#175](https://github.com/surikaterna/redemeine/pull/175) [`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25) Thanks [@spralle](https://github.com/spralle)! - Enable durable change recording per projection generation in the coordinator and queue manifest. Stores atomically persist ordered, fine-grained JSON Patch transitions and revision receipts; `none` retains at-least-once application semantics. Source turns can pass ordered patch hints and the final document even when history is off. MongoDB plans native revision-guarded writes from one prepared snapshot and uses an acknowledged single-document update for eligible inline turns.

  Commit-native `afterEach` hooks run synchronously on the same Immer draft as the handler; their effects are finalized and captured together.

  Runtime state diagnostics are independently opt-in. The native Mongo path uses genuine same-store captures without replay or defensive whole-state freezing; trusted handlers must edit only the synchronous draft and must not retain or mutate state aliases. Direct untrusted requests retain verification or fall back to full writes.

  Pin Immer 11.2.10 across packages sharing draft APIs. Its finalizer avoids revisiting untouched array items in the Mongo draft-only path when a recipe reads one item and edits another.

  Reject empty document targets, staged link identifiers, and recorded transition event identifiers before writing the recorded turn.

## 0.2.0-pre.4

### Patch Changes

- [#174](https://github.com/surikaterna/redemeine/pull/174) [`2661989`](https://github.com/surikaterna/redemeine/commit/2661989d617334e7874922a3f2881fb769c317c2) Thanks [@spralle](https://github.com/spralle)! - Publish a CommonJS entry point and matching declarations alongside the existing ESM exports.

- [#174](https://github.com/surikaterna/redemeine/pull/174) [`916d5bc`](https://github.com/surikaterna/redemeine/commit/916d5bc9bf9acffe868d5c5b337a11da5f4a8cd0) Thanks [@spralle](https://github.com/spralle)! - Mirror canonical mounted events, preserving explicit overrides and inferring direct list/map mounted payloads from aggregate registry metadata. Nested and mixin events inherit at runtime; exhaustive static alias typing for their collisions remains limited by aggregate metadata.

## 0.2.0-pre.3

### Patch Changes

- [#143](https://github.com/surikaterna/redemeine/pull/143) [`4d5f4de`](https://github.com/surikaterna/redemeine/commit/4d5f4de5ee0240a995396251a1cbde76bd471d4c) Thanks [@spralle](https://github.com/spralle)! - BREAKING: expose coherent readonly aggregate state views for initial templates,
  commands, selectors, preparation and immutable application results, while keeping
  the original model for writable Immer drafts. Event-plugin mounting now uses
  Immer structural sharing and default auto-freeze instead of a writable shallow
  copy. Callers relinquish mutation rights to shared template data from creation;
  they must not assign readonly results to mutable model variables or mutate aliases.

  Mirage and Projection recover the original model marker for snapshot and reducer
  inference (with an initialState fallback for structural sources). Mirage public
  state views preserve callable Date readers without exposing setters. The Saga
  execution bridge now honestly exposes/stores readonly aggregate results; persistence
  callbacks must accept readonly views rather than assuming mutable model ownership.

  Keep replacement event-map generics scoped in inferred downstream declarations,
  fixing a pre-existing free `NewE` reference in Saga Runtime's generated public API.

## 0.2.0-pre.2

### Patch Changes

- [#116](https://github.com/surikaterna/redemeine/pull/116) [`9cc4763`](https://github.com/surikaterna/redemeine/commit/9cc4763f4a199f310a780f5587cda0389d4b5b9c) Thanks [@spralle](https://github.com/spralle)! - Register projection handlers using the aggregate's resolved event-name map, so
  multiword snake_case defaults, explicit strategies and overrides dispatch correctly.
  Handler event types use the resolved map when available rather than inventing
  camelCase wire names; broad aggregate maps remain honestly typed as strings.
  Built handler maps are keyed by resolved wire names when a mapping is provided;
  direct handler-map consumers should use those names. Explicit wire keys and
  definitions without a name map retain their existing keys.

## 0.2.0-pre.1

### Minor Changes

- [#113](https://github.com/surikaterna/redemeine/pull/113) [`bc4c228`](https://github.com/surikaterna/redemeine/commit/bc4c228899d2d5a3eda430d1e0d578571461fb87) Thanks [@spralle](https://github.com/spralle)! - Add explicit per-projection commit deduplication strategies and a commit-definition builder.

### Patch Changes

- [#99](https://github.com/surikaterna/redemeine/pull/99) [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea) Thanks [@kennyek](https://github.com/kennyek)! - Replace bun with pnpm.

## 0.2.0-pre.0

### Minor Changes

- Initial release of the Redemeine CQRS/ES library. Provides type-safe event-sourced aggregates, projections, in-memory testing infrastructure, and test utilities built on sane defaults.
