# Rabbit receive-to-ACK-call benchmark

PR #182 · integrated qualification `redemeine-uczt.4` · historical baseline `redemeine-uczt.1`

**Historical only.** The delivery and joined field-write launchers are not in
the current tree. Use the [pinned recipe](../../../docs/architecture/projection-historical-controls.md)
to select the original harness and runtime for each report. The eight-profile
setup and gates below describe the integrated run, not the four-profile
baseline. Run historical commands only from the corresponding isolated tree.

```sh
mise trust && mise install
mise exec node@26.13.0 pnpm@11.9.0 -- pnpm install --frozen-lockfile
out=$(mktemp -d "${TMPDIR:-/tmp}/redemeine-delivery-io.XXXXXX")
bench=packages/projection-transport/integration/run-delivery-io-benchmark.sh
mise exec node@26.13.0 pnpm@11.9.0 -- bash "$bench" 100 10 > "$out/final-mongo8.json"
REDEMEINE_MONGO_MAJOR=6 mise exec node@26.13.0 pnpm@11.9.0 -- bash "$bench" 5 2 > "$out/final-mongo6.json"
jq '.scenarios[] | {mode, joined, recording, summary}' "$out"/final-mongo*.json
```

Arguments are measured samples and warmups **per variant** (defaults 100 and 10).
Each invocation runs all eight variants: options with `rabbitPayloadTrust` entirely
omitted (`default`), or with explicit `'indexed'`, each crossed with direct/joined
and recording off/on. No runtime source edits or external shims are needed.
The runner starts fresh `mongo:8.0.14` (writable one-member replica set) and
`rabbitmq:4.1.4-alpine` containers on Docker-allocated loopback ports. It removes
only the containers and anonymous volumes it created. It does not accept shared
service URLs. `REDEMEINE_MONGO_MAJOR=6` selects `mongo:6.0.27`.
The JSON includes checked-out revision, server versions, image digests, and
per-sample traces. Keep the report outside the checkout for clean revision comparisons.

## What this measures

- One warm worker and one ordered source per variant; real Rabbit deliveries,
  manual ACKs, and real Mongo commands. Each synthetic, complete Tapeworm-format
  commit is persisted with majority write concern in the indexed source **before**
  unchanged publication. No private
  samples, CDC dispatcher, or gap/replay traffic.
- Direct `order` handles only its primary `Order` stream. `Order42` uses
  `in_document`. The joined `sailing_overview` uses `set-v1` and `own_record`.
  Its `order_line.amended` handler runs on the union of existing members and
  selected candidates: A stays attached, B is detached, and C is attached.
  A reverse amendment through Rabbit restores `[A,B]` before each subsequent
  measured `[A,C]` turn. Both scenarios run with recording off and on.
- Joined views and initial edges are created via a normal source turn in a
  separately registered bootstrap stream, after empty namespace approval.
  The measured stream retains its accepted boundary (sequence 0). The worker
  runs normal initialization and source-tail bootstrap; the harness disables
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

For every turn (including warmups and resets), the harness requires a fresh
delivery and an ACK call for that exact delivery. It asserts the full observed
Mongo command multiset by phase, namespace and command name, transaction
boundaries, and view write-item count. Failed/unmatched commands and unlisted
namespaces fail the run. The first warmup creates and rereads the coverage row;
it is not part of the warm totals. Omitted-option deliveries must issue no source
commands and leave probe rows unchanged; the indexed control must read the source.
Direct turns must not touch membership, scalar links, approvals or own-record
progress. Neither warm existing-view scenario touches the presence sidecar. Off
means no change collection writes. Joined approval reads are admission work.
After each ACK the harness checks persisted state and revisions, progress and
coverage, unchanged view D, and (when enabled) the receipt and its event/target
set. It verifies both membership directions so every measured `[A,C]` turn has
a verified `[A,B]` predecessor.

This is the healthy contiguous-delivery gate only. It does not replace the
separate gap, OCC, and redelivery qualification.

For the historical joined field-write control, run `integration/joinedFieldWriteBenchmark.ts`
from this package with `tsx --tsconfig tsconfig.integration.json` and a dedicated
Mongo replica-set URI (`REDEMEINE_FIELD_MONGO_URI`). Point
`REDEMEINE_FIELD_RUNTIME_ROOT` and `REDEMEINE_FIELD_SHA` at a built baseline or
candidate checkout; the head tsconfig aliases runtime-core to head source
even for base artifacts. The default is 100 samples after ten warmup turns per case.
This coordinator-to-commit control compares small leaf and array changes against
64 KiB and 1 MiB unrelated siblings, with and without history. It verifies
command order, one revision/write-ID CAS update per target and field-local
modifiers, then reports BSON request/reply sizes and percentiles.

## Historical baseline (`ae202c0`)

