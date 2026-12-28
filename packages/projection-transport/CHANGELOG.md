# @redemeine/projection-transport

## 1.0.0-pre.5

### Major Changes

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`de9142b`](https://github.com/surikaterna/redemeine/commit/de9142b919773be2d381f851c8d5ebfcb651b2ac) Thanks [@spralle](https://github.com/spralle)! - Fence greenfield Rabbit replacement consumers before they can overtake an unprocessed delivery on a stale broker channel. The worker now requires a dedicated durable, nonpriority classic queue with no Single Active Consumer, and opens an exclusive consumer at prefetch one. Deployments must disable relaxed quorum redeclaration checks on all Rabbit ingress nodes. Incompatible topology and a still-active consumer reject startup; retry is explicit. This tightens the preview deployment and custom lean channel contracts. The indexed worker is unaffected.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`5caea5f`](https://github.com/surikaterna/redemeine/commit/5caea5f9dffd315bea20fa4b8d2e476c4b7f7409) Thanks [@spralle](https://github.com/spralle)! - Greenfield Rabbit/Mongo joins now use target-owned membership sets, including plain `.join()` bindings. Subscribing no longer replaces an existing subscriber, and unsubscribing removes only the current projection document's edge. Plain joins can coexist with `.joinRight()` and typed seed initializers. To reassign between documents, route to both the old member and the new candidate so each can edit its own edge. Rebuilding in a fresh generation may be necessary if earlier preview semantics already evicted subscriptions. The indexed worker, builder API and storage schema are unchanged.

- [#202](https://github.com/surikaterna/redemeine/pull/202) [`2f46601`](https://github.com/surikaterna/redemeine/commit/2f46601edc640cf7ac60cf91f6fae04110bbc89e) Thanks [@spralle](https://github.com/spralle)! - Remove `createTapewormCompleteCommitRangeReader`, `TapewormIndexedCommit` and `TapewormIndexedCommitRangeCapability`. The hinted Mongo complete-commit reader remains available.

- [#207](https://github.com/surikaterna/redemeine/pull/207) [`f0b0319`](https://github.com/surikaterna/redemeine/commit/f0b0319cf6e31170022ff80c8b255b5c50e2f3e3) Thanks [@spralle](https://github.com/spralle)! - Remove the indexed Mongo transport store, registry hashes, accepted-boundary probes, coverage metadata and joined cutover APIs, and the worker's `joinSeedDeployments` mapper. Complete range reads and authenticated seed reader binding remain. Target-local replay does not replace source admission or coverage.

- [#204](https://github.com/surikaterna/redemeine/pull/204) [`7b8d89d`](https://github.com/surikaterna/redemeine/commit/7b8d89d7da3c6179e29bf02f946bc5d75cdc68fe) Thanks [@spralle](https://github.com/spralle)! - Remove the indexed Rabbit worker, channel and retry receipt, source-tail poller and its options, and the polling-only registered source probe. Standalone Mongo admission always probes source readiness. Hosted delivery does not provide automatic gap repair or indexed admission.

- [#182](https://github.com/surikaterna/redemeine/pull/182) [`5e6dada`](https://github.com/surikaterna/redemeine/commit/5e6dada1e7361761a92ee643112c1a94bd3c6972) Thanks [@spralle](https://github.com/spralle)! - Use the dedicated Mongo and in-memory joined store factories for set-v1. The coordinator receives a scoped snapshot-and-witnessed-turn port; readiness stays with the host. The old Mongo constructor rejects joined options and the old in-memory adapter no longer handles set-v1. Direct, scalar, and legacy batch APIs remain available on separate resources.

  Approve an empty joined namespace and build it through complete source turns. The stopped inventory import API and revision-zero seed rows are no longer supported. Typed first-attach initialization still reads aggregate snapshots or named projections and writes the result in the admitted turn. Mongo retains the joined presence fence, its read-only catalog preflight and its separate transactional startup probe.

  Use `storeBindings` for every definition in a multi-definition queue that includes set-v1. The coordinator resolves and validates the bindings at registration, before dispatch. Single-definition and non-set shared-store registrations still use `store`. Coverage advances only once all definitions finish.

- [#197](https://github.com/surikaterna/redemeine/pull/197) [`9eb1388`](https://github.com/surikaterna/redemeine/commit/9eb1388b254299250f24cce21e1093d54c767300) Thanks [@spralle](https://github.com/spralle)! - Remove unused named type exports from the private adapter roots. Transport no longer exports `ProjectionRabbitWorkerOptions`, `ProjectionDeploymentDefinition`, `AcceptedBaselineReadiness`, `ProjectionTransportBaselineDocument`, `ProjectionTransportBindingDocument`, `ProjectionTransportCoverageDocument`, `ApprovedJoinedInventory` or `JoinedLinkTuple`. MongoDB no longer exports `MongoJoinedSourceCommitBootstrap`, `MongoProjectionDedupeWarning` or `MongoSourceCommitReconciliation`.

  The corresponding constructor options, return types, callback parameters and document shapes remain available through inference. Runtime exports and behavior are unchanged.

- [#182](https://github.com/surikaterna/redemeine/pull/182) [`db8b0a2`](https://github.com/surikaterna/redemeine/commit/db8b0a22ab48d29f69aa74d1b9c88dd0d3f42486) Thanks [@spralle](https://github.com/spralle)! - `SourceTailPoller` now defaults to `rabbitPayloadTrust: 'persisted-complete'`. Use this mode only on queues restricted to publishers that durably persist the complete immutable Tapeworm commit before publishing it unchanged. Contiguous post-cutover Rabbit deliveries skip indexed payload lookups. Set `rabbitPayloadTrust: 'indexed'` to verify Rabbit payloads against the indexed source, including for queues with untrusted publishers. In either mode, the consumer queue name must match the source-tail queue ID and transport manifest queue ID. A mismatch fails startup before initialization, topology checks, bootstrap, or consumption. Indexed bootstrap, bounded gap recovery, polling, and durable coverage checks remain mandatory in both modes.

### Minor Changes

- [#178](https://github.com/surikaterna/redemeine/pull/178) [`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8) Thanks [@spralle](https://github.com/spralle)! - Initialize an explicitly attached native projection join from either a typed aggregate snapshot or a named projection document. Keep live aggregate events, ordinary forward-only subscriptions, and membership controls unchanged. Deployment-bound readers choose exact inclusive source-commit proof or explicit unknown coverage; both native stores persist initialized membership provenance atomically with the target, progress, and configured change history.

  Prepared native turns reuse a fenced read set across seed waits, and recorded turns recover exact durable receipts after a seed provider failure. New Mongo receipts with seed provenance intern repeated descriptors on disk without changing public ordered transitions. Upgrade raw readers before using the new encoding; forward-only cutover and seed reads do not bridge pre-activation events.

  An initialized attach resolves unknown membership after the handler returns, before `afterEach` or the next event can observe an uninitialized draft. Membership discovery can batch keys from sibling handlers on the same event without applying their edits, initializers, or hooks.

  Growing the validated required membership set no longer consumes the ordinary replan allowance. This lets retained fanout with non-portable state complete even when sibling probing cannot batch it; snapshot counts are not reduced.

  Reject inherited or accessor seed write metadata without invoking it. A reader must return `null` to request a retry for an unavailable seed; `undefined` is malformed. Do not mutate in-flight source-commit inputs; the coordinator path does not add a full-target copy.

  Validate optional write-envelope fields even on raw requests without a seed version. Transparent outer proxies can still forward ordinary unversioned requests.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`d2c5268`](https://github.com/surikaterna/redemeine/commit/d2c526822896bd921be145d23e80ce64e8d4f010) Thanks [@spralle](https://github.com/spralle)! - Opt into `definitionWidth: 2` to overlap adjacent independent definitions within one greenfield delivery. The default remains serial. An independent sibling may commit before a failure; replay uses target-local progress. Uncertain mutations hold the whole owner until every original operation is resolved.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1) Thanks [@spralle](https://github.com/spralle)! - Support typed aggregate snapshot and named view initialization on effective first attach in the single-owner projection service. Bind one reader to each declared seed and use either target-local progress placement. The service commits membership provenance, state, progress and optional history together. Indexed deployments still require `own_record` for initialization.

- [#188](https://github.com/surikaterna/redemeine/pull/188) [`77cdd5f`](https://github.com/surikaterna/redemeine/commit/77cdd5f240381f9abaeeaf1a7c3248a3f5599051) Thanks [@spralle](https://github.com/spralle)! - Add a private greenfield projection runner entry point for statically composed application executables, with environment configuration, local health, and signal-driven drain through the existing service and owner interlock.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`6c59ebb`](https://github.com/surikaterna/redemeine/commit/6c59ebbd0ce840bf2c1c55a6a261635a68f95c7a) Thanks [@spralle](https://github.com/spralle)! - Add the private `@redemeine/projection-transport/greenfield` service entry point for clean Rabbit/Mongo deployments. It composes serialized Rabbit admission, target-local commit dispatch and majority Mongo persistence. A durable, single-host epoch marker interlocks startup and shutdown; a clean paused owner hands off offline, but an unclean epoch is never reopened automatically. The older accepted-baseline adapter is unchanged.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`a2991dc`](https://github.com/surikaterna/redemeine/commit/a2991dcf9d6b70921055c206e1ea7177410f421e) Thanks [@spralle](https://github.com/spralle)! - Add a greenfield Rabbit owner with local complete-commit admission, serialized dispatch and maintenance, bounded in-place retry, and explicit interval recovery. It requires no source access during normal operation and leaves ambiguous outcomes paused until the host establishes resolution. The accepted-baseline adapter is unchanged.

- [#177](https://github.com/surikaterna/redemeine/pull/177) [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6) Thanks [@spralle](https://github.com/spralle)! - Add opt-in native projection join membership sets. `.joinRight()` selects candidate targets from typed events; joined handlers receive the deduplicated union with saved members and explicitly attach or detach their current target. Registration rejects selector maps without set-mode opt-in. Native stores fence even empty membership observations atomically with document writes, source progress and change receipts. Existing singleton generations stay unchanged; set generations require an explicit forward cutover and dedicated Mongo collections.

  After explicit `.deduplication(...)`, `.build()` infers a commit-native definition through subsequent fluent calls; `.buildCommitDefinition()` remains available. MongoDB confirms an unknown set-turn outcome only from its durable receipt or an attempt-specific progress witness with matching document and membership writes.

  Source-order ports now require an authoritative, versioned dispatch binding proof before admitting coverage. Set-mode writes reject malformed Unicode identifiers, and deterministic persisted membership validation failures are terminal.

  Matching durable receipts take precedence over capacity errors from a stale membership snapshot. Final staged sets are validated at event boundaries; idempotent edge operations do not rebuild the set. Scalar manifest field order is preserved on disk for compatibility with older binders.

  Public authored join definitions register with the native coordinator without a cast. Raw selector output is bounded before deduplication. After native admission, workers check durable approval identity without reading the view or membership collections.

  Native set startup verifies empty document and membership collections with simple collation. Aggregate final membership fence budgets match the snapshot read budgets in both stores.

  Native workers replan from the original event keys and candidates after a write conflict. They also retry an over-capacity discovery once from the original keys when accumulated discovery keys may be stale, even with change recording disabled. A stored JSON `null` is not reinitialized as a missing document.

  Native workers reject promise-returning handlers before hooks or persistence. Legacy projection executors and the single-document testing fixture reject raw candidate-selector fields, even empty maps without set-mode opt-in.

### Patch Changes

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`d280036`](https://github.com/surikaterna/redemeine/commit/d280036396193f10f6c7fca677c1bad0ed7102f6) Thanks [@spralle](https://github.com/spralle)! - Preserve JSON objects inside MongoDB projection arrays named `constructor`, `toString`, or other inherited property names when reading standalone and hosted snapshots.

- [#184](https://github.com/surikaterna/redemeine/pull/184) [`45d5d27`](https://github.com/surikaterna/redemeine/commit/45d5d27c653b2fb8058ff5c3f2b3e86f07ab74ef) Thanks [@spralle](https://github.com/spralle)! - Add an explicit exclusive-owner Mongo store factory and use it in the greenfield Rabbit service to replace the joined read-only transaction with sequential causal majority reads. A new owner establishes a causal floor on first joined use. The raw constructor retains snapshot reads, and direct writes, joined write atomicity and unknown-outcome fail-stop are unchanged.

  At either definition width, joined observations (including re-observation after seed reads) inherit the epoch floor and completed owner operation times without sharing an active session. Delivery remains serial by default.

  The hosted service requires a discovery-enabled Mongo URI with an explicit `replicaSet`. It rejects `directConnection=true`, `loadBalanced=true`, and unnamed topologies before admission so a demoted primary cannot decide an ACK.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`feb0d97`](https://github.com/surikaterna/redemeine/commit/feb0d972f3aad70da2f90e6851eb96d4e3d1da10) Thanks [@spralle](https://github.com/spralle)! - Expose synchronous direct routing preparation and an existing-collection check for a second owner-fenced Mongo context. The source-only Rabbit qualification path reserves every destination through retry and settles individually in arrival order. Public delivery and credit defaults remain one.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`cd322a4`](https://github.com/surikaterna/redemeine/commit/cd322a4184e63189df7ab17a967aa454181b6ea7) Thanks [@spralle](https://github.com/spralle)! - Reject empty hosted greenfield registries before ownership, report unexpected Rabbit session loss, and let hosts bound or cancel a stalled read-only recovery fetch without releasing an uncertain mutation epoch.

- [#189](https://github.com/surikaterna/redemeine/pull/189) [`70b401e`](https://github.com/surikaterna/redemeine/commit/70b401e8ec20d983d7cd517cfea1d0cf796f3715) Thanks [@spralle](https://github.com/spralle)! - Reuse decoded state inside a hosted greenfield owner turn on fresh runtime-owned collections, while checking new state and preserving bounded Mongo edits. The standalone store and coordinator APIs remain checked.

  Keep field and metadata-only writes when a retained typed subscription requires membership discovery. Only retries inside the same open observation can reuse its decoded baseline.

- [#189](https://github.com/surikaterna/redemeine/pull/189) [`28ce8c7`](https://github.com/surikaterna/redemeine/commit/28ce8c749d5afe45ad617a56a2b74599c61c7b91) Thanks [@spralle](https://github.com/spralle)! - Read decoded greenfield views and let MongoDB enforce their final size on updates. Outgoing limits remain local. Transaction-body overflow rolls back and is terminal; direct overflow now pauses the owner without settlement or automatic replay, including unchanged single-recipient joins.

- [#183](https://github.com/surikaterna/redemeine/pull/183) [`6f04f44`](https://github.com/surikaterna/redemeine/commit/6f04f4419584eb23800852be6fddc47cab84fde5) Thanks [@spralle](https://github.com/spralle)! - Reuse immutable event data for greenfield first attach and offline recovery without duplicating payloads. A lean recovery reader now transfers the complete result graph (including aliases) to the worker before replay; dispatch receives deeply frozen commits. Indexed coordinators configured with join initializers likewise take ownership of their dispatched commits and gap results, and invoke selectors without a receiver. Providers must return plain JSON with dense built-in arrays, not subclass instances or host objects, and must not mutate transferred data after handing it off. Projection drafts and seed-state provider contracts are unchanged.

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`4fa3593`](https://github.com/surikaterna/redemeine/commit/4fa359397b9f8c7292da7025607a078993b7e61a) Thanks [@spralle](https://github.com/spralle)! - Keep requested recovery offline through failed Rabbit drains, resolution and clean owner handoff. Require the exact exhausted delivery in the first successful recovery interval and explicit continuity confirmation before live admission. Report sanitized ingress rejection categories after successful non-requeue NACK calls without changing readiness.

  Replay the exact uncertain delivery during recovery if a serial tail was skipped or a parallel sibling may have been fenced. If applying a required recovery interval fails, repeat its full ordered commit identities after proof. Preserve `retryInterval` alongside `retryHead` on standalone handoff. Hosted owners read existing markers and write a bounded `v2` marker for interrupted intervals; finish recovery before downgrading.

  Without an armed recovery, proof still permits normal redelivery. Preserve `pendingRedelivery` across standalone handoff; hosted owners persist the exact identity in a `v3` marker until replay completes. Complete redelivery before downgrading.

- [#212](https://github.com/surikaterna/redemeine/pull/212) [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b) Thanks [@spralle](https://github.com/spralle)! - Reject generator callbacks, malformed callback tables and preconfigured subscriptions when registering projections with the worker, hosted service or test depot. The depot now preserves non-enumerable hooks. Standalone `testProjection` fixtures still resolve callable aliases lazily. Observe rejected initial state promises and thenables before failing the turn without writing progress.

  Preserve hidden deduplication and join membership fields. Reject asynchronous or generator results from inherited handlers before `inherit.extend` runs the extension. `testProjection` also enforces synchronous initial state factories.

- Updated dependencies [[`10b582a`](https://github.com/surikaterna/redemeine/commit/10b582a40cdbc95b8875a459f20dd0b5b2629ed8), [`7c687e6`](https://github.com/surikaterna/redemeine/commit/7c687e6072f1f7586a978987674399850bd9d9e8), [`d280036`](https://github.com/surikaterna/redemeine/commit/d280036396193f10f6c7fca677c1bad0ed7102f6), [`45d5d27`](https://github.com/surikaterna/redemeine/commit/45d5d27c653b2fb8058ff5c3f2b3e86f07ab74ef), [`caf55cc`](https://github.com/surikaterna/redemeine/commit/caf55cc84302a75d688a7defd36170f9e929d4cc), [`d2c5268`](https://github.com/surikaterna/redemeine/commit/d2c526822896bd921be145d23e80ce64e8d4f010), [`feb0d97`](https://github.com/surikaterna/redemeine/commit/feb0d972f3aad70da2f90e6851eb96d4e3d1da10), [`e20aa47`](https://github.com/surikaterna/redemeine/commit/e20aa471b4491c43532fee3b6c1682262a810567), [`91a8bc8`](https://github.com/surikaterna/redemeine/commit/91a8bc88d565cbdb9de11eae1c12363284717cc1), [`511ec39`](https://github.com/surikaterna/redemeine/commit/511ec396eb0f00323aed80629c74c2314a5ea36c), [`9d584d2`](https://github.com/surikaterna/redemeine/commit/9d584d2f2cbecd17b42516c535f28f29d8ce2ca5), [`28ce8c7`](https://github.com/surikaterna/redemeine/commit/28ce8c749d5afe45ad617a56a2b74599c61c7b91), [`efad34d`](https://github.com/surikaterna/redemeine/commit/efad34dc5b3202908b6e788fb1c422d92b91d739), [`6f04f44`](https://github.com/surikaterna/redemeine/commit/6f04f4419584eb23800852be6fddc47cab84fde5), [`d794867`](https://github.com/surikaterna/redemeine/commit/d79486779a3ce0ce9a344fa68eb129aaefe72460), [`d7cfb08`](https://github.com/surikaterna/redemeine/commit/d7cfb081a47efaf78da40196bc0e72c8d83c6a4f), [`b3bd3b9`](https://github.com/surikaterna/redemeine/commit/b3bd3b92462cfffd7fd835ae065e4ef660750fa6), [`28d4f42`](https://github.com/surikaterna/redemeine/commit/28d4f4250f5ba7e82a2525afb9f11b73ca6a1eaf), [`4fa3593`](https://github.com/surikaterna/redemeine/commit/4fa359397b9f8c7292da7025607a078993b7e61a), [`a4ad62b`](https://github.com/surikaterna/redemeine/commit/a4ad62bc16bd42de453b66b80297c8554a0fec36), [`0de61ce`](https://github.com/surikaterna/redemeine/commit/0de61ce0d21d75bc3a5a22e119c70c7e78bc9aa6), [`6695ae8`](https://github.com/surikaterna/redemeine/commit/6695ae82dd4339693a871c973761aab94f0f81cf), [`f5e5a59`](https://github.com/surikaterna/redemeine/commit/f5e5a598c97a1b940f309faeab59084f6e81cee4), [`e64eb72`](https://github.com/surikaterna/redemeine/commit/e64eb72378659b6b1efbc80f4755239142187ffe), [`3584adb`](https://github.com/surikaterna/redemeine/commit/3584adbf7defda21c37254de4ed59d33d4ebab04), [`f0b0319`](https://github.com/surikaterna/redemeine/commit/f0b0319cf6e31170022ff80c8b255b5c50e2f3e3), [`7526b02`](https://github.com/surikaterna/redemeine/commit/7526b0261be702fa993c261cf5da1e83ae5aeee7), [`78d081f`](https://github.com/surikaterna/redemeine/commit/78d081f396a63d2712ad142c5f5611cd135eec16), [`36e476e`](https://github.com/surikaterna/redemeine/commit/36e476e5d2246e7cb3a4891cbfb36b1a98da51c5), [`25d1d29`](https://github.com/surikaterna/redemeine/commit/25d1d290fbc5662dc1eb1e101d4518c3ba9335b1), [`82b678d`](https://github.com/surikaterna/redemeine/commit/82b678daac60900fc5a969c6c9e552b88aebbcc5), [`5e6dada`](https://github.com/surikaterna/redemeine/commit/5e6dada1e7361761a92ee643112c1a94bd3c6972), [`9eb1388`](https://github.com/surikaterna/redemeine/commit/9eb1388b254299250f24cce21e1093d54c767300), [`3ec203c`](https://github.com/surikaterna/redemeine/commit/3ec203c21b9928b50c613aff8252c9aef256196b)]:
  - @redemeine/projection@1.0.0-pre.6
  - @redemeine/projection-runtime-core@1.0.0-pre.2
  - @redemeine/projection-runtime-store-mongodb@1.0.0-pre.2
  - @redemeine/projection-worker-core@1.0.0-pre.6

## 0.2.0-pre.4

### Minor Changes

- [#175](https://github.com/surikaterna/redemeine/pull/175) [`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25) Thanks [@spralle](https://github.com/spralle)! - Enable durable change recording per projection generation in the coordinator and queue manifest. Stores atomically persist ordered, fine-grained JSON Patch transitions and revision receipts; `none` retains at-least-once application semantics. Source turns can pass ordered patch hints and the final document even when history is off. MongoDB plans native revision-guarded writes from one prepared snapshot and uses an acknowledged single-document update for eligible inline turns.

  Commit-native `afterEach` hooks run synchronously on the same Immer draft as the handler; their effects are finalized and captured together.

  Runtime state diagnostics are independently opt-in. The native Mongo path uses genuine same-store captures without replay or defensive whole-state freezing; trusted handlers must edit only the synchronous draft and must not retain or mutate state aliases. Direct untrusted requests retain verification or fall back to full writes.

  Pin Immer 11.2.10 across packages sharing draft APIs. Its finalizer avoids revisiting untouched array items in the Mongo draft-only path when a recipe reads one item and edits another.

  Reject empty document targets, staged link identifiers, and recorded transition event identifiers before writing the recorded turn.

### Patch Changes

- Updated dependencies [[`968c015`](https://github.com/surikaterna/redemeine/commit/968c015aabb41c01b78726278a73a7b67d34de25)]:
  - @redemeine/projection-runtime-core@1.0.0-pre.1
  - @redemeine/projection-worker-core@1.0.0-pre.5
  - @redemeine/projection-runtime-store-mongodb@0.2.0-pre.1

## 0.1.1-pre.3

### Patch Changes

- Updated dependencies []:
  - @redemeine/projection-worker-core@1.0.0-pre.4

## 0.1.1-pre.2

### Patch Changes

- Updated dependencies []:
  - @redemeine/projection-worker-core@1.0.0-pre.3

## 0.1.1-pre.1

### Patch Changes

- Updated dependencies []:
  - @redemeine/projection-worker-core@1.0.0-pre.2

## 0.1.1-pre.0

### Patch Changes

- Updated dependencies [[`722d1fe`](https://github.com/surikaterna/redemeine/commit/722d1fe667e8f003a0524b7752a568c10c8fe07d), [`5c1b325`](https://github.com/surikaterna/redemeine/commit/5c1b325e632c9d2ca0830ec4ef120fd78c16b382), [`5fe413f`](https://github.com/surikaterna/redemeine/commit/5fe413f28dfe285d062b316217674601029c0046), [`3602d22`](https://github.com/surikaterna/redemeine/commit/3602d22a4961eba06af4712febd14f4248eb36ea)]:
  - @redemeine/projection-runtime-core@1.0.0-pre.0
  - @redemeine/projection-worker-core@1.0.0-pre.1
  - @redemeine/projection-runtime-store-mongodb@0.1.1-pre.0
