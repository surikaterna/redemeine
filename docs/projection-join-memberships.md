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

`own_record` is recommended; a proven replay does not apply the turn to a new recipient set after membership drift. With `none`, each delivery is a new application and routes against current membership. Joined `in_document` is unsupported. The legacy daemon, processor and single-document testing fixture do not support this mode. Use the registered native coordinator with a capable store. There is no distributed selector execution or new transport payload.

The public `@redemeine/projection` builder result can be passed directly as the entry's `definition` in `createProjectionCommitCoordinator({ definitions, ... })`. If annotating inputs, use `ProjectionCommitRegistryInput` or `ProjectionCommitCoordinatorInput`; the existing full registry types still expose full runtime-core aggregate metadata.

For a fresh turn, the coordinator evaluates the event-local selectors once and batches the distinct candidates and saved targets before reducing events in order. It acquires a fresh snapshot and starts at event zero after a conflict or discovery of additional keys. In a single worker, target lanes serialize overlapping local turns; they are not distributed locks. If independent MongoDB writers interleave, candidate presence and saved membership are observed in one snapshot transaction. Atomic writes still check touched document revisions and the observed membership revisions, including empty sets. Thus a turn cannot combine a missing candidate from before a concurrent create-and-unlink with the empty membership from after it. A declined missing candidate does not create a view record just to fence the read.

A fresh uncontended joined MongoDB turn loads memberships and their candidate documents in one batched snapshot-read transaction, then writes in a separate transaction. Discovery supplies only event-derived IDs (candidates or direct identities); the store adds saved members of the requested membership keys. Local turns touching only disjoint documents and membership keys need not invalidate that discovery. An overlapping target lane, a settled write on an observed membership key, a saturated local observation, expansion, or an OCC retry can require a fresh read. A pending write on a shared membership key can also trigger a refresh if there was local lane activity during discovery. Discovery does not wait for a disjoint target lane to release; the store still fences the membership when committing. Document creations and omitted absent candidates acquire a transactional presence fence; an omitted candidate is rechecked while holding that fence. The same fence covers deletes and every possible upsert through the joined store instance. Existing-view-only writes do not acquire the presence fence. Neither the fence nor declined candidates write synthetic documents, membership rows, or projection change receipts. A custom store must attest `joinCandidateAbsenceCapability: 'atomic-absence-v1'` on its set snapshot to accept a plan that depends on an omitted candidate's absence; otherwise those plans fail closed. The original scalar/direct paths on separate stores are unchanged.

In addition to the per-event and per-row bounds below, set-mode routing is limited to 16,384 entries and 8 MiB of key bytes per discovery input (raw selector results, distinct routed targets, saved IDs, or snapshot key batches). The raw-selector budget spans all handled events in a definition's turn and charges every returned ID before deduplication, including duplicate IDs. The same work ceilings apply separately to staged subscribe/unsubscribe calls per reduction, including no-ops.

The stores apply the same ceilings to snapshot membership results and to the final scoped fence keys and target occurrences. An ID repeated in two rows counts twice; unchanged fenced rows count too. Adds and removals are accounted for in the final sets, so a canceled attach does not consume final target capacity. An oversized turn cannot commit documents, memberships, progress or a receipt. After a write conflict, the worker replans from the original event keys and candidates, without keys discovered from abandoned document state. Repeated conflicts exhaust the retry budget rather than becoming a terminal capacity error.

If expanded discovery keys or their combined membership results exceed the turn limit after routing changes, the worker can discard the accumulated keys and recompute from event zero once, even with recording off. The reset does not enlarge the snapshot or staging budgets, refund seed reads, or extend the seed deadline.

After an unknown MongoDB commit result, a recorded turn can be confirmed by its durable change receipt. With recording off and `own_record`, the store confirms a set-mode write only if a single snapshot matches the attempt's unique progress write ID, its written document revisions and write IDs, and every final membership set and revision. A rival advancing the same source sequence is not proof, even when it wrote the same membership. If the proof is missing, was superseded, or cannot be read, the result is retryable and ambiguous. With `none` and recording off there is no durable reconciliation proof.

