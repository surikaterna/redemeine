# MongoDB projection runtime store

## Greenfield service

Use `MongoGreenfieldProjectionStore` with `createGreenfieldProjectionCommitCoordinator`.
Supply a retryable-writes-enabled MongoClient (without automatic BSON encryption) connected to a MongoDB 6 or 8 replica set,
one database name and a registration per projection/generation. Match `changesCollection`
to the coordinator's `projectionChanges` setting. Set `directOnly: true` **only** for
definitions with no joined aggregate bindings. A primary handler on a joined definition
can discover a membership edit while reducing an event; all reads in that decision
must observe coherent state. No startup collection command is needed; do
not call the older store's initialization API for this path.

Use fresh collections with simple default collation and ordinary unique `_id` indexes.
Each generation has an exclusive view collection: `_id` is the target ID, `state` is the
portable JSON value, and `revision`, `incarnation`, and (inline only) `sourceProgress` are
separate metadata. A shared `engine` collection holds `kind: 'members'` and `kind: 'cursor'`
rows with namespaced tuple IDs; own-record progress is **per target and source**, not a
source checkpoint. A configured `changes` collection holds immutable per-application
receipts; there are no receipt reads on admission, replay, or resolution. Provision
namespace permissions out of band. Do not mix these collections with legacy stores
or add TTL/index policies that discard markers and history.

The adapter reads ordinary decoded rows. Updates require the exact version object from
a successful snapshot, scoped to the namespace, target and inline marker. Authenticated
edits against the same observed state can become narrow modifiers; unsafe paths or
unproved edits use the complete `state` before sending. Nested keys with dots or dollar
signs are literal data. BSON-specific types, negative zero and other nonportable state
are not supported with recording either on or off. The adapter checks operand nesting
at the destination (100 container levels including the root). MongoDB enforces the
16 MiB final size of an updated view, including retained fields and inline markers.
There is no retained raw row, local final-size estimate or confirmation read.

