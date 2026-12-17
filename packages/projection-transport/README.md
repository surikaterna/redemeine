# Projection transport

Private nonsharded transport adapters for commit-native projections.

## Build and consumer checks

Use the package build command rather than invoking `tsup` directly. It
cleans `dist` once before the ordinary and hosted builds run, then checks
the JavaScript, declarations and source maps for all three entrypoints.
Individual build workers do not clean this shared directory.

```sh
pnpm exec turbo run build --filter=@redemeine/projection-transport
pnpm --dir packages/projection-transport run test:consumer
```

The consumer check uses a temporary package containing only the manifest
and built artifacts, with the installed dependencies available. Strict
NodeNext checks verify that `.`, `./greenfield`, and `./runner` resolve to
their packaged declarations from an ESM consumer and a CommonJS consumer
using dynamic `import()`. The package does not expose a `require()` entry.

## Greenfield single-owner service

Use `openGreenfieldProjectionService` from `@redemeine/projection-transport/greenfield`.
It composes the dedicated Rabbit consumer, ordered lean coordinator, and majority Mongo store;
no legacy setup, routine source, or side store is required. The
[greenfield runbook](../../docs/architecture/greenfield-projection-service.md) covers the host
owner directory, exact conditions for restarting, and exceptional recovery. Do not use the
accepted-baseline procedure below for this service.

All greenfield joins store target-owned sets. Plain `.join()` observes this membership;
`.joinRight()` adds event candidates, and typed first attach may initialize an edge.
Calling `subscribeTo` or `unsubscribeFrom` edits only the current document's edge.
Do not rely on the earlier greenfield preview's plain-join replacement or slot clearing.

`GREENFIELD_DIRECT_WINDOW=1 pnpm run test:projection-greenfield` adds a source-only
two-delivery experiment on a disposable bounded broker. This is not a service option.
Public Rabbit credit and delivery width remain one. The experiment requires definition
width one, credit of at least two, exclusive namespaces with no concurrent DDL, immutable
inputs and deterministic callbacks. Before consuming, it checks that **every** view is an
existing plain collection with only the default `_id` index. Missing proof, joins, seed
readers, history or separate progress keep the entire session serial.

At most two decoded deliveries, including results awaiting settlement, share the raw
FIFO budget. Independent later effects may be durable before an earlier failure. ACK
calls are individual, ordered and not broker confirmations. Requeue and replay rely on
the qualified classic queue and target-local progress; unresolved writes still fence
the owner. Queue deletion tests cancellation only, not preservation of deleted messages.

Run `pnpm run test:projection-greenfield` from the repository root for the integrated
[qualification](../../docs/architecture/greenfield-projection-qualification.md). To test
only the lower-level Rabbit adapter with a typed dispatch stub:

```sh
RABBIT_URL=amqp://guest:guest@127.0.0.1:5672 \
  pnpm --dir packages/projection-transport exec tsx --tsconfig tsconfig.integration.json integration/realLeanRabbit.ts
```

## Legacy accepted-baseline adapter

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

See the [historical delivery results](integration/delivery-io.md) and
[pinned replay instructions](../../docs/architecture/projection-historical-controls.md)
for the synthetic direct and joined controls. The live [backlog profiles](integration/backlog/README.md)
do not reproduce the indexed measurements.
