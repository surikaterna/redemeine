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
owner directory, exact conditions for restarting, and exceptional recovery.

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
[qualification](../../docs/architecture/greenfield-projection-qualification.md).

## Indexed Rabbit delivery retired

The private indexed worker, retry receipt, channel, source-tail poller and its options are gone.
There is no compatibility mode. Hosted delivery assumes ordered, immutable, complete commits
from authorized persist-before-publish producers. It does **not**:

- poll the tail, bootstrap missing notifications or repair gaps on reconnect;
- admit Rabbit deliveries against the indexed registry, accepted boundary B or contiguous
  coverage, or gate ACK on a coverage write;
- compare broker payloads with persisted commits, even on redelivery;
- redispatch verified pre-B `none` deliveries or confirm a durable delayed retry publication.

Target-local replay cannot repair an overtaken gap. Stop and establish continuity externally;
use the [hosted recovery procedure](../../docs/architecture/greenfield-projection-service.md#owner-lifecycle-and-proof)
only for safe intervals. Rebuild in isolation when proof is lost.

## Standalone Mongo controls

`createTapewormMongoCompleteCommitRangeReader` reads whole commits with a hint on the unique
`(streamId, commitSequence)` index (Tapeworm `0.6.0`). `queryStream(fromEventSequence)` can
slice the first commit and is not a fallback. Supply a known interval. The reader checks the
partition, order, count and BSON budget; it no longer probes a boundary or discovers a high
watermark. The [indexed Mongo protocol](../../docs/architecture/projection-p1-qualification.md)
is retired, including the registry hashes, source admission and coverage store, inventory
approval and adoption. No metadata is migrated or removed from deployed databases.

This package does not implement shard queues, fanout, an inbox, a saga, or distributed ownership.

See the [historical delivery results](integration/delivery-io.md) and
[pinned replay instructions](../../docs/architecture/projection-historical-controls.md)
for the synthetic direct and joined controls. The live [backlog profiles](integration/backlog/README.md)
do not reproduce the indexed measurements.