Measured on 2026-12-02 from harness commit `51a0b38510de8c80e23abe25c3fc2a3a81d28230`;
the runtime source is unchanged from `ae202c0b51a71e314dda0338ced9e23dda9febae`.
To reproduce, use a separate clean checkout at `51a0b38510de8c80e23abe25c3fc2a3a81d28230`
with the install command above, then:

```sh
mise exec node@26.13.0 pnpm@11.9.0 -- bash packages/projection-transport/integration/run-delivery-io-benchmark.sh 100 10 > baseline-mongo8.json
```

Linux x86_64 (Ryzen 7 9800X3D),
Node `26.13.0`, MongoDB Node driver `6.18.0`, amqplib `2.0.1`, Mongo `8.0.14`
and RabbitMQ `4.1.4`. Image manifest digests:

- Mongo: `sha256:6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792`
- RabbitMQ: `sha256:b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2`

The baseline checked delivery freshness and allowed commands, not the integrated
ACK identity, exact multiset and probe assertions. Each variant used 10 warmups and
100 measured deliveries. Each histogram had just one bucket (shown below).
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

For comparison with the Mongo 6 smoke below, the independent historical audit
used `ae8ac131ade1909e7cb5a7278839c3884ca61716` (also unchanged runtime from
`ae202c0`) and the same runner with `REDEMEINE_MONGO_MAJOR=6` and `5 2`.

| Projection | Recording | Commands / delivery | p50 / p95 / p99 (ms) | Rabbit body B | Mongo request BSON B | Mongo reply BSON B |
|---|---|---:|---:|---:|---:|---:|
| Direct | Off | 27 | 13.601 / 15.452 / 15.452 | 2,085 | 60,015 | 85,855 |
| Direct | On | 29 | 13.399 / 14.131 / 14.131 | 2,085 | 69,140 | 88,505 |
| Joined | Off | 38 | 15.497 / 16.592 / 16.592 | 2,124 | 103,045 | 111,145 |
| Joined | On | 39 | 17.403 / 21.419 / 21.419 | 2,124 | 114,012 | 113,199 |

## Integrated results (`06d7278`)

Measured on 2026-12-02 at `06d7278b50a7b5302565a98c93170f05916b00a6`,
with integrated runtime `c851146`, on the same host, Node, driver and RabbitMQ
versions as the historical baseline. The Mongo 8 and Rabbit image digests match
the baseline; the Mongo 6 manifest digest was
`sha256:03cda579c8caad6573cb98c2b3d5ff5ead452a6450561129b89595b4b9c18de2`.
All eight variants passed the command and durable-state gates on each version.
Every measured sample in a row had the indicated command count. Bytes are
totals for the measured deliveries only. Compare the command counts directly;
latencies are descriptive from separate fixed-order runs, not a causal estimate
or a service-level objective.

### MongoDB 8.0.14 / RabbitMQ 4.1.4 — 100 samples, 10 warmups per variant

| Mode | Projection | Recording | Commands / delivery | p50 / p95 / p99 (ms) | Rabbit body B | Mongo request BSON B | Mongo reply BSON B |
|---|---|---|---:|---:|---:|---:|---:|
| Default | Direct | Off | 6 | 4.512 / 5.556 / 5.649 | 41,922 | 312,400 | 425,200 |
| Default | Direct | On | 8 | 4.520 / 5.617 / 6.302 | 41,922 | 495,233 | 475,211 |
| Default | Joined | Off | 14 | 6.223 / 8.065 / 9.152 | 42,720 | 1,054,300 | 800,800 |
| Default | Joined | On | 15 | 6.460 / 7.557 / 8.301 | 42,720 | 1,274,180 | 838,960 |
| Indexed | Direct | Off | 22 | 8.506 / 9.554 / 9.649 | 41,922 | 978,800 | 1,254,700 |
| Indexed | Direct | On | 24 | 8.567 / 13.099 / 21.167 | 41,922 | 1,161,633 | 1,304,711 |
| Indexed | Joined | Off | 30 | 10.578 / 11.641 / 13.525 | 42,720 | 1,720,700 | 1,640,300 |
| Indexed | Joined | On | 31 | 10.546 / 12.675 / 22.673 | 42,720 | 1,940,580 | 1,678,460 |

### MongoDB 6.0.27 / RabbitMQ 4.1.4 — 5 samples, 2 warmups per variant

This is a compatibility smoke run, not a tail-latency estimate; p95 and p99
are both the maximum of five deliveries.

