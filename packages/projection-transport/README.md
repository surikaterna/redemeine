# Projection transport

Private nonsharded transport adapters for commit-native projections.

## Greenfield single-owner service

Use `LeanProjectionRabbitWorker` with an injected `coordinator.process(commit)` and a dedicated
AMQP channel (`adaptLeanRabbitChannel`). This is separate from the accepted-baseline adapter
below. Startup and ordinary delivery do not use a source reader, approval records, coverage or
polling. The configured queue must accept only authorized persist-before-publish producers.
Local validation checks the full envelope, not historical bytes: Tapeworm's wire alone cannot
prove that a structurally valid suffix contains every persisted event.

- Use one owner per set of engine namespaces. A new worker starts paused: call
  `resume(confirm)` before startup. The host's confirmation must establish exclusive ownership,
  preserve any deliberate pause across process loss, and prove that prior operations are durably
  resolved and cannot publish late. On a genuinely fresh deployment this is an operational
  precondition, not a source/store probe. Do not use blanket confirmation on reconnect or restart.
  Run mutating initialization and administration through `runMaintenance` with Rabbit stopped.
  The coordinator and maintenance callbacks must own and await their operations, with no side writers.
- Manual settlement uses prefetch one. Only the coordinator's durable `completed` outcome
  authorizes ACK. A malformed message is rejected once without requeue. A safe `retryable`
  outcome retries the entire turn in place up to `maxAttempts`, with `retryBackoffMs` between
  attempts. Exhaustion leaves the delivery unsettled and the worker paused. A terminal outcome
  pauses and dead-letters the delivery; confirm an explicit resolution before considering later
  work. The worker does not persist a completed-definition list.
- Treat unexpected dispatch errors as `unresolved`. `stop()` closes admission, drains any
  admitted turn including its retries, then closes the dedicated channel so unsettled deliveries
  are requeued. `stop()` is not permission to hand off unresolved engine namespaces. The pause
  survives `stop()`; broker or process reconnect is not proof of resolution. Use
  `observePause`/`paused` and handle AMQP connection/channel error and close
  events in the host. A broker-side consumer cancellation also closes admission; call `stop()`
  before replacing the channel. If settlement throws, it is not attempted again.
- `recover({ sourceId, afterSequence, throughSequence, maxCommits, maxBytes })` explicitly drains
  and disconnects Rabbit, then uses an optional complete-commit reader bound to the same partition
  (pass `partitionId` to `createTapewormCompleteCommitRangeReader` for indexed Tapeworm wires).
  It snapshots the reader's plain data (including dense event arrays) and validates the whole
  contiguous interval before applying any commit through the same coordinator.
  It does not settle any Rabbit notification. An invalid or unsuccessful recovery
  remains paused; retry from an explicit boundary, or establish continuity through another safe
  resolution before reopening. Never derive the interval from a target marker or use it to insert
  effects into state that has already overtaken a gap.

See the [greenfield delivery and persistence contract](../../docs/architecture/greenfield-projection-contract.md).
The Rabbit-only integration check uses a typed dispatch stub and no source or Mongo:

```sh
RABBIT_URL=amqp://guest:guest@127.0.0.1:5672 \
  pnpm --dir packages/projection-transport exec tsx --tsconfig tsconfig.integration.json integration/realLeanRabbit.ts
```

## Accepted-baseline adapter

- Tapeworm is pinned to `0.6.0`. The range reader requires an indexed
  `readCommitRangeByCommitSequence` capability that guarantees complete commit boundaries. It
  deliberately does not fall back to `queryStream(fromEventSequence)`, because Tapeworm may slice
  the first commit, or to `queryAll`/a full-stream scan.
- Rabbit uses manual settlement. Completion means every registry definition and durable transport
  coverage completed before the one ACK attempt. Retry requires a durable publisher receipt whose
  not-before time satisfies the configured backoff; the worker never sleeps while holding a
  delivery. Permanent failures are rejected without requeue to the configured DLX.
- Rabbit assumes persist-before-publish by default: restrict the queue to publishers (including
  relays and retries) that durably persist the immutable complete commit in the configured
  Tapeworm partition and publish it unchanged, with all events in order and its commit ID as
  `messageId`. Configure `SourceTailPoller` with `rabbitPayloadTrust: 'indexed'` before upgrading
  if you rely on the previous default of verifying every post-baseline payload, including
  redeliveries. A custom source-order adapter can still perform its own reads; it does not gain a
  new trust capability from this setting. See the [accepted-baseline cutover guide](../../docs/architecture/projection-accepted-baseline-cutover.md).
- Mongo transport coverage is only contiguous ordering metadata. It does not suppress projection
  dispatch, including `none` definitions. Coverage and immutable start anchors are keyed by queue
  binding and canonical source UUID, use compare-and-advance, and have no TTL.
- The complete registry manifest is immutable for a queue. Definition, runtime configuration, code
  digests, source selectors, and start anchors are checked on every startup/reconnect. A reduced or
  changed registry fails before consumption; old bindings are never overwritten.

This package does not implement shard queues, fanout, an inbox, a saga, or distributed ownership.

See the [real-stack receive-to-ACK-call benchmark](integration/delivery-io.md)
for the synthetic direct and joined delivery baselines. The historical indexed baseline was
captured before the default changed; reproduce those counts at `ae8ac13`, not at current HEAD.
