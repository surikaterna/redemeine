# @redemeine/projection-runtime-store-inmemory

## 1.0.0-pre.2

### Major Changes

- [#206](https://github.com/surikaterna/redemeine/pull/206) [`af5f661`](https://github.com/surikaterna/redemeine/commit/af5f661f60014a05632b86aa9953089e9d4ac3e7) Thanks [@spralle](https://github.com/spralle)! - Remove `InMemoryProjectionStore`, `InMemoryProjectionLinkStore`, `createInMemoryJoinedSourceCommitStore` and the `ProjectionDedupeWarning` type. The unified `InMemoryGreenfieldProjectionStore` and its options remain unchanged.

- [#182](https://github.com/surikaterna/redemeine/pull/182) [`5e6dada`](https://github.com/surikaterna/redemeine/commit/5e6dada1e7361761a92ee643112c1a94bd3c6972) Thanks [@spralle](https://github.com/spralle)! - Use the dedicated Mongo and in-memory joined store factories for set-v1. The coordinator receives a scoped snapshot-and-witnessed-turn port; readiness stays with the host. The old Mongo constructor rejects joined options and the old in-memory adapter no longer handles set-v1. Direct, scalar, and legacy batch APIs remain available on separate resources.

  Approve an empty joined namespace and build it through complete source turns. The stopped inventory import API and revision-zero seed rows are no longer supported. Typed first-attach initialization still reads aggregate snapshots or named projections and writes the result in the admitted turn. Mongo retains the joined presence fence, its read-only catalog preflight and its separate transactional startup probe.

  Use `storeBindings` for every definition in a multi-definition queue that includes set-v1. The coordinator resolves and validates the bindings at registration, before dispatch. Single-definition and non-set shared-store registrations still use `store`. Coverage advances only once all definitions finish.

### Minor Changes

- [#178](https://github.com/surikaterna/redemeine/pull/178) [`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8) Thanks [@spralle](https://github.com/spralle)! - Initialize an explicitly attached native projection join from either a typed aggregate snapshot or a named projection document. Keep live aggregate events, ordinary forward-only subscriptions, and membership controls unchanged. Deployment-bound readers choose exact inclusive source-commit proof or explicit unknown coverage; both native stores persist initialized membership provenance atomically with the target, progress, and configured change history.

  Prepared native turns reuse a fenced read set across seed waits, and recorded turns recover exact durable receipts after a seed provider failure. New Mongo receipts with seed provenance intern repeated descriptors on disk without changing public ordered transitions. Upgrade raw readers before using the new encoding; forward-only cutover and seed reads do not bridge pre-activation events.

  An initialized attach resolves unknown membership after the handler returns, before `afterEach` or the next event can observe an uninitialized draft. Membership discovery can batch keys from sibling handlers on the same event without applying their edits, initializers, or hooks.

  Growing the validated required membership set no longer consumes the ordinary replan allowance. This lets retained fanout with non-portable state complete even when sibling probing cannot batch it; snapshot counts are not reduced.

  Reject inherited or accessor seed write metadata without invoking it. A reader must return `null` to request a retry for an unavailable seed; `undefined` is malformed. Do not mutate in-flight source-commit inputs; the coordinator path does not add a full-target copy.

  Validate optional write-envelope fields even on raw requests without a seed version. Transparent outer proxies can still forward ordinary unversioned requests.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1) Thanks [@spralle](https://github.com/spralle)! - Support typed aggregate snapshot and named view initialization on effective first attach in the single-owner projection service. Bind one reader to each declared seed and use either target-local progress placement. The service commits membership provenance, state, progress and optional history together. Indexed deployments still require `own_record` for initialization.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`efad34d`](https://github.com/surikaterna/redemeine/commit/efad34dc5b3202908b6e788fb1c422d92b91d739) Thanks [@spralle](https://github.com/spralle)! - Add a greenfield commit path with target-local replay for both marker placements, binding-local join cardinality over one membership record shape, and optional per-application JSON Patch history. Expose a transport-independent dispatch port and an atomic persistence contract with an in-memory reference implementation.

  Greenfield admission rejects ambiguous mixes of explicit set bindings and plain sibling joins. The indexed coordinator remains available separately.

- [#182](https://github.com/surikaterna/redemeine/pull/182) [`d794867`](https://github.com/surikaterna/redemeine/commit/d79486779a3ce0ce9a344fa68eb129aaefe72460) Thanks [@spralle](https://github.com/spralle)! - Load joined memberships and their candidate projection documents in one MongoDB snapshot on uncontended turns. Keep projection callbacks outside the read transaction and reload under ordered target lanes on contention. A separate transactional presence fence serializes omitted-candidate absence checks with creations without writing anything synthetic to views or membership. Provision the reserved `_redemeine_join_document_fences` collection. Custom adapters must explicitly attest atomic absence support on snapshots before receiving absent-candidate fences.

  Initialize joined Mongo stores before consumption to verify sidecar write access without rotating the fence. Joined fallback commits preserve the original write identity of each target; a concurrent turn triggers a reload instead of a stale write.

  This changes the core and worker set-v1 adapter contract. Adapters must advertise `joinedCommitEvidenceCapability: 'read-bound-original-v2'`, support `atomic-all-joined-witnessed`, and forward the original same-store snapshot unchanged. Missing commit evidence or negotiation is rejected rather than treated as a raw `atomic-all` write.

  Witnessed plans carry the exact read's opaque ID. A different genuine read of the same turn cannot substitute for the read used to reduce the plan.

  MongoDB startup requires provisioning the sidecar with worker update and upsert grants. Both stock joined stores accept only witnessed set-v1 turns. Wrappers must honor the new forwarding contract.

- [#177](https://github.com/surikaterna/redemeine/pull/177) [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6) Thanks [@spralle](https://github.com/spralle)! - Add opt-in native projection join membership sets. `.joinRight()` selects candidate targets from typed events; joined handlers receive the deduplicated union with saved members and explicitly attach or detach their current target. Registration rejects selector maps without set-mode opt-in. Native stores fence even empty membership observations atomically with document writes, source progress and change receipts. Existing singleton generations stay unchanged; set generations require an explicit forward cutover and dedicated Mongo collections.

  After explicit `.deduplication(...)`, `.build()` infers a commit-native definition through subsequent fluent calls; `.buildCommitDefinition()` remains available. MongoDB confirms an unknown set-turn outcome only from its durable receipt or an attempt-specific progress witness with matching document and membership writes.

  Source-order ports now require an authoritative, versioned dispatch binding proof before admitting coverage. Set-mode writes reject malformed Unicode identifiers, and deterministic persisted membership validation failures are terminal.

  Matching durable receipts take precedence over capacity errors from a stale membership snapshot. Final staged sets are validated at event boundaries; idempotent edge operations do not rebuild the set. Scalar manifest field order is preserved on disk for compatibility with older binders.

  Public authored join definitions register with the native coordinator without a cast. Raw selector output is bounded before deduplication. After native admission, workers check durable approval identity without reading the view or membership collections.

  Native set startup verifies empty document and membership collections with simple collation. Aggregate final membership fence budgets match the snapshot read budgets in both stores.

  Native workers replan from the original event keys and candidates after a write conflict. They also retry an over-capacity discovery once from the original keys when accumulated discovery keys may be stale, even with change recording disabled. A stored JSON `null` is not reinitialized as a missing document.

  Native workers reject promise-returning handlers before hooks or persistence. Legacy projection executors and the single-document testing fixture reject raw candidate-selector fields, even empty maps without set-mode opt-in.

### Patch Changes

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`fc4a78b`](https://github.com/surikaterna/redemeine/commit/fc4a78bec62acb37e5a7c8cb2892130af4a0c233) Thanks [@spralle](https://github.com/spralle)! - Reject invalid projection plans before staging, require observed versions for updates, and expire lazy membership reads when the snapshot callback exits. In-memory fixtures can optionally enforce projection and history registrations.

- [#182](https://github.com/surikaterna/redemeine/pull/182) [`e9dc818`](https://github.com/surikaterna/redemeine/commit/e9dc8183f804d2cfbb2149cf2d5d52d3e7391e64) Thanks [@spralle](https://github.com/spralle)! - Validate malformed joined candidate absence lists before inspecting snapshot evidence. Witnessed commits now return a terminal rejection without writing any state, matching MongoDB.

- Updated dependencies [[`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8), [`e20aa47`](https://github.com/surikaterna/redemeine/commit/e20aa471b4491c43532fee3b6c1682262a810567), [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1), [`511ec39`](https://github.com/surikaterna/redemeine/commit/511ec396eb0f00323aed80629c74c2314a5ea36c), [`efad34d`](https://github.com/surikaterna/redemeine/commit/efad34dc5b3202908b6e788fb1c422d92b91d739), [`6f04f44`](https://github.com/surikaterna/redemeine/commit/6f04f4419584eb23800852be6fddc47cab84fde5), [`d794867`](https://github.com/surikaterna/redemeine/commit/d79486779a3ce0ce9a344fa68eb129aaefe72460), [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6), [`6695ae8`](https://github.com/surikaterna/redemeine/commit/6695ae82dd4339693a871c973761aab94f0f81cf), [`f5e5a59`](https://github.com/surikaterna/redemeine/commit/f5e5a598c97a1b940f309faeab59084f6e81cee4), [`36e476e`](https://github.com/surikaterna/redemeine/commit/36e476e5d2246e7cb3a4891cbfb36b1a98da51c5), [`25d1d29`](https://github.com/surikaterna/redemeine/commit/25d1d290fbc5662dc1eb1e101d4518c3ba9335b1), [`82b678d`](https://github.com/surikaterna/redemeine/commit/82b678daac60900fc5a969c6c9e552b88aebbcc5), [`5e6dada`](https://github.com/surikaterna/redemeine/commit/5e6dada1e7361761a92ee643112c1a94bd3c6972)]:
  - @redemeine/projection-runtime-core@1.0.0-pre.2

## 0.2.0-pre.1

### Minor Changes

- [#175](https://github.com/surikaterna/redemeine/pull/175) [`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25) Thanks [@spralle](https://github.com/spralle)! - Enable durable change recording per projection generation in the coordinator and queue manifest. Stores atomically persist ordered, fine-grained JSON Patch transitions and revision receipts; `none` retains at-least-once application semantics. Source turns can pass ordered patch hints and the final document even when history is off. MongoDB plans native revision-guarded writes from one prepared snapshot and uses an acknowledged single-document update for eligible inline turns.

  Commit-native `afterEach` hooks run synchronously on the same Immer draft as the handler; their effects are finalized and captured together.

  Runtime state diagnostics are independently opt-in. The native Mongo path uses genuine same-store captures without replay or defensive whole-state freezing; trusted handlers must edit only the synchronous draft and must not retain or mutate state aliases. Direct untrusted requests retain verification or fall back to full writes.

  Pin Immer 11.2.10 across packages sharing draft APIs. Its finalizer avoids revisiting untouched array items in the Mongo draft-only path when a recipe reads one item and edits another.

  Reject empty document targets, staged link identifiers, and recorded transition event identifiers before writing the recorded turn.

### Patch Changes

- Updated dependencies [[`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25)]:
  - @redemeine/projection-runtime-core@1.0.0-pre.1

## 0.1.1-pre.0

### Patch Changes

- [#113](https://github.com/surikaterna/redemeine/pull/113) [`722d1fe`](https://github.com/surikaterna/redemeine/commit/722d1fe667e8f003a0524b7752a568c10c8fe07d) Thanks [@spralle](https://github.com/spralle)! - Require explicit per-source accepted-baseline admission metadata for commit-native dispatch, and compare legacy document state and checkpoint before the first transactional v2 write. The source order port now requires an immutable cutover scope and anchor; old implementations must provide them before using this coordinator.

- [#99](https://github.com/surikaterna/redemeine/pull/99) [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea) Thanks [@kennyek](https://github.com/kennyek)! - Replace bun with pnpm.

- Updated dependencies [[`722d1fe`](https://github.com/surikaterna/redemeine/commit/722d1fe667e8f003a0524b7752a568c10c8fe07d), [`5c1b325`](https://github.com/surikaterna/redemeine/commit/5c1b325e632c9d2ca0830ec4ef120fd78c16b382), [`5fe413f`](https://github.com/surikaterna/redemeine/commit/5fe413f28dfe285d062b316217674601029c0046), [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea)]:
  - @redemeine/projection-runtime-core@1.0.0-pre.0
