# Run a greenfield Rabbit/Mongo projection service

The retired indexed Rabbit worker is not a fallback. This service does not check an indexed registry,
accepted boundary B or contiguous coverage before dispatch or ACK. It does not compare payloads
with source history, redispatch pre-B `none` events or confirm durable delayed retries. There is
no automatic tail or reconnect gap repair. Target-local replay cannot repair an overtaken gap;
see [owner lifecycle and proof](#owner-lifecycle-and-proof) before restarting.

This is the clean-deployment path from PR #183 (`redemeine-50t2`). It does **not** use the accepted-baseline runbook, migration, bootstrap metadata, cutover/approval tools, scalar links, source polling, a presence sidecar, or multiple worker nodes. See the [contract](greenfield-projection-contract.md) and [acceptance vectors](greenfield-projection-vectors.md).

## Provision and start

1. Provide **one Linux host**, one [dedicated classic ingress queue](#provision-rabbit-ingress) and one Mongo replica set database reserved for this deployment. Allow only authorized persist-before-publish producers. They must publish the original ordered complete Tapeworm commits for the configured partition with `messageId` matching the commit ID. Nothing connects to the source during startup or ordinary delivery.
2. Provide an absolute, **permanent local owner directory** on a filesystem that supports exclusive file creation and durable file and directory `fsync`. Provision it once, restrict it to the service identity (`0700`), and give all launches for the entire database and its queues/namespaces the same directory. No temporary or ephemeral volume, NFS, shared cluster mount, backup rollback, path replacement, automatic cleanup or lock recovery. The host must enforce a single service identity/configuration for the reserved namespaces. DB and broker permissions must exclude concurrent raw or alternative writers/consumers. The file gate cannot see another host, a different configured directory, a bypassing process or an operator rewriting the filesystem. The driver uses its configured replica set normally; a Mongo replica set is not a multi-worker deployment.
3. Use a clean database/namespace and immutable registry per deployment. View collections are exclusive; `engine` stores tagged membership and optional target-local cursors, and optionally configure a separate `changes` history collection. Existing collections of the correct schema survive **clean** host stop/start. The service does not check or create collections on startup, bind a producer exchange, verify permissions by writing, or attest to previous namespace contents. Do not mount a legacy database or reuse a prior owner's namespace with a new directory.
4. Put the replica-set name explicitly in `mongoUri` (for example `mongodb://db1:27017,db2:27017,db3:27017/?replicaSet=orders`) and make the advertised members reachable so the driver can discover the current primary. Do not use `directConnection=true`, `loadBalanced=true`, a standalone, a mongos, or an endpoint that hides replica-set discovery. Unsupported URI options are rejected before Rabbit admission, even for direct-only definitions. This matters for no-write decisions too: in direct-connection mode the Node driver would send `primaryPreferred` even for a `primary` read. With supported discovery, the driver selects the new primary after an election; the service adds no per-delivery topology probe.

For an unattended executable with signals, deadlines and local health, use the [compiled application runner](greenfield-projection-runner.md). The private service entry point composes the owner, Rabbit, coordinator and Mongo; a custom host supplies definitions and starts it:

```typescript
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';

const service = await openGreenfieldProjectionService<[{ count: number }]>({
  ownerDirectory: '/var/lib/order-projections/owner',
  rabbitUrl: process.env.RABBIT_URL!,
  mongoUri: process.env.MONGO_URL!,
  queue: 'orders.projections.v1',
  partitionId: 'orders',
  database: 'order_projections_v1',
  deadLetterExchange: 'orders.projections.dlx',
  deadLetterRoutingKey: 'orders.projections.dead',
  maxMessageBytes: 64 * 1024,
  definitions: [{
    generation: 'v1',
    viewCollection: 'orders',
    definition: {
      name: 'orderSummary',
      initialState: () => ({ count: 0 }),
      identity: (event) => event.aggregateId,
      subscriptions: [],
      deduplication: { strategy: 'in_document' },
      fromStream: {
        aggregate: { aggregateType: 'Order' },
        handlers: { placed: (state) => { state.count++; } }
      }
    }
  }],
  observePause: ({ kind }) => { console.error('Projection admission paused:', kind); },
  observeRabbitLoss: (event) => { console.error('Projection Rabbit session lost:', event); }
});
if (service.paused) {
  // An unattended launcher must return the pause cleanly, not exit with a held epoch.
  await service.shutdown();
} else {
  await service.start();
}
```

Attach joined bindings to the definition itself and choose `own_record` if separate target markers are desired. Add `projectionChanges: 'changes'` to the registration to record per-application state patches. The service derives whether the definition has **any** joined binding (including bindings used only for edits). It doesn't take an operator flag that can accidentally bypass membership storage. Use dedicated credentials and route operational alerts for pauses and consumer cancellation; observers are telemetry and must not mutate engine state.

## Provision Rabbit ingress

Use a **durable, nonexclusive, non-auto-delete classic queue**, with neither message priorities (`x-max-priority`) nor Single Active Consumer (`x-single-active-consumer`). Configure the dead-letter queue/binding separately. Service startup declares the DLX and asserts `x-queue-type=classic` and the queue's other properties before opening an **exclusive `basic.consume`**, with manual ACK and prefetch one. This is consumer exclusivity, not queue exclusivity. Do not configure TTL, expiry, drop/overflow or other arguments/policies that can discard or reorder ingress. Isolate consumer and publisher permissions: no standby, other consumer, `basic.get`, purge, or topology changes while the deployment owns the ingress.

**Required broker-side guard:** RabbitMQ quorum queues ignore consumer exclusivity. Relaxed quorum redeclaration checks can let a classic assertion succeed against an existing quorum queue with matching arguments. The AMQP declare reply does not supply the actual queue type. Set this in `rabbitmq.conf` on **every node that can accept the worker's AMQP connection**:

```ini
quorum_queue.property_equivalence.relaxed_checks_on_redeclaration = false
```

Make the operator's deployment/rollout gate run the following against each serving node after applying config (and on broker changes); do not enable worker ingress if verification fails or cannot be run:

```sh
bash scripts/check-greenfield-rabbit-provisioning.sh rabbitmqctl --quiet --node rabbit@node
```

The check reads the live Rabbit application setting and exits nonzero unless strict equivalence is in force. It runs with broker operator credentials, **not** from the projection process. Do not grant the service management or Erlang CLI access. On shared or managed brokers where this setting cannot be enforced and verified on every ingress endpoint, do not deploy this worker. Redeclaration does not convert an existing queue. If an earlier preview used an incompatible queue, stop and coordinate producer/queue cutover without losing any accepted ordered commits; do not delete or purge live ingress to make startup pass.

For the downstream [#188](https://github.com/surikaterna/redemeine/pull/188) rollout, make both the dedicated classic topology and the per-node strict-equivalence check prerequisites to enabling its projection worker. Preserve its permanent owner directory and existing mutation interlock; the broker consumer fence is not a replacement for them.

### Delivery limits and settlement

**MongoDB view capacity:** Keep headroom below 16 MiB for all retained fields and
inline markers. A small update can still overflow the stored row. Invalid outgoing
payloads fail locally before mutation; a definite size rejection in a transaction
body aborts all its writes. Both are terminal: the worker pauses and attempts a
non-requeue NACK to the DLX. An uncertain commit is different: retry only that
original commit while its session survives.

An exception from a direct update is **unresolved**, including MongoDB error 17419
on the first attempt. This includes an unchanged join with one existing recipient,
inline progress, no history and no membership edit. The driver may conceal earlier
attempts. Do not ACK, dead-letter, switch to a full write, automatically replay or
release the owner. Stop admission and preserve the active owner evidence. A subsequent
read cannot resolve the statement. If its outcome and inability to publish later
cannot be independently established, rebuild in isolated namespaces from authoritative
history before cutover; do not clear the old owner file to restart.

**Production credit is fixed at one.** Set `maxMessageBytes` for the largest accepted complete commit. It is checked on the admitted body before decoding, not a broker or process memory limit. A body over that application limit, malformed input or a partition mismatch gets one individual `nack` without requeue to the configured DLX, without dispatch. Set and verify the actual broker message ceiling separately.

Only the raw FIFO head is decoded and dispatched. `maxAttempts` counts total attempts per commit (default one); `retryBackoffMs` defaults to zero. Safe retries hold the head. Success calls individual ACK on the original channel after all definitions drain and succeed. Terminal processing pauses and attempts an individual non-requeue NACK; retry exhaustion and unresolved processing pause without settlement. A failed settlement is never attempted twice; check `observeSettlement` and `service.paused` (an existing terminal pause takes precedence). A successful call is not broker confirmation.

**Qualification only:** the source-only ingress seam is not a package export or operator setting. It tests credit 1–50 with a broker body ceiling of 1 byte–512 MiB and a raw byte budget at least credit × ceiling (safe integers). Verify the broker enforces the assumed ceiling. Production uses 512 MiB for both internal raw limits, not as a recommended message size. The FIFO counts the admitted head through settlement, plus waiting bodies; `observeDeliveryTiming` reports session peaks in body bytes and count, not decoded memory or RSS. Exceeding credit, body ceiling or budget seals admission with `settlement_uncertain`, not an application-size reject. Stop and close the channel, verify limits and account for unsettled deliveries before resuming. Extra credit never authorizes concurrent dispatch.

## Choose definition execution

Leave `definitionWidth` unset or set it to `1` for serial execution. Set `definitionWidth: 2` on `openGreenfieldProjectionService` only if readers can tolerate **either sibling becoming visible alone**, including when the earlier registration fails. This affects definitions within one live or recovered commit, not Rabbit credit. For example, two adjacent direct inline definitions with distinct names, exclusive views, no readers and no shared history can overlap. Two `own_record` definitions cannot. See the [pairing and reservation rules](greenfield-projection-contract.md#admission-and-definition-execution). Keep callbacks deterministic and free of external effects; registration checks cannot detect hidden dependencies. Replay rechecks all definitions and skips covered targets, not whole siblings.

## Configure joins and readers

Use `.join()` to handle the subscribed targets; `.joinRight()` adds selector candidates for that binding's events. Plain, selector-enabled and typed-seeded joins can coexist. An initializer needs no selector. Every binding uses a set: a handler can attach or detach its current view, never evict a different view. For example, when sailing `A` moves to another Vessel, detach `A` from its previous Vessel and attach `A` to its new one; sailing `B` keeps its own subscription.

Earlier greenfield previews gave selector-free, unseeded bindings singleton replacement and slot clearing. Those behaviors are gone. Review any handlers relying on eviction or clearing another target. To implement a reassignment between documents, author an event that reaches the old member and the new candidate; each edits its own membership. Fanout can now grow on plain joins too, subject to the same set limits. Stored row format is unchanged, but restarting does not recover edges previously evicted under preview semantics. Where exact new routing from historical events is required, validate a fresh generation built from authoritative history before enabling live delivery. This does not change the indexed service.

Use the existing typed `joinInitializer(Aggregate, { from: 'snapshot' })` or `joinInitializer(Aggregate, { from: 'projection', projection: NamedView })` with `.onJoinInitialize()` and `context.subscribeTo(binding, aggregateId)`. Bind one `bindJoinSeedReader(binding, { seedGeneration, policy, readOne })` from `@redemeine/projection-worker-core` per declared token and supply the readers in that definition's registration as `joinSeedReaders`. Both `in_document` and `own_record` put progress at the target. An ordinary `subscribeTo(Aggregate, id)` remains forward-only.

Configure each reader with credentials for the exact producer snapshot or named view namespace. Return portable state and its provenance together. For `proven`, the reader must establish the aggregate instance's source UUID and inclusive source **commit** sequence from the same observation as state. A timestamp, view revision, or checkpoint is not that proof. Use a separate producer-side coherent session if the two are split. `bestEffort` explicitly reports unknown coverage and suppresses no event delta. Change the consumer generation if seed producer identity or coverage policy changes. This is first-attach initialization, not provider discovery or a catch-up guarantee.

The initializer's `context.event` is the same immutable triggering event seen by the handler. Lean Rabbit owns freshly parsed event data. An offline recovery reader transfers its returned range and all nested event data to the lean worker; it must not mutate any returned object or mutable alias after handoff. The worker validates the complete interval before dispatch and freezes transferred data in place; aliases can remain shared across commits. Both recovery and seed-enabled indexed ingestion expect a controlled producer of plain JSON: record fields and dense built-in array elements are data, including from another realm. Custom array subclasses/prototypes, accessors and JavaScript host objects are not supported. The former recovery clone could strip a subclass's prototype; zero-copy handoff deliberately rejects it rather than expose inherited behavior or rewrite the supplied object. Callback state edits still go through the draft. This transfer does not apply to seed-state providers or to a caller's projection configuration.

## Owner lifecycle and proof

`openGreenfieldProjectionService()` validates registration without network I/O. It rejects `definitions: []` before constructing clients or opening the owner directory; a registered deployment can still ACK a valid commit that routes to no targets, without Mongo or source I/O. The service exclusively creates `projection-owner.active` in the configured directory and syncs the marker and directory **before** allowing either client to connect. A preexisting active marker refuses admission even if `projection-owner.paused` also exists. These files are not PIDs, leases, fencing tokens, or per-message journals. There is no force-unlock API. `start()` opens one Rabbit connection/channel only when unpaused; Mongo connects lazily on the first command. The host has no raw Mongo/store/dispatch handle or arbitrary mutation/admin callback.

- **Clean stop or peer loss:** Once the Rabbit connection is acquired, an unexpected channel or connection close stops admission and emits `observeRabbitLoss({ kind: 'rabbit_lost' })` once per session, including during channel setup, while idle, or while draining before a local close. This is separate from consumer cancellation, processing pauses, and delivery settlement. A failed connection attempt rejects `start()`; a close initiated by the service does not emit a loss event for that close. Stop, consumer cancellation (`onConsumerCancelled`), pause or session loss seals admission and drops waiting raw references without settling them. Call `stop()` to drain the admitted head (including both siblings), close the old Rabbit session for requeue and retain Mongo sessions and the epoch. Do not reconnect from the observer or have a supervisor reconnect automatically. After an explicit operator decision, call `stop()` to finish cleaning up the previous session, then `start()` if the owner is unpaused. `resumeDelivery()` clears only a definitive safe retry exhaustion or broker settlement uncertainty after `stop()`; an ACK call is not a broker confirmation and redelivery can occur. Target-local replay applies if still needed. It cannot clear a processing uncertainty or terminal pause.
- **Known gap or terminal processing failure:** Record the required source and interval independently (for a terminal delivery, preserve the rejected notification and DLX evidence). Supply a complete-commit range reader for the configured partition. `recover({ sourceId, afterSequence, throughSequence, maxCommits, maxBytes })` drains Rabbit, validates the entire interval, and applies it offline with no ACK. Invalid ranges produce no recovery writes. Once application begins, earlier commits or one sibling may persist on failure. The owner stays paused; resolve any uncertainty first, then retry the complete requested interval. Once all required intervals are applied and continuity is established, explicitly call `resumeRecovered()` and then `start()`; notifications still go through normal replay/dedupe/ACK. Never backfill an overtaken gap by lowering markers.
- **Peer loss during Rabbit teardown:** Terminal driver close can finish **local** cleanup without proving the broker received `channel.close` or requeued the delivery. If the broker still has the old classic consumer, a new `start()` (under the same owner or a clean successor) is refused at `basic.consume`. The failed session is closed; it does not wait in standby or retry automatically. Wait for Rabbit to tear down the old channel and requeue its unacked delivery, then explicitly retry. Drain and close the channel directly; cancelling a consumer alone is not a requeue barrier. Neither broker outcome establishes the result of a Mongo mutation.
- **Stalled recovery read:** `recoveryReadTimeoutMs` bounds the asynchronous read-only fetch (default 30 seconds). `stop()` and `shutdown()` cancel the service's wait without waiting for the deadline, reject the interrupted recovery, and leave the interval paused for an explicit retry. The service discards any eventual result or rejection; it does not abort I/O inside the reader. Supply a strictly read-only reader and set its own I/O deadlines. Once recovery starts applying the interval, stop and shutdown wait for the outcome: the read deadline does not bound writes or allow an uncertain epoch to be released.
- **Failure while draining for recovery:** Both the service and standalone worker record the offline obligation before draining. A newly failed live turn rejects that request before any history read. Its pause and reason take precedence, even if a terminal NACK throws. Do not retry settlement. Resolve an uncertain mutation only with original commit proof. For retry exhaustion or settlement uncertainty, use `resumeDelivery()` after addressing the failure. With `recoveryRequired`, either action reveals a recovery pause, **not** permission to consume. For a terminal pause, explicitly request recovery again. Stop does not erase the obligation.
- **Incomplete definitions:** Proof covers only issued mutations. If uncertainty skipped a serial tail or arose in a parallel batch, `start()` after proof still permits normal redelivery unless recovery was already armed. Until the exact stream, sequence and commit ID complete, a different broker head pauses without settlement and any recovery omitting that identity fails before dispatch. Stop, failed attempts and clean handoff preserve the constraint. Committed definitions deduplicate replay. A final serial definition with no remaining work needs only proof.
- **Interrupted interval:** If application fails with a required head or uncertainty leaves incomplete definitions, retain the original head and repeat the entire validated interval after any necessary proof. `paused.retryInterval` records the first and last sequence and a digest of every ordered stream/sequence/commit identity, not event bodies. Shorter, extended or substituted ranges fail before dispatch. Standalone handoff must preserve `retryInterval` alongside `retryHead`. The hosted `v2` recovery marker fits in the same 128 bytes; old owners cannot read it. Finish recovery before downgrading. Keep the external interval record and source data available.
- **Exhausted retry during drain:** The first successful recovery interval must include the exact live stream ID, commit sequence and commit ID. A later-only interval, another stream or a substituted commit fails before any application. In the two-slot qualification window, if both deliveries exhaust, the earlier FIFO delivery is required regardless of completion order. Failed application or resolution retains the constraint. After success, apply any other required intervals and confirm continuity with `resumeRecovered()` before `start()`. Standalone `resume` likewise cannot confirm an incomplete recovery. On standalone handoff, pass the combined pause including `recoveryRequired: true` and its `retryHead` identity, not just the kind. The worker validates and snapshots it before awaiting ownership confirmation.
- **Clean-paused handoff:** `await service.shutdown()` on SIGTERM. It waits for the admitted turn and owner controls, closes Rabbit, and requires the Mongo store to confirm it has no pending mutation and close. A definitive `recovery`, `terminal`, `retry_exhausted` or broker `settlement_uncertain` pause is synced to `projection-owner.paused` **before** releasing the active file. A successor starts offline. For retry exhaustion or broker settlement use `resumeDelivery()` after addressing the reason, then inspect `paused` before starting. For recovery or terminal use `recover` followed by `resumeRecovered()` as above. A bounded `v3` marker preserves pending redelivery even when `paused` is absent. Standalone owners must transfer `{ kind: 'redelivery', retryHead: worker.pendingRedelivery }` with `paused` set to the pause kind if present, unless `recoveryRequired` takes precedence. Existing records remain readable; invalid records fail closed. Complete redelivery before downgrading. Keep intervals and operator decisions externally.

### Unknown outcome or lost identity

1. **Keep the old owner and evidence if possible.** Stop admission with `stop()`, not `shutdown()`. Preserve Mongo sessions and broker/DLX and database evidence. Offline, call `resolvePendingCommit()` for an `unresolved` pause. It attempts every pending original transaction commit using its own surviving `lsid` and `txnNumber`, never a body or direct statement. One majority acknowledgement is insufficient if another outcome remains unknown. Partial proof leaves admission, recovery and owner release blocked; another call retries only remaining transaction commits. If all pending outcomes are proven committed, explicitly `start()` for normal redelivery, or, for interrupted recovery, repeat `recover()` offline and confirm continuity with `resumeRecovered()` before `start()`.
2. **If proof cannot be established, leave the original deployment offline.** An exhausted direct retry, lost session, unclean exit or failed handoff can leave `projection-owner.active`. Exit status, closing clients, majority absence or visibility of a marker/history, and Rabbit requeue are not proof. Escalate to the database/platform owner with the namespace and original operation identity/evidence if available. A separately reviewed procedure would need to establish definitive majority commit or definitive nonapplication and rule out late publication across failovers. This service supplies no same-generation restart after losing that proof path. Do not edit the epoch files or replace the owner volume.
3. **If reuse cannot be proven, rebuild in isolation.** Retire the affected consumer and stop routing new work to its queue. Leave the old database and epoch untouched. Provision a separate database with credentials constrained to it, a fresh generation, separate Rabbit queue and permanent owner directory. Capture a source boundary from authoritative ordered complete history, not from projection markers. Coordinate producers or buffer the later ordered notifications durably so nothing falls between history and live delivery. Apply history from its beginning through the boundary in validated bounded intervals while live consumption is off. Verify continuity and enqueue only the later authorized notifications before `resumeRecovered()` and `start()`. The old operation must have no access to the new namespaces. This rebuilds fresh state; it does not reuse or unlock the old deployment.

## External I/O

The hosted runner owns fresh view and engine collections, including across clean
restarts. It admits decoded state written by that runtime without recursively
sealing it again. Callbacks must only edit their synchronous draft or staged
context; the draft's backing state and freezing are not part of the application
contract. Initial state and newly supplied operands still undergo portable state
checks. Do not populate hosted collections by raw writes, import, or legacy
cutover. The standalone adapters remain checked.

Startup performs local epoch open/exclusive create, marker/directory sync, and one lookup for an inherited pause. Rabbit handshake, DLX/queue declarations, prefetch and consume run only on `start()`; **no Mongo network activity** until a delivery or explicit recovery reaches the store. A warm successful delivery performs the Mongo commands required by its plan and one Rabbit `basic.ack`; no owner-file I/O and no source, transport metadata, approvals, or standalone progress writes. A first effective typed attach may read its bound producer and re-observe consumer state before writing. There is no routine seed lookup. Only explicit recovery calls the optional complete-commit range reader. Driver hello/authentication/heartbeats and broker heartbeats are connection-level I/O; TLS and hostname/SRV may add trust-file or DNS I/O. An unpaused owner without an inherited pause performs the same clean shutdown I/O as before. Handoffs that write, change or remove a pause do local I/O only during shutdown.

Joined turns and direct turns with separate progress markers use sequential primary majority reads on the turn's own session, including separate progress markers and membership/presence reads discovered by reducers. This assumes the owner exclusion in the provisioning steps: another writer could invalidate the cross-read decision even if each read were individually majority-committed. On the first such turn in each new epoch (including offline recovery as the first turn), a bounded primary linearizable point read on a reserved engine key supplies the causal floor for the owner. It adds one cold command, no engine row, and no new permission or startup probe. The barrier can require internal Mongo replication work. If the floor or any decision read fails, the definition does not write or ACK.

At either definition width, each joined observation uses the epoch floor and the greatest completed owner operation time available on entry. This includes fresh observations after a seed reader returns. Only completed times cross contexts, never active sessions. Rabbit reconnect, Mongo election and recovery within one epoch retain this continuity. A clean successor re-establishes the floor; an unclean epoch remains fail-stopped and cannot use the barrier as write proof.

Run the [real-stack qualification](greenfield-projection-qualification.md) and [joined causal-read comparison](greenfield-joined-causal-qualification.md) before relying on these guarantees.
