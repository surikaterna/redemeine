# Run a greenfield Rabbit/Mongo projection service

This is the clean-deployment path from PR #183 (`redemeine-50t2`). It does **not** use the accepted-baseline runbook, migration, bootstrap metadata, cutover/approval tools, scalar links, source polling, a presence sidecar, or multiple worker nodes. See the [contract](greenfield-projection-contract.md) and [acceptance vectors](greenfield-projection-vectors.md).

## Provision and start

1. Provide **one Linux host**, one [dedicated classic ingress queue](#provision-rabbit-ingress) and one Mongo replica set database reserved for this deployment. Allow only authorized persist-before-publish producers. They must publish the original ordered complete Tapeworm commits for the configured partition with `messageId` matching the commit ID. Nothing connects to the source during startup or ordinary delivery.
2. Provide an absolute, **permanent local owner directory** on a filesystem that supports exclusive file creation and durable file and directory `fsync`. Provision it once, restrict it to the service identity (`0700`), and give all launches for the entire database and its queues/namespaces the same directory. No temporary or ephemeral volume, NFS, shared cluster mount, backup rollback, path replacement, automatic cleanup or lock recovery. The host must enforce a single service identity/configuration for the reserved namespaces. DB and broker permissions must exclude concurrent raw or alternative writers/consumers. The file gate cannot see another host, a different configured directory, a bypassing process or an operator rewriting the filesystem. The driver uses its configured replica set normally; a Mongo replica set is not a multi-worker deployment.
3. Use a clean database/namespace and immutable registry per deployment. View collections are exclusive; `engine` stores tagged membership and optional target-local cursors, and optionally configure a separate `changes` history collection. Existing collections of the correct schema survive **clean** host stop/start. The service does not check or create collections on startup, bind a producer exchange, verify permissions by writing, or attest to previous namespace contents. Do not mount a legacy database or reuse a prior owner's namespace with a new directory.

The private workspace entry point composes the owner, Rabbit, coordinator and Mongo; a host supplies definitions and starts it:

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
  observePause: (pause) => { console.error('Projection admission paused:', pause); },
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

Use `.join()` to handle the subscribed targets; `.joinRight()` adds selector candidates for that binding's events. Plain, selector-enabled and typed-seeded joins can coexist. An initializer needs no selector. Every binding uses a set: a handler can attach or detach its current view, never evict a different view. For example, when sailing `A` moves to another Vessel, detach `A` from its previous Vessel and attach `A` to its new one; sailing `B` keeps its own subscription.

Earlier greenfield previews gave selector-free, unseeded bindings singleton replacement and slot clearing. Those behaviors are gone. Review any handlers relying on eviction or clearing another target. To implement a reassignment between documents, author an event that reaches the old member and the new candidate; each edits its own membership. Fanout can now grow on plain joins too, subject to the same set limits. Stored row format is unchanged, but restarting does not recover edges previously evicted under preview semantics. Where exact new routing from historical events is required, validate a fresh generation built from authoritative history before enabling live delivery. This does not change the indexed service.

Use the existing typed `joinInitializer(Aggregate, { from: 'snapshot' })` or `joinInitializer(Aggregate, { from: 'projection', projection: NamedView })` with `.onJoinInitialize()` and `context.subscribeTo(binding, aggregateId)`. Bind one `bindJoinSeedReader(binding, { seedGeneration, policy, readOne })` from `@redemeine/projection-worker-core` per declared token and supply the readers in that definition's registration as `joinSeedReaders`. Both `in_document` and `own_record` put progress at the target. An ordinary `subscribeTo(Aggregate, id)` remains forward-only.

Configure each reader with credentials for the exact producer snapshot or named view namespace. Return portable state and its provenance together. For `proven`, the reader must establish the aggregate instance's source UUID and inclusive source **commit** sequence from the same observation as state. A timestamp, view revision, or checkpoint is not that proof. Use a separate producer-side coherent session if the two are split. `bestEffort` explicitly reports unknown coverage and suppresses no event delta. Change the consumer generation if seed producer identity or coverage policy changes. This is first-attach initialization, not provider discovery or a catch-up guarantee.

The initializer's `context.event` is the same immutable triggering event seen by the handler. Lean Rabbit owns freshly parsed event data. An offline recovery reader transfers its returned range and all nested event data to the lean worker; it must not mutate any returned object or mutable alias after handoff. The worker validates the complete interval before dispatch and freezes transferred data in place; aliases can remain shared across commits. Both recovery and seed-enabled indexed ingestion expect a controlled producer of plain JSON: record fields and dense built-in array elements are data, including from another realm. Custom array subclasses/prototypes, accessors and JavaScript host objects are not supported. The former recovery clone could strip a subclass's prototype; zero-copy handoff deliberately rejects it rather than expose inherited behavior or rewrite the supplied object. Callback state edits still go through the draft. This transfer does not apply to seed-state providers or to a caller's projection configuration.

## Owner lifecycle and proof

`openGreenfieldProjectionService()` validates registration without network I/O. It rejects `definitions: []` before constructing clients or opening the owner directory; a registered deployment can still ACK a valid commit that routes to no targets, without Mongo or source I/O. The service exclusively creates `projection-owner.active` in the configured directory and syncs the marker and directory **before** allowing either client to connect. A preexisting active marker refuses admission even if `projection-owner.paused` also exists. These files are not PIDs, leases, fencing tokens, or per-message journals. There is no force-unlock API. `start()` opens one Rabbit connection/channel only when unpaused; Mongo connects lazily on the first command. The host has no raw Mongo/store/dispatch handle or arbitrary mutation/admin callback.

- **Clean stop or peer loss:** Once the Rabbit connection is acquired, an unexpected channel or connection close stops admission and emits `observeRabbitLoss({ kind: 'rabbit_lost' })` once per session, including during channel setup, while idle, or while draining before a local close. This is separate from consumer cancellation, processing pauses, and delivery settlement. A failed connection attempt rejects `start()`; a close initiated by the service does not emit a loss event for that close. `stop()` drains and closes the old Rabbit session but keeps the Mongo session and epoch. Do not reconnect from the observer or have a supervisor reconnect automatically. After an explicit operator decision, call `stop()` to finish cleaning up the previous session, then `start()` if the owner is unpaused. `resumeDelivery()` clears only a definitive safe retry exhaustion or broker settlement uncertainty after `stop()`; an ACK call is not a broker confirmation and redelivery can occur. Target-local replay applies if still needed. It cannot clear a processing uncertainty or terminal pause.
- **Known gap or terminal processing failure:** Record the required source and interval independently (for a terminal delivery, preserve the rejected notification and DLX evidence). Supply a complete-commit range reader for the configured partition. `recover({ sourceId, afterSequence, throughSequence, maxCommits, maxBytes })` drains Rabbit, validates the entire interval, and applies it offline with no ACK. If the reader is unavailable or the interval fails, the owner stays paused. Once all required intervals are applied and continuity is established, explicitly call `resumeRecovered()` and then `start()`; notifications still go through normal replay/dedupe/ACK. Never backfill an overtaken gap by lowering markers.
- **Peer loss during Rabbit teardown:** Terminal driver close can finish **local** cleanup without proving the broker received `channel.close` or requeued the delivery. If the broker still has the old classic consumer, a new `start()` (under the same owner or a clean successor) is refused at `basic.consume`. The failed session is closed; it does not wait in standby or retry automatically. Wait for Rabbit to tear down the old channel and requeue its unacked delivery, then explicitly retry. Drain and close the channel directly; cancelling a consumer alone is not a requeue barrier. Neither broker outcome establishes the result of a Mongo mutation.
- **Stalled recovery read:** `recoveryReadTimeoutMs` bounds the asynchronous read-only fetch (default 30 seconds). `stop()` and `shutdown()` cancel the service's wait without waiting for the deadline, reject the interrupted recovery, and leave the interval paused for an explicit retry. The service discards any eventual result or rejection; it does not abort I/O inside the reader. Supply a strictly read-only reader and set its own I/O deadlines. Once recovery starts applying the interval, stop and shutdown wait for the outcome: the read deadline does not bound writes or allow an uncertain epoch to be released.
- **Clean-paused handoff:** `await service.shutdown()` on SIGTERM. It waits for the admitted turn and owner controls, closes Rabbit, and requires the Mongo store to confirm it has no pending mutation and close. A definitive `recovery`, `terminal`, `retry_exhausted` or broker `settlement_uncertain` pause is synced to `projection-owner.paused` **before** releasing the active file. A successor in the same directory starts offline with that pause, not with permission to consume. For retry exhaustion or broker settlement use an explicit `resumeDelivery()` then `start()` after addressing the reason. For recovery or terminal use `recover` followed by `resumeRecovered()` as above. The pause file is a kind, not a cursor or record of completed recovery: keep the interval and operator decision externally, and reapply it if handing off before explicit resume. Clean unpaused shutdown removes any inherited pause before releasing the active file.

### Unknown outcome or lost identity

1. **Keep the old owner and evidence if possible.** Stop admission with `stop()`, not `shutdown()`. Keep the old session alive and preserve broker/DLX and database evidence. `resolvePendingCommit()` attempts only an original transaction commit (`lsid` and `txnNumber`) in the surviving session; positive majority acknowledgement permits replay of the unacknowledged turn, or another explicit offline interval if interrupted during recovery. It never resubmits a body or direct statement.
2. **If proof cannot be established, leave the original deployment offline.** An exhausted direct retry, lost session, unclean exit or failed handoff can leave `projection-owner.active`. Exit status, closing clients, majority absence or visibility of a marker/history, and Rabbit requeue are not proof. Escalate to the database/platform owner with the namespace and original operation identity/evidence if available. A separately reviewed procedure would need to establish definitive majority commit or definitive nonapplication and rule out late publication across failovers. This service supplies no same-generation restart after losing that proof path. Do not edit the epoch files or replace the owner volume.
3. **If reuse cannot be proven, rebuild in isolation.** Retire the affected consumer and stop routing new work to its queue. Leave the old database and epoch untouched. Provision a separate database with credentials constrained to it, a fresh generation, separate Rabbit queue and permanent owner directory. Capture a source boundary from authoritative ordered complete history, not from projection markers. Coordinate producers or buffer the later ordered notifications durably so nothing falls between history and live delivery. Apply history from its beginning through the boundary in validated bounded intervals while live consumption is off. Verify continuity and enqueue only the later authorized notifications before `resumeRecovered()` and `start()`. The old operation must have no access to the new namespaces. This rebuilds fresh state; it does not reuse or unlock the old deployment.

## External I/O

Startup performs local epoch open/exclusive create, marker/directory sync, and one lookup for an inherited pause. Rabbit handshake, DLX/queue declarations, prefetch and consume run only on `start()`; **no Mongo network activity** until a delivery or explicit recovery reaches the store. A warm successful delivery performs the Mongo commands required by its plan and one Rabbit `basic.ack`; no owner-file I/O and no source, transport metadata, approvals, or standalone progress writes. A first effective typed attach may read its bound producer and re-observe consumer state before writing. There is no routine seed lookup. Only explicit recovery calls the optional complete-commit range reader. Driver hello/authentication/heartbeats and broker heartbeats are connection-level I/O; TLS and hostname/SRV may add trust-file or DNS I/O. An unpaused owner without an inherited pause performs the same clean shutdown I/O as before. Handoffs that write, change or remove a pause do local I/O only during shutdown.

Run the [real-stack qualification](greenfield-projection-qualification.md) before relying on these delivery guarantees.
