# Rabbit receive-to-ACK-call benchmark

`redemeine-uczt.1` · draft PR #182 · runtime baseline `ae202c0b51a71e314dda0338ced9e23dda9febae`

From the root of a clean checkout containing the harness, with Docker running:

```sh
mise trust && mise install
mise exec pnpm@11.9.0 -- pnpm install --frozen-lockfile
report=$(mktemp "${TMPDIR:-/tmp}/redemeine-delivery-io.XXXXXX")
bash packages/projection-transport/integration/run-delivery-io-benchmark.sh 100 10 > "$report"
jq '.scenarios[] | {joined, recording, summary}' "$report"
```

Arguments are measured samples and warmups **per variant** (defaults 100 and 10).
The runner starts fresh `mongo:8.0.14` (writable one-member replica set) and
`rabbitmq:4.1.4-alpine` containers on Docker-allocated loopback ports. It removes
only the containers and anonymous volumes it created. It does not accept shared
service URLs. Use `REDEMEINE_MONGO_MAJOR=6` to requalify on the repository's
Mongo 6 version; compare before/after on the same Mongo version, driver, runtime, and host.
The JSON includes checked-out revision, server versions, image digests, and
per-sample traces. Keep the report outside the checkout for clean revision comparisons.

## What this measures

- One warm worker and one ordered source per variant; real Rabbit deliveries,
  manual ACKs, and real Mongo commands. Each synthetic, complete Tapeworm-format
  commit is inserted into the indexed source **before** publication. No private
  samples, CDC dispatcher, or gap/replay traffic.
- Direct `order` handles only its primary `Order` stream. `Order42` uses
  `in_document`. The joined `sailing_overview` uses `set-v1` and `own_record`.
  Its `order_line.amended` handler runs on the union of existing members and
  selected candidates: A stays attached, B is detached, and C is attached.
  A reverse amendment through Rabbit restores `[A,B]` before each subsequent
  measured `[A,C]` turn. Both scenarios run with recording off and on.
- Seed views are in native v2 format. The worker runs normal initialization and
  source-tail bootstrap on the accepted boundary (sequence 0); the harness disables
  only the periodic poll scheduler. Prefetch is one and publication, validations,
  and resets are serialized. Setup, warmups, resets, validation reads, and source
  inserts do not enter the reported sample totals.
- Elapsed time is monotonic (`performance.now()`) from the Rabbit adapter's
  delivery callback, before the worker handles the message, to the invocation
  of the adapter's ACK, before delegating to amqplib. This includes worker and
  monitoring overhead, not publishing, broker transit, publisher confirms, or
  proof that the broker received the ACK. Percentiles use nearest rank over
  measured deliveries; they are descriptive, not absolute pass/fail thresholds.
- Every MongoDB Node driver `commandStarted` event in the window is counted once.
  Completions are paired by request ID. The phases are notification resolution,
  dispatch admission, projection snapshot, projection commit, and coverage
  advance. Counts include `getMore` under its cursor collection, `listIndexes`
  under its collection, and `commitTransaction` under `admin.$cmd`. Transaction
  start flags are reported on the carrying command, not counted as extra commands.
  `writeItems` reports individual writes inside a batch; it is not command count.
  These counts are **not RTT counts**: they don't describe network packets,
  overlapping operations, server execution time, or unmonitored driver traffic.
- Rabbit bytes are UTF-8 JSON body bytes. Mongo byte estimates size the
  monitored request document and successful reply document with
  `BSON.calculateObjectSize` after ACK. Re-encoding driver objects can change
  BSON representations (for example numeric types); the estimates include
  visible command metadata but not exact wire framing, compression, handshakes,
  or socket/TLS overhead. They are client-visible payload estimates, not wire bytes.

## Gates

The run fails on anything other than one fresh delivery and a successful ACK
call, unattributed or unexpected Mongo commands (including failed or unmatched
commands), unrelated namespaces, or an unexpected number of view write items.
The primary-only case must not touch membership, scalar links, approvals, or
own-record progress during delivery; neither case may touch the change collection
when recording is off. Joined approval reads are baseline admission work, not
fixture setup. After every delivery the harness checks durable state, revisions,
progress and coverage, the unchanged sentinel view D, and (when enabled) the
receipt and its event/target set. It checks both membership directions so that
every measured forward turn has a verified `[A,B]` predecessor.

This is the healthy contiguous-delivery gate only. It does not replace the
separate gap, OCC, and redelivery qualification.
