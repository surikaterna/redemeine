# @redemeine/projection-worker-core

## 1.0.0-pre.6

### Minor Changes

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

  Public authored join definitions register with the native coordinator without a cast. Raw selector output is bounded before deduplication. After cutover adoption, workers check durable approval identity without loading seed inventories again. Initial target presence checks allow explicit JSON null and do not return state bodies.

  Native set cutover verifies exact target IDs and requires simple collation for its document and membership collections. Aggregate final membership fence budgets match the snapshot read budgets in both stores.

  Native workers replan from the original event keys and candidates after a write conflict. They also retry an over-capacity discovery once from the original keys when accumulated discovery keys may be stale, even with change recording disabled. A stored JSON `null` is not reinitialized as a missing document.

  Native workers reject promise-returning handlers before hooks or persistence. Legacy projection executors and the single-document testing fixture reject raw candidate-selector fields, even empty maps without set-mode opt-in.

### Patch Changes

- Updated dependencies [[`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8), [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6)]:
  - @redemeine/projection@0.2.0-pre.6
  - @redemeine/projection-runtime-core@1.0.0-pre.2
  - @redemeine/projection-router-core@0.1.1-pre.6

## 1.0.0-pre.5

### Minor Changes

- [#175](https://github.com/surikaterna/redemeine/pull/175) [`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25) Thanks [@spralle](https://github.com/spralle)! - Enable durable change recording per projection generation in the coordinator and queue manifest. Stores atomically persist ordered, fine-grained JSON Patch transitions and revision receipts; `none` retains at-least-once application semantics. Source turns can pass ordered patch hints and the final document even when history is off. MongoDB plans native revision-guarded writes from one prepared snapshot and uses an acknowledged single-document update for eligible inline turns.

  Commit-native `afterEach` hooks run synchronously on the same Immer draft as the handler; their effects are finalized and captured together.

  Runtime state diagnostics are independently opt-in. The native Mongo path uses genuine same-store captures without replay or defensive whole-state freezing; trusted handlers must edit only the synchronous draft and must not retain or mutate state aliases. Direct untrusted requests retain verification or fall back to full writes.

  Pin Immer 11.2.10 across packages sharing draft APIs. Its finalizer avoids revisiting untouched array items in the Mongo draft-only path when a recipe reads one item and edits another.

  Reject empty document targets, staged link identifiers, and recorded transition event identifiers before writing the recorded turn.

### Patch Changes

- Updated dependencies [[`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25)]:
  - @redemeine/projection@0.2.0-pre.5
  - @redemeine/projection-runtime-core@1.0.0-pre.1
  - @redemeine/projection-router-core@0.1.1-pre.5

## 1.0.0-pre.4

### Patch Changes

- Updated dependencies [[`2661989`](https://github.com/surikaterna/redemeine/commit/2661989d617334e7874922a3f2881fb769c317c2), [`916d5bc`](https://github.com/surikaterna/redemeine/commit/916d5bc9bf9acffe868d5c5b337a11da5f4a8cd0)]:
  - @redemeine/projection@0.2.0-pre.4
  - @redemeine/projection-router-core@0.1.1-pre.4

## 1.0.0-pre.3

### Patch Changes

- Updated dependencies [[`4d5f4de`](https://github.com/surikaterna/redemeine/commit/4d5f4de5ee0240a995396251a1cbde76bd471d4c)]:
  - @redemeine/projection@0.2.0-pre.3
  - @redemeine/projection-router-core@0.1.1-pre.3

## 1.0.0-pre.2

### Patch Changes

- Updated dependencies [[`9cc4763`](https://github.com/surikaterna/redemeine/commit/9cc4763f4a199f310a780f5587cda0389d4b5b9c)]:
  - @redemeine/projection@0.2.0-pre.2
  - @redemeine/projection-router-core@0.1.1-pre.2

## 1.0.0-pre.1

### Major Changes

- [#113](https://github.com/surikaterna/redemeine/pull/113) [`722d1fe`](https://github.com/surikaterna/redemeine/commit/722d1fe667e8f003a0524b7752a568c10c8fe07d) Thanks [@spralle](https://github.com/spralle)! - Require explicit per-source accepted-baseline admission metadata for commit-native dispatch, and compare legacy document state and checkpoint before the first transactional v2 write. The source order port now requires an immutable cutover scope and anchor; old implementations must provide them before using this coordinator.

- [#113](https://github.com/surikaterna/redemeine/pull/113) [`5c1b325`](https://github.com/surikaterna/redemeine/commit/5c1b325e632c9d2ca0830ec4ef120fd78c16b382) Thanks [@spralle](https://github.com/spralle)! - Require a separate polled-commit coordinator operation so indexed source catch-up shares source ordering without treating already covered commits as Rabbit redeliveries. Serving commits no longer expose rebuild-only receipt bypass.

### Patch Changes

- [#99](https://github.com/surikaterna/redemeine/pull/99) [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea) Thanks [@kennyek](https://github.com/kennyek)! - Replace bun with pnpm.

- Updated dependencies [[`722d1fe`](https://github.com/surikaterna/redemeine/commit/722d1fe667e8f003a0524b7752a568c10c8fe07d), [`bc4c228`](https://github.com/surikaterna/redemeine/commit/bc4c228899d2d5a3eda430d1e0d578571461fb87), [`5c1b325`](https://github.com/surikaterna/redemeine/commit/5c1b325e632c9d2ca0830ec4ef120fd78c16b382), [`5fe413f`](https://github.com/surikaterna/redemeine/commit/5fe413f28dfe285d062b316217674601029c0046), [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea)]:
  - @redemeine/projection-runtime-core@1.0.0-pre.0
  - @redemeine/projection@0.2.0-pre.1
  - @redemeine/projection-router-core@0.1.1-pre.1

## 0.1.1-pre.0

### Patch Changes

- Updated dependencies []:
  - @redemeine/projection@0.2.0-pre.0
  - @redemeine/projection-router-core@0.1.1-pre.0
