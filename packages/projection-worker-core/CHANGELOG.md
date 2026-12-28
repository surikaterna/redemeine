# @redemeine/projection-worker-core

## 1.0.0-pre.6

### Major Changes

- [#182](https://github.com/surikaterna/redemeine/pull/182) [`d794867`](https://github.com/surikaterna/redemeine/commit/d79486779a3ce0ce9a344fa68eb129aaefe72460) Thanks [@spralle](https://github.com/spralle)! - Load joined memberships and their candidate projection documents in one MongoDB snapshot on uncontended turns. Keep projection callbacks outside the read transaction and reload under ordered target lanes on contention. A separate transactional presence fence serializes omitted-candidate absence checks with creations without writing anything synthetic to views or membership. Provision the reserved `_redemeine_join_document_fences` collection. Custom adapters must explicitly attest atomic absence support on snapshots before receiving absent-candidate fences.

  Initialize joined Mongo stores before consumption to verify sidecar write access without rotating the fence. Joined fallback commits preserve the original write identity of each target; a concurrent turn triggers a reload instead of a stale write.

  This changes the core and worker set-v1 adapter contract. Adapters must advertise `joinedCommitEvidenceCapability: 'read-bound-original-v2'`, support `atomic-all-joined-witnessed`, and forward the original same-store snapshot unchanged. Missing commit evidence or negotiation is rejected rather than treated as a raw `atomic-all` write.

  Witnessed plans carry the exact read's opaque ID. A different genuine read of the same turn cannot substitute for the read used to reduce the plan.

  MongoDB startup requires provisioning the sidecar with worker update and upsert grants. Both stock joined stores accept only witnessed set-v1 turns. Wrappers must honor the new forwarding contract.

- [#195](https://github.com/surikaterna/redemeine/pull/195) [`e64eb72`](https://github.com/surikaterna/redemeine/commit/e64eb72378659b6b1efbc80f4755239142187ffe) Thanks [@spralle](https://github.com/spralle)! - Remove `createProjectionWorkerCore`, `createProjectionWorkerReplayPollingAdapter` and their push, batching, state-cache, replay and routing contracts. Use `createGreenfieldProjectionCommitCoordinator` for authored source commits. There is no push or polling compatibility layer. The indexed commit coordinator and hosted recovery remain available.

- [#205](https://github.com/surikaterna/redemeine/pull/205) [`3584adb`](https://github.com/surikaterna/redemeine/commit/3584adbf7defda21c37254de4ed59d33d4ebab04) Thanks [@spralle](https://github.com/spralle)! - Remove the indexed commit coordinator, definition executor, source commit reducer and their exclusive types. The Greenfield coordinator does not provide indexed ordering, gap recovery or source-wide receipts.

- [#207](https://github.com/surikaterna/redemeine/pull/207) [`f0b0319`](https://github.com/surikaterna/redemeine/commit/f0b0319cf6e31170022ff80c8b255b5c50e2f3e3) Thanks [@spralle](https://github.com/spralle)! - Remove the indexed Mongo transport store, registry hashes, accepted-boundary probes, coverage metadata and joined cutover APIs, and the worker's `joinSeedDeployments` mapper. Complete range reads and authenticated seed reader binding remain. Target-local replay does not replace source admission or coverage.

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

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`d2c5268`](https://github.com/surikaterna/redemeine/commit/d2c526822896bd921be145d23e80ce64e8d4f010) Thanks [@spralle](https://github.com/spralle)! - Opt into `definitionWidth: 2` to overlap adjacent independent definitions within one greenfield delivery. The default remains serial. An independent sibling may commit before a failure; replay uses target-local progress. Uncertain mutations hold the whole owner until every original operation is resolved.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`feb0d97`](https://github.com/surikaterna/redemeine/commit/feb0d972f3aad70da2f90e6851eb96d4e3d1da10) Thanks [@spralle](https://github.com/spralle)! - Expose synchronous direct routing preparation and an existing-collection check for a second owner-fenced Mongo context. The source-only Rabbit qualification path reserves every destination through retry and settles individually in arrival order. Public delivery and credit defaults remain one.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1) Thanks [@spralle](https://github.com/spralle)! - Support typed aggregate snapshot and named view initialization on effective first attach in the single-owner projection service. Bind one reader to each declared seed and use either target-local progress placement. The service commits membership provenance, state, progress and optional history together. Indexed deployments still require `own_record` for initialization.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`efad34d`](https://github.com/surikaterna/redemeine/commit/efad34dc5b3202908b6e788fb1c422d92b91d739) Thanks [@spralle](https://github.com/spralle)! - Add a greenfield commit path with target-local replay for both marker placements, binding-local join cardinality over one membership record shape, and optional per-application JSON Patch history. Expose a transport-independent dispatch port and an atomic persistence contract with an in-memory reference implementation.

  Greenfield admission rejects ambiguous mixes of explicit set bindings and plain sibling joins. The indexed coordinator remains available separately.

- [#177](https://github.com/surikaterna/redemeine/pull/177) [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6) Thanks [@spralle](https://github.com/spralle)! - Add opt-in native projection join membership sets. `.joinRight()` selects candidate targets from typed events; joined handlers receive the deduplicated union with saved members and explicitly attach or detach their current target. Registration rejects selector maps without set-mode opt-in. Native stores fence even empty membership observations atomically with document writes, source progress and change receipts. Existing singleton generations stay unchanged; set generations require an explicit forward cutover and dedicated Mongo collections.

  After explicit `.deduplication(...)`, `.build()` infers a commit-native definition through subsequent fluent calls; `.buildCommitDefinition()` remains available. MongoDB confirms an unknown set-turn outcome only from its durable receipt or an attempt-specific progress witness with matching document and membership writes.

  Source-order ports now require an authoritative, versioned dispatch binding proof before admitting coverage. Set-mode writes reject malformed Unicode identifiers, and deterministic persisted membership validation failures are terminal.

  Matching durable receipts take precedence over capacity errors from a stale membership snapshot. Final staged sets are validated at event boundaries; idempotent edge operations do not rebuild the set. Scalar manifest field order is preserved on disk for compatibility with older binders.

  Public authored join definitions register with the native coordinator without a cast. Raw selector output is bounded before deduplication. After native admission, workers check durable approval identity without reading the view or membership collections.

  Native set startup verifies empty document and membership collections with simple collation. Aggregate final membership fence budgets match the snapshot read budgets in both stores.

  Native workers replan from the original event keys and candidates after a write conflict. They also retry an over-capacity discovery once from the original keys when accumulated discovery keys may be stale, even with change recording disabled. A stored JSON `null` is not reinitialized as a missing document.

  Native workers reject promise-returning handlers before hooks or persistence. Legacy projection executors and the single-document testing fixture reject raw candidate-selector fields, even empty maps without set-mode opt-in.

### Patch Changes

- [#189](https://github.com/surikaterna/redemeine/pull/189) [`e20aa47`](https://github.com/surikaterna/redemeine/commit/e20aa471b4491c43532fee3b6c1682262a810567) Thanks [@spralle](https://github.com/spralle)! - Keep finalized greenfield projection state between handlers and in storage, including equal-content replacements that change object key order. Record unchanged primitive visits as no-ops and preserve distinct equal-array replacements. History replays JSON values, including array order, without requiring object key order or materializing content-noop join candidates.

- [#189](https://github.com/surikaterna/redemeine/pull/189) [`511ec39`](https://github.com/surikaterna/redemeine/commit/511ec396eb0f00323aed80629c74c2314a5ea36c) Thanks [@spralle](https://github.com/spralle)! - Use revision- and incarnation-fenced Mongo field updates for controlled greenfield projection turns. Preserve finalized BSON member order without changing JSON-value history, keep no-op writes metadata-only, and retain full writes for commands that cannot be lowered safely.

  Lower ordered field additions and removals from copied objects and tail edits from copied arrays without resending retained payloads. Reuse snapshot validation for unchanged primitive operands.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`6f04f44`](https://github.com/surikaterna/redemeine/commit/6f04f4419584eb23800852be6fddc47cab84fde5) Thanks [@spralle](https://github.com/spralle)! - Reuse immutable event data for greenfield first attach and offline recovery without duplicating payloads. A lean recovery reader now transfers the complete result graph (including aliases) to the worker before replay; dispatch receives deeply frozen commits. Indexed coordinators configured with join initializers likewise take ownership of their dispatched commits and gap results, and invoke selectors without a receiver. Providers must return plain JSON with dense built-in arrays, not subclass instances or host objects, and must not mutate transferred data after handing it off. Projection drafts and seed-state provider contracts are unchanged.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`28d4f42`](https://github.com/surikaterna/redemeine/commit/28d4f4250f5ba7e82a2525afb9f11b73ca6a1eaf) Thanks [@spralle](https://github.com/spralle)! - Preserve non-enumerable own event handlers and candidate selectors when registering indexed and greenfield projections, so matching deliveries no longer silently skip their effects.

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`4fa3593`](https://github.com/surikaterna/redemeine/commit/4fa359397b9f8c7292da7025607a078993b7e61a) Thanks [@spralle](https://github.com/spralle)! - Keep requested recovery offline through failed Rabbit drains, resolution and clean owner handoff. Require the exact exhausted delivery in the first successful recovery interval and explicit continuity confirmation before live admission. Report sanitized ingress rejection categories after successful non-requeue NACK calls without changing readiness.

  Replay the exact uncertain delivery during recovery if a serial tail was skipped or a parallel sibling may have been fenced. If applying a required recovery interval fails, repeat its full ordered commit identities after proof. Preserve `retryInterval` alongside `retryHead` on standalone handoff. Hosted owners read existing markers and write a bounded `v2` marker for interrupted intervals; finish recovery before downgrading.

  Without an armed recovery, proof still permits normal redelivery. Preserve `pendingRedelivery` across standalone handoff; hosted owners persist the exact identity in a `v3` marker until replay completes. Complete redelivery before downgrading.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`0de61ce`](https://github.com/surikaterna/redemeine/commit/0de61ce0d21d75bc3a5a22e119c70c7e78bc9aa6) Thanks [@spralle](https://github.com/spralle)! - Reserve direct targets before reading state and joined projection generations before discovering membership. Keep hosted processing serial and stop queued deliveries when an earlier turn fails or its write outcome is unknown.

- [#211](https://github.com/surikaterna/redemeine/pull/211) [`82b678d`](https://github.com/surikaterna/redemeine/commit/82b678daac60900fc5a969c6c9e552b88aebbcc5) Thanks [@spralle](https://github.com/spralle)! - Remove the legacy source-turn store, receipts, witnessed fences, native capture proofs and private warning types. Capture options are now the fifth argument to `captureProjectionSourceEvent`; the worker uses this signature. Unified commits and per-application history do not provide source-wide receipts.

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b) Thanks [@spralle](https://github.com/spralle)! - Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections with the worker, hosted service or test depot. The depot now preserves non-enumerable hooks. Standalone `testProjection` fixtures still resolve callable aliases lazily. Observe rejected initial state promises and thenables before failing the turn without writing progress.

  Preserve hidden deduplication and join membership fields. Reject asynchronous or generator results from inherited handlers before `inherit.extend` runs the extension. `testProjection` also enforces synchronous initial state factories.

- Updated dependencies [[`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8), [`7c687e6`](https://github.com/surikaterna/redemeine/commit/7c687e6072f1f7586a978987674399850bd9d9e8), [`e20aa47`](https://github.com/surikaterna/redemeine/commit/e20aa471b4491c43532fee3b6c1682262a810567), [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1), [`511ec39`](https://github.com/surikaterna/redemeine/commit/511ec396eb0f00323aed80629c74c2314a5ea36c), [`efad34d`](https://github.com/surikaterna/redemeine/commit/efad34dc5b3202908b6e788fb1c422d92b91d739), [`6f04f44`](https://github.com/surikaterna/redemeine/commit/6f04f4419584eb23800852be6fddc47cab84fde5), [`d794867`](https://github.com/surikaterna/redemeine/commit/d79486779a3ce0ce9a344fa68eb129aaefe72460), [`d7cfb08`](https://github.com/surikaterna/redemeine/commit/d7cfb081a47efaf78da40196bc0e72c8d83c6a4f), [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6), [`a4ad62b`](https://github.com/surikaterna/redemeine/commit/a4ad62bc16bd42de453b66b80297c8554a0fec36), [`6695ae8`](https://github.com/surikaterna/redemeine/commit/6695ae82dd4339693a871c973761aab94f0f81cf), [`f5e5a59`](https://github.com/surikaterna/redemeine/commit/f5e5a598c97a1b940f309faeab59084f6e81cee4), [`36e476e`](https://github.com/surikaterna/redemeine/commit/36e476e5d2246e7cb3a4891cbfb36b1a98da51c5), [`25d1d29`](https://github.com/surikaterna/redemeine/commit/25d1d290fbc5662dc1eb1e101d4518c3ba9335b1), [`82b678d`](https://github.com/surikaterna/redemeine/commit/82b678daac60900fc5a969c6c9e552b88aebbcc5), [`5e6dada`](https://github.com/surikaterna/redemeine/commit/5e6dada1e7361761a92ee643112c1a94bd3c6972), [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b)]:
  - @redemeine/projection@1.0.0-pre.6
  - @redemeine/projection-runtime-core@1.0.0-pre.2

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
