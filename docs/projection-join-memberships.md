# Native join membership sets

Use `.join(Order, handlers)` to register handlers and `.joinRight(Order, selectors)` to opt into set membership for this projection generation. An explicit [join initializer](#initialize-a-new-membership) also opts in. Both handler and selector maps use the aggregate's **local event keys**, including when the wire name is overridden.

```ts
const boards = createProjection('boards', (id) => ({ id, updates: 0 }))
  .from(Board, { created: () => {} })
  .join(Order, {
    placed(draft, event, ctx) {
      if (draft.id !== event.payload.boardId) return;
      ctx.subscribeTo(Order, event.aggregateId);
    },
    moved(draft, event, ctx) {
      if (draft.id === event.payload.oldBoardId) ctx.unsubscribeFrom(Order, event.aggregateId);
      if (draft.id === event.payload.newBoardId) ctx.subscribeTo(Order, event.aggregateId);
    },
    updated(draft) { draft.updates++; }
  })
  .joinRight(Order, {
    placed: (event) => event.payload.boardId,
    moved: (event) => event.payload.newBoardId
  })
  .deduplication({ strategy: 'own_record' })
  .build();
```

A selector is a pure synchronous function of the event. Return a target document ID, an array of IDs, or `null`/`undefined` for no candidates. Do not do I/O, perform side effects, or depend on mutable external state. There is no draft or context in this phase. Selection can run speculatively before the store proves replay, including when a turn committed but the worker did not record source coverage before redelivery. A proven replay does not apply the handlers again, read seeds, or write projection history again; it can advance missing source coverage. An empty selector map opts in without adding candidates. The opt-in applies to all joins and context link operations for that definition; primary routing still uses `identity`, defaulting to `aggregateId`.

Set-mode identifiers must be well-formed Unicode. In particular, do not split a UTF-16 surrogate pair when deriving an ID: MongoDB cannot preserve a lone surrogate. Invalid IDs fail before any projection writes. A malformed stored membership blocks a fresh turn without advancing coverage. For a reliably deduplicated, recorded turn, an exact durable receipt can still prove the turn already committed and allow coverage to catch up. An unavailable receipt read is retryable; `none` does not reuse a prior receipt.

For each joined event the native coordinator takes the sorted unique union of staged saved members and candidates. An overlap runs once per **committed application**, not once across optimistic retries. A candidate is not automatically saved. `subscribeTo`/`unsubscribeFrom` affect only the current target's edge; the last explicit operation wins. Selecting or attaching B does not remove A. Later events in the same commit see earlier explicit changes, but cannot retroactively change an earlier event's recipients.

For a missing candidate-only target, the handler and `afterEach` run against `initialState(id)`. Listing the ID does not create it. The handler can create a document through a meaningful state change on its first visit, without subscribing it. It can also explicitly subscribe the target without changing state; if that intent is not canceled during the visit, the initial document is written so the edge has a target. Returning without either, including a veto, creates no placeholder or document transition. The runtime has no domain-specific rule about which other event must create the view first. An existing candidate uses the ordinary handler/no-op transition semantics. A no-target or skipped turn still commits its membership fence and any configured progress/receipt atomically. Handlers and hooks must be synchronous and deterministic.

`own_record` is recommended; a proven replay does not apply the turn to a new recipient set after membership drift. With `none`, each delivery is a new application and routes against current membership. Joined `in_document` is unsupported. The legacy processor and single-document testing fixture do not support this mode. Use the registered native coordinator with a capable store. There is no distributed selector execution or new transport payload.

The public `@redemeine/projection` builder result can be passed directly as the entry's `definition` in `createProjectionCommitCoordinator({ definitions, ... })`. If annotating inputs, use `ProjectionCommitRegistryInput` or `ProjectionCommitCoordinatorInput`; the existing full registry types still expose full runtime-core aggregate metadata.

For a fresh turn, the coordinator evaluates the event-local selectors once and batches the distinct candidates and saved targets before reducing events in order. It acquires a fresh snapshot and starts at event zero after a conflict or discovery of additional keys. In a single worker, target lanes serialize overlapping local turns; they are not distributed locks. If independent MongoDB writers interleave, candidate presence and saved membership are observed in one snapshot transaction. Atomic writes still check touched document revisions and the observed membership revisions, including empty sets. Thus a turn cannot combine a missing candidate from before a concurrent create-and-unlink with the empty membership from after it. A declined missing candidate does not create a view record just to fence the read.

A fresh uncontended joined MongoDB turn loads memberships and their candidate documents in one batched snapshot-read transaction, then writes in a separate transaction. Discovery supplies only event-derived IDs (candidates or direct identities); the store adds saved members of the requested membership keys. Local turns touching only disjoint documents and membership keys need not invalidate that discovery. An overlapping target lane, a settled write on an observed membership key, a saturated local observation, expansion, or an OCC retry can require a fresh read. A pending write on a shared membership key can also trigger a refresh if there was local lane activity during discovery. Discovery does not wait for a disjoint target lane to release; the store still fences the membership when committing. Document creations and omitted absent candidates acquire the same transactional presence fence; an omitted candidate is rechecked while holding that fence. Existing-view-only writes do not acquire the presence fence. Neither the fence nor declined candidates write synthetic documents, membership rows, or projection change receipts. A custom store must attest `joinCandidateAbsenceCapability: 'atomic-absence-v1'` on its set snapshot to accept a plan that depends on an omitted candidate's absence; otherwise those plans fail closed. The original scalar/direct paths on separate stores are unchanged.

In addition to the per-event and per-row bounds below, set-mode routing is limited to 16,384 entries and 8 MiB of key bytes per discovery input (raw selector results, distinct routed targets, saved IDs, or snapshot key batches). The raw-selector budget spans all handled events in a definition's turn and charges every returned ID before deduplication, including duplicate IDs. The same work ceilings apply separately to staged subscribe/unsubscribe calls per reduction, including no-ops.

The stores apply the same ceilings to snapshot membership results and to the final scoped fence keys and target occurrences. An ID repeated in two rows counts twice; unchanged fenced rows count too. Adds and removals are accounted for in the final sets, so a canceled attach does not consume final target capacity. An oversized turn cannot commit documents, memberships, progress or a receipt. After a write conflict, the worker replans from the original event keys and candidates, without keys discovered from abandoned document state. Repeated conflicts exhaust the retry budget rather than becoming a terminal capacity error.

If expanded discovery keys or their combined membership results exceed the turn limit after routing changes, the worker can discard the accumulated keys and recompute from event zero once, even with recording off. The reset does not enlarge the snapshot or staging budgets, refund seed reads, or extend the seed deadline.

After an unknown MongoDB commit result, a recorded turn can be confirmed by its durable change receipt. With recording off and `own_record`, the store confirms a set-mode write only if a single snapshot matches the attempt's unique progress write ID, its written document revisions and write IDs, and every final membership set and revision. A rival advancing the same source sequence is not proof, even when it wrote the same membership. If the proof is missing, was superseded, or cannot be read, the result is retryable and ambiguous. With `none` and recording off there is no durable reconciliation proof.

## Native Mongo startup

These are standalone indexed coordinator and Mongo adapter instructions. The indexed Rabbit worker and source-tail poller have been removed. For live Rabbit deployments use the [hosted service](./architecture/greenfield-projection-service.md), not these cutover steps.

Start set membership in a new generation bound to a new queue/manifest. Declare `joined: true` and `joinMembership: 'set-v1'` in the definition entry. Direct/scalar stores (including plain `.join()` without set opt-in) retain their APIs and their own namespaces. Provision dedicated empty set-v1 view, membership, progress and optional receipt collections. Create views and edges only by processing complete source commits through the registered definition, including when replaying history to build the generation.

At host construction bind `createMongoJoinedSourceCommitStore({ scope, ...resources })` to one projection name and generation. Include `joinSeedVersion: 1` in `scope` for a definition with registered typed initializers. Pass only the returned `store` to the coordinator. Keep `initialize`, Mongo handles and credentials in the host, not in handler code. In-memory hosts use `createInMemoryJoinedSourceCommitStore(scope)` and pass only its `store`. Neither live port provides generic load/save/delete, batch writes, checkpoint access, or a link writer. The old Mongo constructor rejects joined configuration even in JavaScript. This is a namespace ownership boundary, not protection against someone with the raw Mongo credentials; never point a legacy writer or operator tool at these live resources.

Pre-create the native set document and membership collections with simple (binary) collation. The transport checks their options before admission and on startup against an existing approval; the worker needs permission to inspect those collection options. Keep the approved collections in place. This requirement does not change scalar cutover or collated approval lookups.

Provision `_redemeine_join_document_fences` in each database that hosts set-v1 view collections. Reserve it for the runtime with the default unique `_id` index, no TTL or additional validators/indexes, and allow workers to update and upsert into it. It holds one row per physical view namespace. View validators, indexes and raw change streams do not need to change. Mongo wrappers must expose the physical view `collection.namespace` and `mongoClient.db` at construction so workers derive the same row.

Before dispatch, await the bootstrap's `initialize()` using the worker's own Mongo credentials, alongside transport initialization. It probes the actual sidecar upsert in a transaction and aborts even on success. See [MongoDB joined-fence preflight](./projection-mongo-join-fence-preflight.md) for the separate read-only deployment check.

Coordinator-generated set writes use `mode: 'atomic-all-joined-witnessed'`. Set snapshots carry the `read-bound-original-v2` capability and a unique opaque read ID. Forward the unchanged request **and the exact snapshot object** back to the same store instance, even on the fallback path. The joined port rejects nonwitnessed writes, missing/wrong-store/wrong-scope evidence and unregistered seed writes before I/O. An OCC retry starts from a new read. Unversioned view rows and revision-zero membership rows are not adopted. Direct and scalar turns still use `atomic-all` on a separate adapter.

Transport does not route store operations. For multiple definitions on a queue that includes set-v1, construct each store at the host and pass `storeBindings: [{ projectionName, projectionGeneration, store }, ...]` to `createProjectionCommitCoordinator`, with exactly one entry per definition and no shared `store` option. The binding order does not change manifest dispatch order. Set-v1 bindings must carry their port's registered scope; wrappers must preserve it. One definition can still use `store`, as can existing direct/scalar shared-store registries. Await each store's readiness separately before dispatch, and give the transport the matching physical set namespaces.

One definition may commit before another requires a retry. The coordinator advances queue coverage only after all definitions finish. On retry, reliably deduplicated definitions do not repeat already committed writes or seed reads; `none` still permits duplicate effects. The accepted source boundary **B** anchors standalone coverage. To build from the full source, use **B = -1** with retained complete commits starting at sequence 0; a later cutoff does not import history or view state.

The former broker path for verified pre-B `none` redispatch is retired. Manually calling the standalone coordinator's `process()` with a commit at or before **B** can still apply `none` effects without comparing the input to retained history. Standalone coverage is not a hosted delivery checkpoint.

At dispatch the worker presents its immutable manifest in a versioned proof, and the source-order adapter compares its contents with the authoritative queue binding before creating a coverage row. The worker also verifies the returned proof before reducing any event. A missing proof is not interpreted as legacy scalar mode. Custom source-order adapters must implement both sides of this handshake; a caller-provided manifest ID alone does not establish a match.

The 1,024-target and 1 MiB encoded ID-set bounds apply to the recipient union before handlers and to each staged membership set at the end of an event. An attach canceled in the same event is allowed at capacity; a later event cannot repair an overfull set. For reliable recorded turns, an exact receipt takes precedence over snapshot-dependent capacity errors. Without the receipt, the worker can confirm capacity from a fresh observation before a terminal settlement; unavailable proof remains retryable.

Supply one `JoinedApproval` in registry order. A set-v1 inventory entry uses `format: 'set-v1'`, `knownEmpty: true`, a nonblank `emptyInventoryReference`, `expectedSets: []`, and zeros for `maxLinkRows`, `maxEdges`, and `maxTargetBytes`. Use `approvalDigest` to bind the approval. Before first admission the transport checks both collections are empty; it does not load document state or accept imported rows. On restart it checks the durable adoption and bounded approval identity using the approval collection's `_id` index. Keep the approval operator-owned and immutable; grant worker read-only access.

There is no stopped inventory import, automatic backfill, mixed-writer compatibility, or transparent downgrade. Detach changes an edge, not the view's existence. Do not reset revisions, delete empty membership rows, or place TTL indexes on runtime-owned resources.

To exercise the coordinator and cutover scenarios, start an isolated Mongo replica set with `enableTestCommands=1`, supply its URI using `REDEMEINE_MONGO_URI`, and run `pnpm --dir packages/projection-transport run test:real-join-memberships` after building the workspace packages. The suite uses a transient-read failpoint, creates and drops temporary databases, and reports fan-out command counts. `pnpm run test:projection-real-stack` includes the suite and verifies indexed predecessor reads, set attachment, receipts and contiguous coverage through the coordinator directly. The Mongo 6/8 matrix runs hosted Rabbit delivery separately via `pnpm run test:projection-greenfield`.

## Initialize a new membership

An initializer loads one latest persisted value when your handler explicitly attaches a new edge. It does not change the live source: both bindings below still receive `Order` **aggregate events** through `.join(Order, handlers)`.

```ts
import { createProjection, joinInitializer } from '@redemeine/projection';

// These are alternative definitions for this edge, not two registrations on one Order join.
const bookingInit = joinInitializer(Order, { from: 'projection', projection: OrderProjection });
const inventoryInit = joinInitializer(Order, { from: 'snapshot' });

const sailing = createProjection('sailing', () => ({ booked: 0, visits: 0 }))
  .from(Sailing, {
    bookingRequested(_draft, event, ctx) {
      ctx.subscribeTo(bookingInit, event.payload.orderId);
    },
  })
  .join(Order, {
    quantityChanged(draft, event, ctx) {
      draft.visits++; // Always run controls and other non-seeded logic.
      if (ctx.joinSeedCoverage !== 'covered') draft.booked += event.payload.amount;
    },
    bookingUnlinked(draft, event, ctx) {
      draft.booked = 0;
      ctx.unsubscribeFrom(Order, event.aggregateId);
    },
  })
  .onJoinInitialize(bookingInit, (draft, view) => {
    draft.booked = view.booking.total; // Readonly OrderProjection state.
  })
  .deduplication({ strategy: 'own_record' })
  .build();
```

For the snapshot alternative, register `inventoryInit` and attach with
`ctx.subscribeTo(inventoryInit, orderId)`. Its callback can read
`snapshot.warehouse.remaining` (aggregate state), not `view.booking.total`
(projection state). In both cases the seed is deeply readonly portable JSON,
and the callback receives the target's mutable draft. `ctx.subscribeTo(Order, orderId)`
is still forward-only, with **no** reader call. Repeated attaches without a
detach do not reseed or replace coverage. A detach ends the edge's coverage:
even in the same handler, a plain reattach starts a forward-only edge and an
explicitly initialized reattach can seed it again. An initialization canceled
by a detach before the handler returns does not read.

### Bind and prove a reader

Use `bindJoinSeedReader(binding, { seedGeneration, policy, readOne })` from
`@redemeine/projection-worker-core`. Register the resulting reader in the
consumer's `joinSeedReaders` and use `joinSeedDeployments(readers)` for the
matching manifest definition's `joinSeeds`. Keep kind, name, generation and
coverage policy stable in that deployment generation. Each joined aggregate
has at most one declared initializer. A forward-only edge created by a
normal turn does not acquire seed provenance: if it has `booked: 40`, a
live `quantityChanged(+3)` sees `joinSeedCoverage` as `undefined` and
increments it to 43. Do not mix old and initialized writers for a generation.
This is a native coordinator feature, not supported by
`testProjection`.

`readOne(aggregateId, signal)` returns either `null` (not available yet,
retryable) or `{ state, provenance }`. `undefined` is a malformed result, not
an unavailable seed. Use plain data fields, not accessors, for the result,
state, provenance and position. The initializer receives the same detached,
immutable state the worker validates and measures. Provenance names the
`aggregateType`, `aggregateId`,
`from`, `seedName`, `seedGeneration`, logical `documentId` (the aggregate ID in
v1), and `position`. Use the projection's definition name as `seedName` for
`projection`, and the aggregate type for `snapshot`. A reader must honor one
explicit policy:

- `proven`: return a coherent state and exact **inclusive source-commit**
  position `{ kind: 'throughCommit', streamId, commitSequence }`. This covers
  every event in the matching source commit, including its later event
  indices. The ID must be the exact immutable source stream for this aggregate
  instance. A per-document revision, aggregate event version, queue
  checkpoint, timestamp, or independently loaded progress is not this proof.
  For example, a per-Order view with stable routing from a known complete base
  can read its state and that stream's `in_document` progress from one row.
  The reader must establish that state and proof belong together, and
  validate the mapping from aggregate type and ID to its immutable stream
  UUID. The coordinator validates the returned identity fields and proof
  shape. It checks the UUID against the live source when the trigger is
  from that aggregate instance. On a cross-source attach (for example,
  Sailing attaches an Order), the coordinator does not know the Order's
  UUID independently: a reader that supplies the wrong UUID can commit the
  attach, but a later handled event from that Order will fail closed before
  writing. A generic loaded document does not prove the mapping or a
  coherent producer read.
- `bestEffort`: return `{ kind: 'unknown' }` explicitly. The runtime never
  treats it as covered or suppresses an event. Prefer replacement/idempotent
  writes; additive fields may miss or double-count deltas with unknown
  coverage. In particular, the additive example above assumes `proven`.

The optional callback `info` contains immutable provenance, the triggering
event, target ID, and trigger coverage (`covered`, `uncovered`, `unknown`, or
`differentSource`). Only exact source commits are compared. When an `Order`
event attaches itself as a candidate, defer its seed-owned delta in the
attaching handler; fold it in the initializer only if the proof warrants it.
Later handlers can check `ctx.joinSeedCoverage` for the retained initialized
edge at event start. Do not use it to skip unlink or other membership controls.

The latest seed can be ahead or behind live delivery. Activation is the
atomic consumer write that installs the edge, **not** the provider read or
the seed's watermark. Even proven coverage is not a gap-free handoff: if a
Sailing attach pauses on an Order seed through commit 10, Order commit 11 can
complete before the new edge exists. If the attach then commits, it will not
replay 11; later delivered Order events can apply normally. There is no
aggregate hydration, tail replay, CDC/feed subscription, or guarantee that
the producer catches up during the trigger. Best effort offers no inclusive
watermark at all.

A missing seed, missing required proof, or reader I/O failure does not
acknowledge fresh work; malformed evidence or mismatched identities fail
closed. With reliable history enabled, an exact durable receipt can instead
prove that a concurrent worker already applied this turn. Missing proof
triggers a fresh replan; if the same input is still needed, the original
failure is reported without calling the provider again. A concurrent
forward-only attachment can make that input unnecessary without creating
seed provenance. Mismatched proof is terminal, and unreadable or
unacknowledged proof remains retryable. No extra receipt lookup is needed
on successful seed reads.

Provider I/O runs outside target lanes, Immer and the target transaction.
The five-second deadline is shared by all seed reads in one definition turn
(readers should honor the abort signal). Inputs are bounded (64 reads, 1 MiB
per state, 8 MiB total). A prepared native turn can reuse its coherent
target/membership/progress read set across reads. It still reruns synchronous
handlers and initializers from event zero, and atomically checks the whole
decision read set before using a reused plan. Expansion or OCC conflict loads
a new snapshot; a missing fence (for example an absent no-op candidate),
or an adapter without prepared read-set support falls
back to fresh reads rather than guessing. Compatibility adapters can still
issue one target read per seed suspension. Unknown write outcomes aren't
treated as conflicts or blindly reapplied. Write only to the draft.
If a reused plan would run out of seed reads, the worker checks reliable
history and confirms the need on a fresh snapshot before rejecting it.
Already issued reads still count against the same limit and deadline.
The turn reuses any successfully read seed across discovery and OCC;
if an uncommitted turn is delivered again it can read a newer value. It
atomically persists the winning target changes,
membership and provenance, source progress, and configured change history.
Recorded history identifies the actual trigger and applied provenance without
re-reading today's seed.

### Store write ownership

The coordinator finalizes the plan and hands it to the store. Handlers and
hooks write only through the draft; they must not retain and mutate values
installed in it. Transparent wrappers should forward the original request
and snapshot to preserve native prepared execution. The coordinator and raw
callers alike must not mutate the submitted request, snapshot, or reachable
values (including final documents, patch values and membership IDs) while
the store's promise is pending. Stores may retain finalized values they take
ownership of.

The public source-commit port does not promise a full call-time copy. On raw
requests, `joinSeedVersion`, `additionalWrites` and `joinMembershipFences`
must be omitted or supplied as own enumerable data fields, even when the
seed version is absent. A versioned write still requires membership fences.
Inherited, hidden and accessor fields are rejected
without calling getters on ordinary records. An outer proxy that
transparently forwards descriptors, prototype and reads can still submit an
unversioned request without seed metadata. Inspection of an outer proxy can
execute traps; changing or inconsistent trap results are unsupported.
Versioned writes and seed metadata must use ordinary data records, not
proxies. Native adapters capture bounded raw seed metadata.
Mongo's witnessed fallback still uses transactional reads and existing
history checks; those checks are not a defense against concurrent mutation
of caller-owned values. The prepared coordinator path does not deep-copy or
certify the entire target to enforce this ownership rule. The seed reader
state and recorded patches remain subject to their existing portable JSON
requirements. Other target values still follow each store's existing
capabilities (for example `Date` on MongoDB with recording and diagnostics
off), not a new cross-store BSON type policy.

### Mongo receipt encoding

MongoDB stores new receipts with seed provenance as `seedEncoding.kind:
'interned-v1'`: one descriptor per distinct provenance and ordered indexes
on the transitions that applied it. Public receipts keep ordered inline
`joinSeeds` (up to 64 descriptors per transition, independent of the provider
call limit); `decodeMongoProjectionChangesReceipt` expands stored rows and
also accepts older inline rows. The 16 MiB check applies to the exact
physical BSON receipt including `_id` and outcome metadata, before any
turn mutations. A prepared over-limit result is checked against a coherent
read of its fences before it can settle as terminal. It does not waive the
separate Mongo limit on target documents.
Upgrade every raw receipt reader before writing initialized receipts in a new
generation. Old readers cannot interpret interned rows (they may silently
omit provenance); they must not read that generation. No rewrite, mixed-reader
rollout guarantee, or downgrade after the first interned write is provided.

Run `pnpm --dir packages/projection-transport run test:join-initialization`
for the in-memory scenarios. Set `REDEMEINE_MONGO_URI` to also run the actual
replica-set scenarios, including an atomic producer-view/progress read and
rollback when change history cannot be written.