The Node driver's collection bulk API also rejects a BSON item at or above 16 MiB, even
when the resulting stored row fits. The adapter sizes each actual update, replacement,
delete statement and bulk insert row separately; the driver batches the items. The
single update and receipt insert use MongoDB's larger write-command BSON envelope and
account for fixed wire metadata. Invalid outgoing payloads are terminal before mutation.
An oversized transaction-body update is terminal and aborts the entire write transaction,
including any earlier bulk items. A direct update exception, **even a first-attempt
size rejection**, is unresolved. A final driver error can hide earlier retry attempts.
Never resubmit a different update after send. See the [owner runbook](../../docs/architecture/greenfield-projection-service.md#delivery-limits-and-settlement).

One exclusive owner must serialize Rabbit deliveries, recovery, administration and
shutdown. Keep the same store and causal sessions while it owns the namespaces.
At definition width two, only a physically independent direct definition may
overlap a joined turn. Neither sibling may use seed readers. Each context advances
its own session to the greatest completed owner operation time on entry, and
publishes its time on exit. Neither touches the other context's active session.
`resolvePendingCommit()` can retry only the original transaction commit when the
session survives; `committed` is durable resolution and `idle` is not evidence about
a prior owner. The driver's bounded retryable
`updateOne` retains the original statement identity while it runs, but the public
driver API does not expose that identity for retry after the call fails. The store
latches `unresolved` on exhausted direct retries or uncertain errors and will not
replay, resolve based on a later read, or close while the mutation is unresolved.
After process/client loss the host must preserve the pause and independently prove
the old operation's durable outcome and inability to publish again before allowing
another owner. Neither a new store nor broker redelivery provides that evidence.

The ordinary constructor retains snapshot transactions for multi-command reads.
`MongoGreenfieldProjectionStore.forExclusiveSerializedOwner` is the hosted composition's
explicit contract, not a tuning option: the caller must exclude all side writers for the
namespace set and serialize conflicting turns, recovery and handoffs, including awaiting
any membership callback reads. The factory requires a named replica set with member
discovery (set `replicaSet` on the client; do not enable `directConnection` or
`loadBalanced`). With `directConnection=true`, the Node driver sends `primaryPreferred`
even for a `primary` read, allowing a demoted primary to serve a decision. A majority
read on that secondary is not sufficient for the hosted primary-only ACK contract,
including on duplicates or empty routes. Invalid client options fail before admission,
without a network probe. In this composition the first joined turn or direct turn
with `own_record` progress in each new store epoch uses a bounded primary linearizable
`_id` read on a reserved engine key to seed the owner's causal operation time.
The barrier is not used as engine data,
does not create collections and is not run at startup. Joined routing, views, separate
cursors, dynamic membership reads, and presence checks then use sequential primary
majority reads on the turn's own causal session. The epoch floor is shared by
both contexts and applied by whichever performs a joined observation, including
fresh observations after detached seed reads. Without interleaving namespace
writes and with a causal floor after prior owner writes, these reads give a coherent
decision without a read transaction. No data read, including the barrier, can resolve
a pending mutation. Write transactions and direct inline reads are unchanged.

Run the real replica-set gate with Docker (three free loopback ports starting at
`REDEMEINE_MONGO_PORT`, default `27134`):

```shell
pnpm exec turbo run build --filter=@redemeine/projection-runtime-store-mongodb --filter=@redemeine/projection-worker-core
REDEMEINE_MONGO_MAJOR=6 pnpm --filter @redemeine/projection-runtime-store-mongodb run test:greenfield-mongo
REDEMEINE_MONGO_MAJOR=8 pnpm --filter @redemeine/projection-runtime-store-mongodb run test:greenfield-mongo
```

For the rollback vector the test replica set disables primary catch-up and chained
replication. The harness stops both followers from fetching the original attempt,
observes local-only state, and elects a follower before permitting replication.
It requires the old primary's rollback ID to change before the test replays.

In the small existing-view vectors below, `V`, `E`, and `C` are the physical view,
`engine`, and optional `changes` collections in the projection database. `commit`
is `admin.commitTransaction` with majority write concern. This table is for the raw
constructor: its joined read commit is a **read-only** transaction, including on
no-work. With the exclusive factory, subtract that read commit from each warm joined
row (5/6/6/7 for sailing and 1 for an empty route); add one epoch barrier before
reads on the first joined turn. Neither path adds a write confirmation read.

| Vector | Inline, off | Inline, on | Own record, off | Own record, on |
|---|---|---|---|---|
| Startup registration | 0 | 0 | 0 | 0 |
| Direct, fresh | `V.find`, `V.update` (2) | `V.find`, `V.update`, `C.insert`, commit (4) | `V.find`, `E.find`, commit, `V.update`, `E.update`, commit (6) | same + `C.insert` before write commit (7) |
| Direct, replay | `V.find` (1) | `V.find` (1) | `V.find`, `E.find`, commit (3) | same (3) |
| Sailing A/B → A/C (or reverse) | `E.find`, `V.find`, commit, `V.update`, `E.update`, commit (6) | same + `C.insert` before write commit (7) | inline/off + second `E.find` for cursors before read commit (7) | same + `C.insert` before write commit (8) |
| Sailing replay; no new recipient | `E.find`, `V.find`, commit (3) | same (3) | `E.find`, `V.find`, `E.find`, commit (4) | same (4) |
| Empty routed join | `E.find`, commit (2) | same (2) | same (2) | same (2) |

The Sailing update batches contain three view items and one changed membership
item, with three additional engine cursor items for own-record progress. Changed
recipient replay has the same command trace, with one view and, if separate, one
cursor item; recording appends one receipt in either case. A cleared membership uses
`E.delete`, separately batched from engine replacements. Optional lazy membership
edits may add one batched `E.find` and one `_id`-only `V.find` for unseen members
inside the same decision. Larger result sets and write batches may require
driver `getMore` or wire batching; the direct point read specifies a single batch.
These are store/dispatch gates, not Rabbit-to-ACK latency or throughput measurements.

## Legacy commit-native store

Commit-native projection writes require a transaction-capable MongoDB replica set or sharded deployment. Call
`initializeProjectionSourceCommitStore()` during startup. Initialization creates and verifies the unique, non-TTL
own-record progress index and proves that snapshot/majority transactions are available; startup fails closed otherwise.

For standalone set-v1 use `createMongoJoinedSourceCommitStore({ scope, ...resources })` instead. Await `initialize()`
before using its `store`. This is not a Greenfield coordinator input; use `MongoGreenfieldProjectionStore` for hosted
execution. The standalone port accepts only scoped snapshots and
witnessed definition turns; it has no legacy save, delete, cursor, or batch methods. Start from dedicated empty namespaces
and apply complete source commits, not imported view rows. See [native join membership sets](../../docs/projection-join-memberships.md).

## Source progress strategies

- `in_document` stores the complete UUID22-to-commit-sequence map beside each target's user state. Reads remain `_id`
  point reads and user state returned to reducers never contains this metadata. Use this strategy only when both user
  state and per-target source cardinality are operationally bounded with margin below MongoDB's physical BSON limit.
  Deleting and recreating a target deletes its inline marker history, so a later redelivery can apply again.
- `own_record` stores one scalar sequence per projection name, generation, and source stream. Prefer it for unbounded
  source fan-in. Target deletion does not delete this record, and the record suppresses redelivery rather than rebuilding
  deleted target state. It does not make oversized user state valid.
- `none` performs no projection dedupe collection reads or writes and can reapply effects after an ambiguous outcome.

`warnAtSourceCount` and `warnAtMetadataBytes` are observational only. Byte warnings use BSON serialization of the
actual stored document, including store-owned metadata. Warning thresholds and callback failures never reject, spill,
evict, downgrade, or otherwise change a commit. Warnings are rate-limited per projection generation, target, and kind.

There is no automatic spill, backing progress collection, placement state, or progress scan. A known physical
document-capacity failure is returned as terminal and nonretryable, and the transaction rolls back every target, link,
and progress write. No universal safe byte ceiling is promised because BSON overhead and server/driver behavior vary.
