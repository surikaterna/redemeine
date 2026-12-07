# Run a greenfield Rabbit/Mongo projection service

This is the clean-deployment path from PR #183 (`redemeine-50t2`). It does **not** use the accepted-baseline runbook, migration, bootstrap metadata, cutover/approval tools, scalar links, source polling, a presence sidecar, or multiple worker nodes. See the [contract](greenfield-projection-contract.md) and [acceptance vectors](greenfield-projection-vectors.md).

## Provision and start

1. Provide **one Linux host**, one Rabbit durable queue and one Mongo replica set database reserved for this deployment. The queue is a single consumer's ingress; allow only authorized persist-before-publish producers. They must publish the original ordered complete Tapeworm commits for the configured partition with `messageId` matching the commit ID. Nothing connects to the source during startup or ordinary delivery.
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
  observePause: ({ kind }) => { console.error('Projection admission paused:', kind); }
});
if (service.paused) {
  // An unattended launcher must return the pause cleanly, not exit with a held epoch.
  await service.shutdown();
} else {
  await service.start();
}
```

Attach joined bindings to the definition itself and choose `own_record` if separate target markers are desired. Add `projectionChanges: 'changes'` to the registration to record per-application state patches. The service derives whether the definition has **any** joined binding (including bindings used only for edits). It doesn't take an operator flag that can accidentally bypass membership storage. Configure the dead-letter queue/binding with your broker tooling; service startup declares the DLX and consumer queue and consumes with prefetch one. Use dedicated credentials and route operational alerts for pauses and consumer cancellation; observers are telemetry and must not mutate engine state.

## Owner lifecycle and proof

`openGreenfieldProjectionService()` exclusively creates `projection-owner.active` in the configured directory and syncs the marker and directory **before** creating either client. A preexisting active marker refuses admission even if `projection-owner.paused` also exists. These files are not PIDs, leases, fencing tokens, or per-message journals. There is no force-unlock API. `start()` opens one Rabbit connection/channel only when unpaused; Mongo connects lazily on the first command. The host has no raw Mongo/store/dispatch handle or arbitrary mutation/admin callback.

- **Clean stop or peer loss:** `stop()` closes admission, drains and closes the old Rabbit channel/connection, but keeps the Mongo session and epoch. Do not have a supervisor reconnect automatically. After an explicit operator decision, `start()` can use another Rabbit channel if the owner is unpaused and the old connection is closed. `resumeDelivery()` clears only a definitive safe retry exhaustion or broker settlement uncertainty after `stop()`; an ACK call is not a broker confirmation and redelivery can occur. Target-local replay applies if still needed. It cannot clear a processing uncertainty or terminal pause.
- **Known gap or terminal processing failure:** Record the required source and interval independently (for a terminal delivery, preserve the rejected notification and DLX evidence). Supply a complete-commit range reader for the configured partition. `recover({ sourceId, afterSequence, throughSequence, maxCommits, maxBytes })` drains Rabbit, validates the entire interval, and applies it offline with no ACK. If the reader is unavailable or the interval fails, the owner stays paused. Once all required intervals are applied and continuity is established, explicitly call `resumeRecovered()` and then `start()`; notifications still go through normal replay/dedupe/ACK. Never backfill an overtaken gap by lowering markers.
- **Clean-paused handoff:** `await service.shutdown()` on SIGTERM. It waits for the admitted turn and owner controls, closes Rabbit, and requires the Mongo store to confirm it has no pending mutation and close. A definitive `recovery`, `terminal`, `retry_exhausted` or broker `settlement_uncertain` pause is synced to `projection-owner.paused` **before** releasing the active file. A successor in the same directory starts offline with that pause, not with permission to consume. For retry exhaustion or broker settlement use an explicit `resumeDelivery()` then `start()` after addressing the reason. For recovery or terminal use `recover` followed by `resumeRecovered()` as above. The pause file is a kind, not a cursor or record of completed recovery: keep the interval and operator decision externally, and reapply it if handing off before explicit resume. Clean unpaused shutdown removes any inherited pause before releasing the active file.

### Unknown outcome or lost identity

1. **Keep the old owner and evidence if possible.** Stop admission with `stop()`, not `shutdown()`. Keep the old session alive and preserve broker/DLX and database evidence. `resolvePendingCommit()` attempts only an original transaction commit (`lsid` and `txnNumber`) in the surviving session; positive majority acknowledgement permits replay of the unacknowledged turn, or another explicit offline interval if interrupted during recovery. It never resubmits a body or direct statement.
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

Startup performs local epoch open/exclusive create, marker/directory sync, and one lookup for an inherited pause. Rabbit handshake, DLX/queue declarations, prefetch and consume run only on `start()`; **no Mongo network activity** until a delivery or explicit recovery reaches the store. A warm successful delivery performs the Mongo commands required by its plan and one Rabbit `basic.ack`; no owner-file I/O and no source, transport metadata, approvals, coverage, or standalone progress writes. Driver hello/authentication/heartbeats and broker heartbeats are connection-level I/O; TLS and hostname/SRV may add trust-file or DNS I/O. Only explicit recovery calls the optional reader. An unpaused owner without an inherited pause performs the same clean shutdown I/O as before. Handoffs that write, change or remove a pause do local I/O only during shutdown.

Joined turns and direct turns with separate progress markers use sequential primary majority reads on the owner session, including membership/presence reads discovered by reducers. This assumes the owner exclusion in the provisioning steps: another writer could invalidate the cross-read decision even if each read were individually majority-committed. On the first such turn in each new epoch (including offline recovery as the first turn), a bounded primary linearizable point read on a reserved engine key supplies the causal floor for the new session. It adds one cold command, no engine row, and no new permission or startup probe. The barrier can require internal Mongo replication work. If the floor or any decision read fails, the definition does not write or ACK. On Rabbit reconnect, Mongo election, and recovery within one epoch, the same session carries its causal time. A clean successor re-establishes the floor; an unclean epoch remains fail-stopped and cannot use the barrier as write proof.

Run the [real-stack qualification](greenfield-projection-qualification.md) and [joined causal-read comparison](greenfield-joined-causal-qualification.md) before relying on these guarantees.
