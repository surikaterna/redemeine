# Run a greenfield Rabbit/Mongo projection service

This is the clean-deployment path from PR #183 (`redemeine-50t2`). It does **not** use the accepted-baseline runbook, migration, bootstrap metadata, cutover/approval tools, scalar links, source polling, a presence sidecar, or multiple worker nodes. See the [contract](greenfield-projection-contract.md) and [acceptance vectors](greenfield-projection-vectors.md).

## Provision and start

1. Provide **one Linux host**, one Rabbit durable queue and one Mongo replica set database reserved for this deployment. The queue is a single consumer's ingress; allow only authorized persist-before-publish producers. They must publish the original ordered complete Tapeworm commits for the configured partition with `messageId` matching the commit ID. Nothing connects to the source during startup or ordinary delivery.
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
  observePause: (pause) => { console.error('Projection admission paused:', pause); }
});
await service.start();
```

Attach joined bindings to the definition itself and choose `own_record` if separate target markers are desired. Add `projectionChanges: 'changes'` to the registration to record per-application state patches. The service derives whether the definition has **any** joined binding (including bindings used only for edits). It doesn't take an operator flag that can accidentally bypass membership storage. Configure the dead-letter queue/binding with your broker tooling; service startup declares the DLX and consumer queue and consumes with prefetch one. Use dedicated credentials and route operational alerts for pauses and consumer cancellation; observers are telemetry and must not mutate engine state.

## Owner lifecycle and proof

`openGreenfieldProjectionService()` exclusively creates `projection-owner.active` in the configured directory and syncs the marker and directory **before** creating either client. A preexisting marker refuses admission even before network I/O. It is not a PID, expiring lease, fencing token, or per-message journal. There is no “force unlock” API. `start()` opens one Rabbit connection/channel. Mongo connects lazily on the first command. The only routinely admitted work is live Rabbit delivery. The host has no raw Mongo/store/dispatch handle, and there is no arbitrary mutation/admin callback.

- **Clean stop or peer loss:** `stop()` closes admission, drains and closes the old Rabbit channel/connection, but keeps the Mongo session and epoch. Do not have a supervisor reconnect automatically. After an explicit operator decision, `start()` can use another Rabbit channel if the owner is unpaused and the old connection is closed. `resumeDelivery()` clears only a definitive safe retry exhaustion or broker settlement uncertainty after `stop()`; an ACK call is not a broker confirmation and redelivery can occur. Target-local replay applies if still needed. It cannot clear a processing uncertainty or terminal pause.
- **Unresolved Mongo operation with the same process/client:** `stop()` does not resolve it. `resolvePendingCommit()` requires Rabbit offline and succeeds only when Mongo positively acknowledges the **original** operation using its surviving identity (currently a transaction commit only). It never replays the body. `idle` is not proof; a direct update whose bounded driver retry is exhausted stays paused. If original resolution was requested during interval recovery, finish that interval again from its explicit boundary before reopening Rabbit. A live `terminal` pause is deliberately not clearable via the service.
- **Known gap with continuity established independently:** Supply an optional complete-commit range reader for the configured partition. Request `recover({ sourceId, afterSequence, throughSequence, maxCommits, maxBytes })` explicitly; it drains Rabbit, verifies the entire interval, and applies via the same owner without issuing any ACK. A failed interval remains paused. `resumeRecovered()` is an operator continuity assertion and is enabled only after a fully applied interval. Then call `start()`; broker notifications still go through their normal read/dedupe/ACK path. Never backfill into an already overtaken gap by lowering markers.
- **Graceful shutdown/handoff:** stop accepting host controls and `await service.shutdown()` on SIGTERM before terminating the process. It waits for the admitted turn and any owner control, closes Rabbit, ends Mongo ownership, then unlinks and syncs the epoch marker **only if unpaused**. A paused shutdown can close the local client but leaves the marker; to attempt same-identity resolution, use `stop()` first instead of disposing the service. Exit status, TCP EOF, closing sessions, a visible receipt, or a majority read are not handoff proof.
- **Unclean exit, lost client identity, failed shutdown or missing/corrupt owner volume:** fail closed. Keep credentials/queue admission closed and keep the marker. Never delete or recreate it to resume the same generation. After a lost identity the service supplies **no** same-generation recovery mechanism: restart, a new process with the same directory, and broker redelivery are not positive proof. Escalate to the database/platform owner if same-generation reuse is required. Any future procedure would need to prove a definitive outcome and prevent further publication by the original operation, including after failover; such infrastructure is not part of this service. If proof is unavailable, retire the affected deployment and separately provision isolated namespaces and an owner directory for an ordered rebuild into a fresh generation.

## External I/O

Startup performs local epoch open/exclusive create, marker/directory sync and close; Rabbit handshake, DLX/queue declarations, prefetch and consume; **no Mongo network activity** until a delivery or explicit recovery reaches the store. A warm successful delivery performs the Mongo commands required by its plan and one Rabbit `basic.ack`; no owner-file I/O and no source, transport metadata, approvals, coverage, or standalone progress writes. Driver hello/authentication/heartbeats and broker heartbeats are connection-level I/O, not delivery operations; TLS and hostname/SRV settings may add trust-file or DNS I/O according to the host configuration. Only explicit recovery calls the optional reader. Clean shutdown drains/tears down Rabbit, ends any opened Mongo session(s), unlinks the marker and syncs its directory. No object store, RPC or per-delivery ownership I/O is layered on top of Mongo and Rabbit.

Run the [real-stack qualification](greenfield-projection-qualification.md) before relying on these delivery guarantees.
