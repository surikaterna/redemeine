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

A selector is a pure synchronous function of the event. Return a target document ID, an array of IDs, or `null`/`undefined` for no candidates. Do not do I/O, perform side effects, or depend on mutable external state. There is no draft or context in this phase. Selection can run again on redelivery. Use well-formed Unicode identifiers. The hosted coordinator checks progress **per target and source**, not against a receipt for the whole turn. A newly eligible, uncovered target can receive a replay. Missing persisted members are terminal, not a reason to silently recreate a view.

For each joined event the hosted coordinator takes the sorted unique union of staged saved members and candidates. An overlap runs once per **committed application**, not once across optimistic retries. A candidate is not automatically saved. `subscribeTo`/`unsubscribeFrom` affect only the current target's edge; the last explicit operation wins. Selecting or attaching B does not remove A. Later events in the same commit see earlier explicit changes, but cannot retroactively change an earlier event's recipients.

For a missing candidate-only target, the handler and `afterEach` run against `initialState(id)`. Listing the ID does not create it. The handler can create a document through a meaningful state change on its first visit, without subscribing it. It can also explicitly subscribe the target without changing state; if that intent is not canceled during the visit, the initial document is written so the edge has a target. Returning without either, including a veto, creates no placeholder or document transition. The runtime has no domain-specific rule about which other event must create the view first. An existing candidate uses the ordinary handler/no-op transition semantics. Handlers and hooks must be synchronous and deterministic. Use the [hosted service](./architecture/greenfield-projection-service.md) and its [registration and replay contract](./architecture/greenfield-projection-contract.md). Hosted registration does not support `none` or raw reverse streams. There is no indexed coordinator or per-definition `storeBindings` execution path.

## Standalone Mongo store startup

The following details apply only to standalone source-commit store ports, not hosted startup or dispatch. See [accepted baseline limitations](./architecture/projection-accepted-baseline-cutover.md).

Bind `createMongoJoinedSourceCommitStore({ scope, ...resources })` or `createInMemoryJoinedSourceCommitStore(scope)` to one projection name and generation. Include `joinSeedVersion: 1` in `scope` for registered typed initializers. Both return a `store` implementing `JoinedSourceCommitStorePort` for standalone snapshots and witnessed writes. Neither is a Greenfield coordinator input. For hosted Mongo execution use `MongoGreenfieldProjectionStore`.

Keep `initialize`, Mongo handles and credentials in the host. Neither standalone port provides generic load/save/delete, batch writes, checkpoint access, or a link writer. The old Mongo constructor rejects joined configuration even in JavaScript. This is a namespace ownership boundary, not protection against someone with the raw Mongo credentials; never point a legacy writer or operator tool at these live resources.

Pre-create the native set document and membership collections with simple (binary) collation. The transport checks their options before admission and on startup against an existing approval; the worker needs permission to inspect those collection options. Keep the approved collections in place. This requirement does not change scalar cutover or collated approval lookups.

Provision `_redemeine_join_document_fences` in each database that hosts set-v1 view collections. Reserve it for the runtime with the default unique `_id` index, no TTL or additional validators/indexes, and allow workers to update and upsert into it. It holds one row per physical view namespace. View validators, indexes and raw change streams do not need to change. Mongo wrappers must expose the physical view `collection.namespace` and `mongoClient.db` at construction so workers derive the same row.

Before using the Mongo port, await the bootstrap's `initialize()` with the credentials used for writes. It probes the actual sidecar upsert in a transaction and aborts even on success. See [MongoDB joined-fence preflight](./projection-mongo-join-fence-preflight.md) for the separate read-only deployment check.

Witnessed set writes use `mode: 'atomic-all-joined-witnessed'`. Set snapshots carry the `read-bound-original-v2` capability and a unique opaque read ID. Forward the unchanged request **and the exact snapshot object** back to the same store instance, even on the fallback path. The joined port rejects nonwitnessed writes, missing/wrong-store/wrong-scope evidence and unregistered seed writes before I/O. An OCC retry starts from a new read. Unversioned view rows and revision-zero membership rows are not adopted. Direct and scalar turns still use `atomic-all` on a separate adapter.

Run `pnpm run test:projection-real-stack` for real Mongo admission, membership fences, rollback and seed storage checks. This does not execute indexed handlers or repair gaps.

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
consumer's `joinSeedReaders`. Keep kind, name, generation and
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
closed. A failed read ends this attempt; there is no indexed failure cache,
receipt override or confirmation pass. Caught invalid membership edits still
fail the visit. Initializers run in surviving attachment order.

Provider I/O runs after the snapshot read, outside the draft and transaction,
while the definition reservation remains held. A turn has one five-second
deadline, at most 64 reads, 1 MiB per state and 8 MiB total. After a successful
read the coordinator reobserves and replans; only detached inputs survive.
Write only to the draft. The turn reuses successful seed inputs;
if an uncommitted turn is delivered again it can read a newer value. It
atomically persists the winning target changes,
membership and provenance, source progress, and configured change history.
Recorded history identifies the actual trigger and applied provenance without
re-reading today's seed.

### Store write ownership

For the standalone source-commit ports, handlers and
hooks write only through the draft; they must not retain and mutate values
installed in it. Transparent wrappers should forward the original request
and snapshot to preserve native prepared execution. Raw callers must not mutate the submitted request, snapshot, or reachable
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
of caller-owned values. The prepared store path does not deep-copy or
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
for in-memory seed history and metadata checks. With `REDEMEINE_MONGO_URI`
the suite also exercises receipt decoding and transactional rollback on Mongo.
