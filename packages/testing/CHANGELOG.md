# @redemeine/testing

## 0.2.0-pre.13

### Minor Changes

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`517ef77`](https://github.com/surikaterna/redemeine/commit/517ef774b52b7d2514f6cd3be2368ed225a1b656) Thanks [@spralle](https://github.com/spralle)! - Run test depot projections through the hosted commit coordinator in memory. Each command projects its events together with per-stream sequences. Primary events without a matching handler no longer create a view or run `afterEach`; querying a missing view returns `null`. Register a handler for each event that should trigger the hook.

  Unsupported registrations fail at setup. After event application starts, a failed dispatch invalidates the depot, including queued commands and reads. Create a fresh depot instead of retrying against potentially partial state. Clean command decision rejections remain recoverable.

### Patch Changes

- [#178](https://github.com/surikaterna/redemeine/pull/178) [`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8) Thanks [@spralle](https://github.com/spralle)! - Initialize an explicitly attached native projection join from either a typed aggregate snapshot or a named projection document. Keep live aggregate events, ordinary forward-only subscriptions, and membership controls unchanged. Deployment-bound readers choose exact inclusive source-commit proof or explicit unknown coverage; both native stores persist initialized membership provenance atomically with the target, progress, and configured change history.

  Prepared native turns reuse a fenced read set across seed waits, and recorded turns recover exact durable receipts after a seed provider failure. New Mongo receipts with seed provenance intern repeated descriptors on disk without changing public ordered transitions. Upgrade raw readers before using the new encoding; forward-only cutover and seed reads do not bridge pre-activation events.

  An initialized attach resolves unknown membership after the handler returns, before `afterEach` or the next event can observe an uninitialized draft. Membership discovery can batch keys from sibling handlers on the same event without applying their edits, initializers, or hooks.

  Growing the validated required membership set no longer consumes the ordinary replan allowance. This lets retained fanout with non-portable state complete even when sibling probing cannot batch it; snapshot counts are not reduced.

  Reject inherited or accessor seed write metadata without invoking it. A reader must return `null` to request a retry for an unavailable seed; `undefined` is malformed. Do not mutate in-flight source-commit inputs; the coordinator path does not add a full-target copy.

  Validate optional write-envelope fields even on raw requests without a seed version. Transparent outer proxies can still forward ordinary unversioned requests.

- [#177](https://github.com/surikaterna/redemeine/pull/177) [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6) Thanks [@spralle](https://github.com/spralle)! - Add opt-in native projection join membership sets. `.joinRight()` selects candidate targets from typed events; joined handlers receive the deduplicated union with saved members and explicitly attach or detach their current target. Registration rejects selector maps without set-mode opt-in. Native stores fence even empty membership observations atomically with document writes, source progress and change receipts. Existing singleton generations stay unchanged; set generations require an explicit forward cutover and dedicated Mongo collections.

  After explicit `.deduplication(...)`, `.build()` infers a commit-native definition through subsequent fluent calls; `.buildCommitDefinition()` remains available. MongoDB confirms an unknown set-turn outcome only from its durable receipt or an attempt-specific progress witness with matching document and membership writes.

  Source-order ports now require an authoritative, versioned dispatch binding proof before admitting coverage. Set-mode writes reject malformed Unicode identifiers, and deterministic persisted membership validation failures are terminal.

  Matching durable receipts take precedence over capacity errors from a stale membership snapshot. Final staged sets are validated at event boundaries; idempotent edge operations do not rebuild the set. Scalar manifest field order is preserved on disk for compatibility with older binders.

  Public authored join definitions register with the native coordinator without a cast. Raw selector output is bounded before deduplication. After native admission, workers check durable approval identity without reading the view or membership collections.

  Native set startup verifies empty document and membership collections with simple collation. Aggregate final membership fence budgets match the snapshot read budgets in both stores.

  Native workers replan from the original event keys and candidates after a write conflict. They also retry an over-capacity discovery once from the original keys when accumulated discovery keys may be stale, even with change recording disabled. A stored JSON `null` is not reinitialized as a missing document.

  Native workers reject promise-returning handlers before hooks or persistence. Legacy projection executors and the single-document testing fixture reject raw candidate-selector fields, even empty maps without set-mode opt-in.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`1153c07`](https://github.com/surikaterna/redemeine/commit/1153c07b746b7f7b66377ad311f1fccb602cafaa) Thanks [@spralle](https://github.com/spralle)! - Use the same event-handler lookup in projection fixtures, test depots, and
  native projection workers. For raw or structural handler maps receiving
  `Order.changed.event`, the first own callable wins in this order:
  `Order.changed.event`, `changed`, `Order.changed`, `changed.event`.
  Fixtures and the depot previously preferred `changed.event` over the other
  fallbacks; ambiguous raw definitions can now select a different handler.
  Inherited and non-callable entries do not participate. Native workers retain their
  existing precedence and now also try the prefix-only fallback `changed.event`.
  Public builder aliases (including mounted event keys) still resolve through the
  aggregate's event-name map at build time.

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`c38cd68`](https://github.com/surikaterna/redemeine/commit/c38cd680a3841a22d9ad84c7bb9f62eca051b4c5) Thanks [@spralle](https://github.com/spralle)! - Skip `afterEach` for unmatched fixture events and reject async or generator projection callbacks. `createTestDepot` now rejects nonempty saga registrations instead of silently ignoring them; use the standalone `testSaga` fixture.

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b) Thanks [@spralle](https://github.com/spralle)! - Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections with the worker, hosted service or test depot. The depot now preserves non-enumerable hooks. Standalone `testProjection` fixtures still resolve callable aliases lazily. Observe rejected initial state promises and thenables before failing the turn without writing progress.

  Preserve hidden deduplication and join membership fields. Reject asynchronous or generator results from inherited handlers before `inherit.extend` runs the extension. `testProjection` also enforces synchronous initial state factories.

- Updated dependencies [[`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8), [`7c687e6`](https://github.com/surikaterna/redemeine/commit/7c687e6072f1f7586a978987674399850bd9d9e8), [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1), [`d7cfb08`](https://github.com/surikaterna/redemeine/commit/d7cfb081a47efaf78da40196bc0e72c8d83c6a4f), [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6), [`a4ad62b`](https://github.com/surikaterna/redemeine/commit/a4ad62bc16bd42de453b66b80297c8554a0fec36), [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b)]:
  - @redemeine/projection@1.0.0-pre.6

## 0.2.0-pre.12

### Patch Changes

- [#175](https://github.com/surikaterna/redemeine/pull/175) [`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25) Thanks [@spralle](https://github.com/spralle)! - Enable durable change recording per projection generation in the coordinator and queue manifest. Stores atomically persist ordered, fine-grained JSON Patch transitions and revision receipts; `none` retains at-least-once application semantics. Source turns can pass ordered patch hints and the final document even when history is off. MongoDB plans native revision-guarded writes from one prepared snapshot and uses an acknowledged single-document update for eligible inline turns.

  Commit-native `afterEach` hooks run synchronously on the same Immer draft as the handler; their effects are finalized and captured together.

  Runtime state diagnostics are independently opt-in. The native Mongo path uses genuine same-store captures without replay or defensive whole-state freezing; trusted handlers must edit only the synchronous draft and must not retain or mutate state aliases. Direct untrusted requests retain verification or fall back to full writes.

  Pin Immer 11.2.10 across packages sharing draft APIs. Its finalizer avoids revisiting untouched array items in the Mongo draft-only path when a recipe reads one item and edits another.

  Reject empty document targets, staged link identifiers, and recorded transition event identifiers before writing the recorded turn.

- Updated dependencies [[`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25)]:
  - @redemeine/projection@0.2.0-pre.5
  - @redemeine/saga@0.1.1-pre.11
  - @redemeine/mirage@1.0.0-pre.11

## 0.2.0-pre.11

### Patch Changes

- Updated dependencies [[`2661989`](https://github.com/surikaterna/redemeine/commit/2661989d617334e7874922a3f2881fb769c317c2), [`916d5bc`](https://github.com/surikaterna/redemeine/commit/916d5bc9bf9acffe868d5c5b337a11da5f4a8cd0)]:
  - @redemeine/projection@0.2.0-pre.4

## 0.2.0-pre.10

### Patch Changes

- Updated dependencies []:
  - @redemeine/mirage@1.0.0-pre.10
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.10

## 0.2.0-pre.9

### Patch Changes

- Updated dependencies []:
  - @redemeine/mirage@1.0.0-pre.9
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.9

## 0.2.0-pre.8

### Patch Changes

- Updated dependencies [[`62226fb`](https://github.com/surikaterna/redemeine/commit/62226fb40deb10431b024d50b9f961e18f5bf0c2), [`62226fb`](https://github.com/surikaterna/redemeine/commit/62226fb40deb10431b024d50b9f961e18f5bf0c2)]:
  - @redemeine/mirage@1.0.0-pre.8
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.8

## 0.2.0-pre.7

### Patch Changes

- Updated dependencies [[`91f0c2c`](https://github.com/surikaterna/redemeine/commit/91f0c2c8619eeeaa964c7bc8b7985bc867e95591), [`d5e5ec9`](https://github.com/surikaterna/redemeine/commit/d5e5ec9212759ea5e9a86fc196d06596334c05c6), [`d5e5ec9`](https://github.com/surikaterna/redemeine/commit/d5e5ec9212759ea5e9a86fc196d06596334c05c6), [`e99c57a`](https://github.com/surikaterna/redemeine/commit/e99c57a421af3d9e9c7c42c4d20ea63ac44db962), [`e99c57a`](https://github.com/surikaterna/redemeine/commit/e99c57a421af3d9e9c7c42c4d20ea63ac44db962), [`d5e5ec9`](https://github.com/surikaterna/redemeine/commit/d5e5ec9212759ea5e9a86fc196d06596334c05c6)]:
  - @redemeine/mirage@1.0.0-pre.7
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.7

## 0.2.0-pre.6

### Patch Changes

- Updated dependencies [[`63c3068`](https://github.com/surikaterna/redemeine/commit/63c3068c39ed94ab9e047dacd88c5d8631ebc4d8)]:
  - @redemeine/mirage@1.0.0-pre.6
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.6

## 0.2.0-pre.5

### Patch Changes

- Updated dependencies []:
  - @redemeine/mirage@1.0.0-pre.5
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.5

## 0.2.0-pre.4

### Patch Changes

- Updated dependencies [[`4d5f4de`](https://github.com/surikaterna/redemeine/commit/4d5f4de5ee0240a995396251a1cbde76bd471d4c), [`7c76529`](https://github.com/surikaterna/redemeine/commit/7c765293c17ba62fc89b701b96f8fb9c2aa20b76), [`ec16bcb`](https://github.com/surikaterna/redemeine/commit/ec16bcba7a193cd1ed687f48acc4a57ef72d4656)]:
  - @redemeine/mirage@1.0.0-pre.4
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/saga@0.1.1-pre.4

## 0.2.0-pre.3

### Patch Changes

- [#137](https://github.com/surikaterna/redemeine/pull/137) [`f929559`](https://github.com/surikaterna/redemeine/commit/f929559eaa5f5b902f8759d8b8330cd7d2e107a8) Thanks [@spralle](https://github.com/spralle)! - Make Mirage read-side state and command results readonly and isolate supplied
  initial states/snapshots. Entity-list iteration and array callbacks return scoped
  proxies; scoped commands return readonly entity state. Remove unsupported map-root
  commands and require explicit keys. Missing direct entity selections throw.

  Resolve bound selector entities by declared role/mount instead of key shape;
  ambiguous/reused roles require explicit mount selection. Plain selector data stays
  readonly data: use bindContext for scoped commands. Selector utilities are captured
  by the Aggregate selector factory rather than inferred from function arity.

  Preserve selector/state/command inference in Depot and check runtime builder
  ownership on save. Raw dispatch accepts a command envelope and retains the state
  return type. Known namespace collisions and protocol names refuse construction.
  MirageCoreSymbol exposes readonly diagnostics, not a mutable implementation.

  Add mandatory source and built-declaration contract checks, including negative
  and accidental-any assertions, and include Mirage in code-principles enforcement.
  Event-count versioning and documented partial-failure semantics remain unchanged;
  dispatch/save concurrency and production data migration are not implemented here.
  The test-depot adapter now drains events through public Mirage helpers instead
  of mutating its private core through a symbol.

  Preserve safe object coercion on readonly proxies. Resolve subset-role command
  names with real Aggregate construction contexts and mount-local caching rather
  than empty placeholder contexts, preserving explicit subset-role bindings.
  Restore entity-map iteration with typed readonly scoped proxies rather than raw
  values, and use the OS temporary directory for portable packed qualification.

- Updated dependencies [[`4744e8d`](https://github.com/surikaterna/redemeine/commit/4744e8d9266faccdc83c16776f57514e46fe4182), [`f929559`](https://github.com/surikaterna/redemeine/commit/f929559eaa5f5b902f8759d8b8330cd7d2e107a8), [`9cc4763`](https://github.com/surikaterna/redemeine/commit/9cc4763f4a199f310a780f5587cda0389d4b5b9c)]:
  - @redemeine/mirage@1.0.0-pre.3
  - @redemeine/projection@0.2.0-pre.2
  - @redemeine/saga@0.1.1-pre.3

## 0.2.0-pre.2

### Patch Changes

- Updated dependencies [[`7cf5217`](https://github.com/surikaterna/redemeine/commit/7cf5217b3be22dd81c92892c24bc8b9e017e72a3)]:
  - @redemeine/mirage@1.0.0-pre.2
  - @redemeine/projection@0.2.0-pre.1
  - @redemeine/saga@0.1.1-pre.2

## 0.2.0-pre.1

### Patch Changes

- [#127](https://github.com/surikaterna/redemeine/pull/127) [`0fac88c`](https://github.com/surikaterna/redemeine/commit/0fac88c5bcaeae48c164556f3a0f70f375233f77) Thanks [@spralle](https://github.com/spralle)! - Bundle testing's private projection runtime implementation while keeping public
  contracts external. Resolve aggregate and saga dependencies to the matching
  workspace release when packing with pnpm, instead of old prerelease pins.

- [#99](https://github.com/surikaterna/redemeine/pull/99) [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea) Thanks [@kennyek](https://github.com/kennyek)! - Replace bun with pnpm.

- Updated dependencies [[`bc4c228`](https://github.com/surikaterna/redemeine/commit/bc4c228899d2d5a3eda430d1e0d578571461fb87), [`b425b78`](https://github.com/surikaterna/redemeine/commit/b425b786dbfec709a789b5a84a61590c91cca17f), [`b902445`](https://github.com/surikaterna/redemeine/commit/b90244571a8d7934f5acb22b844b6f0d66d77dd2), [`c9fbd23`](https://github.com/surikaterna/redemeine/commit/c9fbd231c9748812295a4d8122f94a46dd3b5e80), [`15373fa`](https://github.com/surikaterna/redemeine/commit/15373fab154f77123fee0345dce2362c713a9d26), [`4d17590`](https://github.com/surikaterna/redemeine/commit/4d17590776e98161da557178ac7562e42dfb3d4e), [`0fac88c`](https://github.com/surikaterna/redemeine/commit/0fac88c5bcaeae48c164556f3a0f70f375233f77), [`e0afb8a`](https://github.com/surikaterna/redemeine/commit/e0afb8aa5e88e2930a18c7a870383d76fb977762), [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea)]:
  - @redemeine/projection@0.2.0-pre.1
  - @redemeine/saga@0.1.1-pre.1
  - @redemeine/mirage@0.2.0-pre.1

## 0.2.0-pre.0

### Minor Changes

- Initial release of the Redemeine CQRS/ES library. Provides type-safe event-sourced aggregates, projections, in-memory testing infrastructure, and test utilities built on sane defaults.

### Patch Changes

- Updated dependencies []:
  - @redemeine/projection@0.2.0-pre.0
  - @redemeine/mirage@0.2.0-pre.0
  - @redemeine/saga@0.1.1-pre.0