## Forward-only Mongo cutover

Do not enable set membership on an existing scalar generation. Plain `.join()` without `.joinRight()` or `.onJoinInitialize()` continues to use existing scalar semantics and registry identities. Stop old writers, choose and document the accepted forward cutoff **B**, and bind a new queue/manifest with a new projection generation. Declare `joined: true` and `joinMembership: 'set-v1'` in its definition entry. Use isolated collections for documents, memberships, progress, receipts and transport; seed accepted documents explicitly. Pass the same dedicated membership and document namespaces to `MongoProjectionStore` and the transport's joined inventory resources. Do not configure scalar or legacy writers against those collections.

Pre-create the native set document and membership collections with simple (binary) collation, including when the approved inventory is empty. The transport checks their options before adoption and on startup against an existing adoption; the worker needs permission to inspect those collection options. Keep the approved collections in place. Case-insensitive lookalikes are not valid seed targets. This requirement does not change scalar cutover or the supported collated approval lookup.

Provision `_redemeine_join_document_fences` in each database that hosts set-v1 view collections. Reserve it for the runtime, with the default unique `_id` index, no TTL or additional validators/indexes, and allow workers to update and upsert into it. It holds one row per physical view namespace. View collection validators, indexes and raw change streams do not need to change. Mongo adapters that wrap the driver must expose the physical view `collection.namespace` and `mongoClient.db` so workers derive the same row. Stop existing writers before upgrading: all live creators and deleters of a joined view must use the upgraded, set-configured store. Raw writes, or separate scalar stores targeting the same view collection, cannot participate in its presence fence.

Before polling or consuming, await `store.initializeProjectionSourceCommitStore()` for every joined store using the worker's own Mongo credentials. For `ProjectionRabbitWorker`, await it in `initialize` alongside transport initialization. This startup check attempts the actual sidecar upsert in a transaction and aborts even on success; missing grants prevent startup without rotating a fence. Do not treat successful topology or membership inventory checks alone as proof of sidecar access.

See [MongoDB joined-fence preflight](./projection-mongo-join-fence-preflight.md) for deployment checks and troubleshooting.

Coordinator-generated set writes use `mode: 'atomic-all-joined-witnessed'`. Set snapshots advertise `joinedCommitEvidenceCapability: 'read-bound-original-v2'` and expose an opaque, unique `joinedCommitReadId` (a canonical UUID) for each successful read. The reducer captures the ID from the read it consumes, and the recipient compares it with its private record for that original snapshot. Forward the unchanged request **and the exact snapshot object** back to the same store instance, including when native capture is disabled. A missing capability stops a fresh turn before reduction; a missing, copied, foreign, or different genuine snapshot is rejected before writes. An OCC retry takes a fresh snapshot and binds a new reduction to that read. Do not translate the mode to `atomic-all`: that mode remains available for explicitly authored raw writes and is not an evidence substitute for coordinator plans. Upgrade the worker and set-store adapters together; direct and scalar turns still use `atomic-all`.

The stock `MongoProjectionStore` uses a fixed document/membership collection pair; the transport approval does not route store operations. If a multi-definition registry approves different pairs, deployment must route each `(projectionName, generation)` store operation to the exact handles approved for that definition. Do not pass a fixed-pair store and assume the ordered inventory will make it route.

The cutoff is a coverage and polling boundary, not a filter that suppresses `none` delivery effects. A genuine broker redelivery at or before **B** can still be applied with `none` if the exact source commit remains retained and the indexed reader verifies it. This does not advance post-cutover coverage. Reliably deduplicated definitions skip those deliveries; an unavailable or mismatched historical commit cannot authorize a `none` application.

