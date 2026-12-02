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

## Baseline results

Measured on 2026-12-02 from harness commit `51a0b38510de8c80e23abe25c3fc2a3a81d28230`;
the runtime source is unchanged from `ae202c0`. Linux x86_64 (Ryzen 7 9800X3D),
Node `26.13.0`, MongoDB Node driver `6.18.0`, amqplib `2.0.1`, Mongo `8.0.14`
and RabbitMQ `4.1.4`. Image manifest digests:

- Mongo: `sha256:6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792`
- RabbitMQ: `sha256:b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2`

All four variants passed the command and durable-state gates with 10 warmups and
100 measured deliveries each. Each histogram had just one bucket (shown below).
Byte columns are totals over the 100 measured deliveries, not per delivery.

| Projection | Recording | Commands → samples | p50 / p95 / p99 (ms) | Rabbit body B | Mongo request BSON B | Mongo reply BSON B |
|---|---|---:|---:|---:|---:|---:|
| Direct | Off | 27 → 100 | 9.495 / 12.320 / 14.296 | 41,922 | 1,200,300 | 1,717,100 |
| Direct | On | 29 → 100 | 9.561 / 11.625 / 12.636 | 41,922 | 1,383,133 | 1,770,211 |
| Joined | Off | 38 → 100 | 13.572 / 15.599 / 17.250 | 42,720 | 2,060,900 | 2,222,900 |
| Joined | On | 39 → 100 | 23.034 / 32.628 / 37.784 | 42,720 | 2,280,780 | 2,264,160 |

Per-delivery command distribution (the collection names below are in the
scenario database unless otherwise stated):

| Phase | Direct (both recording modes unless noted) | Joined (both recording modes unless noted) |
|---|---|---|
| Notification | `source`: 3 `listIndexes`, 3 `find`, 1 `getMore`; `transport`: 2 `find`, 1 `update` | Same as direct |
| Admission | `source`: 2 `listIndexes`, 2 `find`; `transport`: 7 `find`, 2 `update` | Same as direct plus 1 `transport.find`, 1 `approvals.find` |
| Snapshot | `views`: 1 `find` | `members`: 2 `find`; `progress`: 2 `find`; `views`: 1 `find`; `admin.$cmd`: 2 `commitTransaction` |
| Commit | `views`: 1 `update`; with recording, 1 `changes.update` and 1 `admin.$cmd.commitTransaction` | `views`, `members`, `progress`: 1 `update` each; `admin.$cmd`: 1 `commitTransaction`; with recording, 1 `changes.update` |
| Coverage | `transport`: 1 `find`, 1 `update` | Same as direct |

The joined view update carries three write items in one Mongo command. Neither
direct variant issues any membership commands. Notification and admission account
for 23 direct and 25 joined commands before the projection snapshot. This is a
single fixed-order run, not an estimate of the causal latency cost of recording
or of individual commands.