| Mode | Projection | Recording | Commands / delivery | p50 / p95 / p99 (ms) | Rabbit body B | Mongo request BSON B | Mongo reply BSON B |
|---|---|---|---:|---:|---:|---:|---:|
| Default | Direct | Off | 6 | 5.604 / 5.635 / 5.635 | 2,085 | 15,620 | 21,260 |
| Default | Direct | On | 8 | 5.546 / 6.626 / 6.626 | 2,085 | 24,745 | 23,755 |
| Default | Joined | Off | 14 | 7.490 / 8.592 / 8.592 | 2,124 | 52,715 | 40,040 |
| Default | Joined | On | 15 | 7.535 / 7.648 / 7.648 | 2,124 | 63,682 | 41,939 |
| Indexed | Direct | Off | 22 | 8.615 / 9.605 / 9.605 | 2,085 | 48,940 | 62,735 |
| Indexed | Direct | On | 24 | 9.589 / 10.631 / 10.631 | 2,085 | 58,065 | 65,230 |
| Indexed | Joined | Off | 30 | 12.603 / 15.365 / 15.365 | 2,124 | 86,035 | 82,015 |
| Indexed | Joined | On | 31 | 11.641 / 15.336 / 15.336 | 2,124 | 97,002 | 83,914 |

### Observed command profiles

| Phase | Omitted option | Explicit indexed control |
|---|---|---|
| Notification | None | `source`: 3 `listIndexes`, 3 `find`, 1 `getMore`; `transport`: 2 `find`, 1 `update` |
| Admission | `transport`: 3 `find`; joined adds 1 `transport.find`, 1 `approvals.find` | `transport`: 4 `find`, 1 `update`; `source`: 2 `listIndexes`, 2 `find`; joined adds 1 `transport.find`, 1 `approvals.find` |

The remaining phases match between final modes:

| Phase | Direct | Joined |
|---|---|---|
| Snapshot | `views.find` | One each: `members.find`, `progress.find`, `views.find`, `commitTransaction` |
| Commit | `views.update`; recording adds `changes.update` and `commitTransaction` | One each: `views.update` (3 items), `members.update`, `progress.update`, `commitTransaction`; recording adds `changes.update` |
| Coverage | 1 `transport.update` | 1 `transport.update` |

Both final modes coalesce the joined snapshot from two transactions to one.
The default has zero source commands; explicit indexed still has 11 per
delivery. Neither mode touches the sidecar in this warm existing-view fixture.
The command totals come from integrated traces, not from adding separately
measured optimizations.

## Recovery, concurrency and rollout

Run the separate replica-set and Rabbit qualification from the same checkout:

```sh
for major in 8 6; do
  REDEMEINE_MONGO_MAJOR="$major" REDEMEINE_ZYFY3_RECEIPT_PATH="$out/real-mongo${major}.json" \
    mise exec node@24.21.0 pnpm@11.9.0 -- pnpm run test:projection-mongo-real
  REDEMEINE_MONGO_MAJOR="$major" REDEMEINE_ZYFY4_RECEIPT_PATH="$out/real-stack${major}.json" \
    mise exec node@24.21.0 pnpm@11.9.0 -- pnpm run test:projection-real-stack
done
```

Both commands passed on Mongo 8.0.14 and 6.0.27. The Rabbit stack finalized
29 scenarios per version on RabbitMQ 4.1.4, including indexed mismatch
rejection without ACK and broker redelivery (direct and joined), bounded gap
recovery, polling of unpublished commits, coverage CAS
conflict/reconciliation, and approval-change rejection. Six additional joined
incarnation race cases per version covered native and compatibility paths
with recording off/on. The membership command audit measured exactly one
presence-sidecar update per candidate-creation turn in both native and
fallback paths. The Mongo-only suite also passed coherent snapshot retry,
stale absence and incarnation fencing, rollback/unknown commit reconciliation
and exact-read witness checks. Its prepared-vs-fallback absence race rejected
the stale commit with recording off and on.

Rollout conditions:

- Rely on the default only when authorized publishers durably persist the
  complete, immutable commit in the configured partition and stream **before**
  publishing that same commit with matching `messageId`. Otherwise set
  `rabbitPayloadTrust: 'indexed'` before upgrading. Keep indexed bootstrap,
  polling and gap recovery running; polling cannot repair bad bytes already folded.
- Provision the reserved `_redemeine_join_document_fences` collection with the
  required permissions and await `initializeProjectionSourceCommitStore()` using
  the worker credentials before consuming. Upgrade the joined worker and store
  adapters together and stop old writers before cutover. Raw or old writers of
  the same view collection cannot participate in its fence. Refer to
  [joined membership deployment requirements](../../../docs/projection-join-memberships.md).
- Creation and deletion acquire the sidecar; omitted absent candidates acquire
  it and recheck presence in bounded batches. Those costs and contention,
  legacy fallback, variable target sizes, polling, bootstrap, and retries are
  outside the warm measurement. This qualification covers the tested replica
  sets, not sharding, mixed-version writers, or joined `in_document`.