At dispatch the worker presents its immutable manifest in a versioned proof, and the source-order adapter compares its contents with the authoritative queue binding before creating a coverage row. The worker also verifies the returned proof before reducing any event. A missing proof is not interpreted as legacy scalar mode. Custom source-order adapters must implement both sides of this handshake; a caller-provided manifest ID alone does not establish a match.

Prepare a complete, reviewed inventory from the stopped state. Map a known scalar link to a singleton set, a known scalar-null tombstone to `[]`, and absent rows to no entry. Never infer the inventory by letting the runtime scan or fill missing subscriptions. Group edges by source, sort target IDs, reject duplicate or ambiguous inputs, and preflight the 1,024-target and 1 MiB encoded ID-set bounds. The same bounds apply to the recipient union before handlers run and to each final membership set at the end of that event. An attach canceled in the same event is allowed at capacity; a later event cannot repair an overfull set. For reliable recorded turns, an exact receipt takes precedence over snapshot-dependent capacity errors. Without the receipt, the worker can confirm capacity from a fresh observation before a terminal settlement; unavailable proof remains retryable.

Supply one `JoinedApproval` BSON document with an inventory per joined definition, in registry order. The set inventory uses `format: 'set-v1'`, `expectedSets`, `maxLinkRows`, `maxEdges`, and `maxTargetBytes` (UTF-8 JSON bytes of the seed rows). The per-inventory 32 MiB seed-row ceiling is not an approval-document capacity promise: the entire approval, including every inventory, must fit MongoDB's 16 MiB BSON document limit. Include `knownEmpty: true` and `emptyInventoryReference` when the reviewed inventory has no edges, even if it includes tombstones. Use `joinedMembershipSeedRow` to generate revision-zero rows, and `approvalDigest` to bind the exact approval.

Seed only in the isolated collection before adoption. Before adoption, the worker verifies the full approval, exact membership and the presence of each referenced state field (explicit JSON `null` counts; missing state and tombstone/deleted documents do not). It returns only document IDs from these presence checks. After adoption, including on restart, it reads a bounded approval identity through the collection's `_id` index and compares it exactly in the worker, regardless of collation. The seed inventory is not returned or rehashed. The read can still fetch the underlying document on the server. Keep the operator-owned approval immutable and grant the worker read-only access to it: changing its payload without updating the declared digest is not supported or revalidated after adoption. Do not reset revisions, delete empty membership rows, or place TTL indexes on these resources.

There is no automatic backfill, mixed-writer compatibility, or transparent downgrade. Capacity, cutoff, resource isolation and approval completeness are operator responsibilities. The transport gate checks the approved inventory; it does not infer the old application's state.

To exercise the coordinator and cutover scenarios, start an isolated Mongo replica set with `enableTestCommands=1`, supply its URI using `REDEMEINE_MONGO_URI`, and run `pnpm --dir packages/projection-transport run test:real-join-memberships` after building the workspace packages. The suite uses a transient-read failpoint, creates and drops temporary databases, and reports fan-out command counts. `pnpm run test:projection-real-stack` runs the same suite and a real Rabbit delivery that resolves an indexed Tapeworm gap, attaches a set-mode candidate, and verifies receipts and contiguous Mongo coverage. The Mongo 6/8 qualification matrix runs both.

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
has at most one declared initializer. Use a new consuming generation and the
usual joined cutover; existing edges adopted as forward-only do not acquire
invented provenance. For example, if an approved forward-only edge already
has `booked: 40` at the accepted cutoff, keep that target state and the edge.
A live `quantityChanged(+3)` after the cutoff sees `joinSeedCoverage` as
`undefined` and increments it to 43; registering the initializer does not
reseed the edge or suppress that delta. Do not mix old and initialized writers for a generation.
This is a native coordinator feature, not supported by legacy daemons or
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
legacy first touch, or an adapter without prepared read-set support falls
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
Mongo's unproven/raw write path still uses transactional reads and existing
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
