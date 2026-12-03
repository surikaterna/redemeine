# Large sailing overviews: indexed reads vs `$lookup`

`redemeine-r2k9`, PR #185. Benchmark only, based on the primary-only joined reads
qualified in #184 (`f91879e`). Neither read variant is wired into the runtime.
For the matched write comparison with the two finds held fixed, see the
[one-line amendment benchmark](greenfield-sailing-amendment-benchmark.md).

## What was compared

- **Two finds:** Read whole membership rows by `_id`, union their prior targets
  with event-selected candidates in the client, then read the whole selected
  view rows by `_id`. Skip the view read for an empty union. The single-ID
  `find` has `limit: 1` and `singleBatch: true`, as in the store.
- **Lookup:** Seed a database-level aggregation with a literal request via
  `$documents` so a missing membership does not drop the request. Equality
  `$lookup` on membership `_id`, union and deduplicate, then unwind the
  *target IDs before* the indexed view `$lookup`. Select the first field
  from the match array (at most one match by unique `_id`); never return
  A/B/C in one BSON document. Keep
  membership metadata once, and keep an envelope for absent targets/empty
  requests. Both paths use simple collation and full view rows with no field
  projection. Each fetched view is BSON-decoded once; the lookup envelope is
  unpacked separately.
- **Read phase:** Time each path through `toArray()` (including every
  `getMore`), BSON decode and routing result assembly. The matched pair uses
  the same request and checks the same membership rows, deduplicated route,
  and SHA-256 over all original full view BSON bytes, outside the timer.
  Finds on multiple IDs and the aggregation cap the cursor batch at 8 rows;
  the server's BSON reply-byte limit still forces continuation for A/B/C.
  Primary selection uses named replica-set discovery, not `directConnection`.
  Reads use majority read concern and an explicit causal session with an
  established operation-time floor. An untimed command-monitor probe checks
  primary address, majority, `afterClusterTime` and cursor continuation for
  both paths. This isolates the two routing/view reads, not all reads of a
  hosted delivery (e.g. reconciliation of edited membership or separate
  source markers).
- **Rabbit-to-ACK phase:** A separate, benchmark-only consumer receives a
  persistent RabbitMQ delivery, reads one overview using the selected path,
  changes only one order-line quantity, and writes the **entire** state with
  a revision guard. The same transaction also upserts a source marker and
  commits with majority/journaled write concern *before* calling `basic.ack`.
  Each trial restores the same starting row outside the timer. Both variants
  publish the same event bytes and an independent majority read checks the
  resulting view, marker and unchanged routing after each ACK; their durable
  BSON checksums must match. Publisher confirms and a channel-close/empty
  queue check gate the run. Timings stop at the ACK call, not the broker
  receiving the ACK. This is a representative write/reducer path, not a
  measurement of the hosted runtime or its other validation, history,
  deduplication, checkpoint, failure or recovery behavior.

## Corpus and controls

The corpus is deterministic and synthetic, not a sample of production state.
The benchmark uses two collections with only the default unique `_id_` indexes:
100,000 views (275,488,644 logical BSON bytes) and 100,010 membership rows
(9,378,587 bytes). Most views are a single small structured order (99,964
views, about 1 KiB each); 36 actual nested overviews carry the measured large
working set. No member embeds a copy of an order; a normal shipment route has
one target ID. There is one sampled single-sailing route per large overview,
not an edge for every embedded order. Order lines vary in count, commodity, identifiers, quantity,
packaging, dimensions and customs attributes. The values and compression
ratio are synthetic.

| Band | Orders/view | Full BSON/view (bytes) | Large views | Targets used per hot / rotating cell |
|---|---:|---:|---:|---:|
| ~1 MiB | 512–520 | 1,114,224–1,134,174 | 12 | 1 / 11 |
| ~4 MiB | 768–776 | 4,573,213–4,622,973 | 12 | 1 / 11 |
| ~8 MiB | 1,120–1,128 | 9,326,632–9,394,142 | 12 | 1 / 11 |

The large subset is 172.6 MiB of logical BSON; the rotating working sets
are 11.8, 48.3 and 98.2 MiB. This sizes the multi-MiB working set separately
from the index cardinality. The rotating cells use 11 positions per band in seeded shuffled cycles,
distinct from their hot IDs; the movement cell uses overlapping rotating
triples in the ~8 MiB band. Its prior `[A,B]` and event `[A,C]` deduplicate
to `[A,B,C]` (>16 MiB combined, individually valid). The missing case
combines an absent membership, a repeated present candidate, and an absent
view ID; the empty case has neither a prior route nor a candidate. Neither
case is included in the common single-target statistics.

100 timed matched pairs per read cell after 10–11 warmup pairs; 20 pairs
per Rabbit cell after 4 warmups. Blocks are sequential; variant order is
seeded and shuffled within blocks, not all A then all B. Latency percentiles
are nearest-rank observations, not estimates of production tails (with 20
samples, p99 is the observed maximum). Retained JSON includes each pair's
order, commands, frame sizes, and checksum, plus untimed `executionStats`.
The transparent loopback TCP tap streams application replies and counts
uncompressed Mongo OP_MSG frames; only discovery frames are rewritten for
local port translation. Wire counts exclude handshakes, TCP/IP headers and
untimed work. Timings include the same tap and local client decoding.

Mongo 6.0.27 and 8.0.14 ran one at a time in disposable, disk-backed,
single-member replica sets. The Mongo container is limited to 2 CPUs and
2 GiB (no container swap; 0.35 GiB WiredTiger cache, 256 MB configured oplog).
The optional RabbitMQ 4.1.4 container is limited to 1 CPU and 512 MiB.
Host: AMD Ryzen 7 9800X3D, 16 logical CPUs, ~60 GiB RAM, Linux, Docker
loopback, Node 24.21.0 / MongoDB driver 6.18.0. No forced eviction, external
round-trip delay, concurrent writers, realistic replication network,
sharding, recordings, or sizing beyond 36 large views; rotating is not
cold. Distinct hot/rotating pools also do not imply different persistent
storage layouts in production.

## Read phase

The one-sailing rows are the common amendment case. A different request
count does not imply a different number of server index probes or less
full-state data. **`$lookup` removed one command but did not materially
improve single-sailing median latency on loopback.** Across both versions
and both localities, its p50 was within −0.03 to +0.86 ms of the two-find
p50. The 4 MiB tails varied by case and version; there was no consistent
tail win. These results do not tell us how a remote primary's round trip
would change the trade-off.

| Mongo | Case | Two finds p50 / p95 / p99 (ms) | `$lookup` p50 / p95 / p99 (ms) | Client CPU p50 (ms), finds / lookup |
|---|---|---:|---:|---:|
| 6.0.27 | ~1 MiB hot | 5.75 / 6.03 / 6.20 | 5.78 / 6.04 / 6.32 | 5.52 / 5.32 |
| 6.0.27 | ~1 MiB rotating | 5.76 / 6.22 / 7.57 | 5.83 / 6.58 / 10.35 | 5.50 / 5.35 |
| 6.0.27 | ~4 MiB hot | 23.69 / 33.32 / 40.65 | 24.28 / 27.59 / 28.67 | 27.51 / 27.70 |
| 6.0.27 | ~4 MiB rotating | 23.75 / 40.00 / 40.60 | 24.59 / 29.47 / 39.44 | 27.44 / 27.88 |
| 6.0.27 | ~8 MiB hot | 50.25 / 52.18 / 52.77 | 51.11 / 52.46 / 54.05 | 66.43 / 64.44 |
| 6.0.27 | ~8 MiB rotating | 50.33 / 52.70 / 56.71 | 50.74 / 53.46 / 56.34 | 67.72 / 63.09 |
| 6.0.27 | Move, 3 × ~8 MiB | 148.43 / 154.63 / 182.74 | 150.46 / 158.21 / 183.26 | 193.79 / 195.73 |
| 6.0.27 | Absent membership + candidates | 5.82 / 7.82 / 10.96 | 5.91 / 6.47 / 7.60 | 5.51 / 5.41 |
| 6.0.27 | Empty | 0.17 / 0.28 / 0.34 | 0.31 / 0.48 / 0.53 | 0.10 / 0.12 |
| 8.0.14 | ~1 MiB hot | 5.88 / 6.25 / 7.31 | 5.88 / 6.42 / 8.16 | 5.65 / 5.56 |
| 8.0.14 | ~1 MiB rotating | 5.98 / 6.67 / 7.06 | 5.95 / 6.95 / 11.25 | 5.74 / 5.59 |
| 8.0.14 | ~4 MiB hot | 24.67 / 28.47 / 40.04 | 25.31 / 29.69 / 41.46 | 29.11 / 30.24 |
| 8.0.14 | ~4 MiB rotating | 24.45 / 28.74 / 40.25 | 24.47 / 39.92 / 40.62 | 29.03 / 27.88 |
| 8.0.14 | ~8 MiB hot | 52.60 / 55.11 / 60.66 | 52.80 / 54.82 / 66.19 | 65.25 / 71.78 |
| 8.0.14 | ~8 MiB rotating | 52.74 / 54.44 / 55.57 | 52.84 / 55.21 / 55.78 | 74.36 / 63.87 |
| 8.0.14 | Move, 3 × ~8 MiB | 156.35 / 187.15 / 189.53 | 157.07 / 185.15 / 189.93 | 206.58 / 207.99 |
| 8.0.14 | Absent membership + candidates | 5.99 / 6.31 / 6.48 | 5.93 / 6.19 / 6.39 | 5.71 / 5.56 |
| 8.0.14 | Empty | 0.16 / 0.27 / 0.45 | 0.30 / 0.48 / 0.61 | 0.10 / 0.12 |

### Wire and query work

Exact application Mongo wire bytes were the same on both Mongo versions.
Each pair matched full read output. Single-target cases (hot or rotating)
save one `find` for about 500 extra request bytes and 183–184 fewer reply
bytes. The movement case returns 28,077,659–28,082,215 full view BSON bytes
and **both** variants issue and consume two `getMore`s. For rotating singles,
request bytes are 723–725 / 1,225–1,227 (finds / lookup); the same 183–184
byte reply saving per pair applies to each target.

| Case | Commands (finds → lookup) | Request bytes (finds → lookup) | Reply bytes (finds → lookup) |
|---|---:|---:|---:|
| ~1 MiB hot | 2 → 1 | 723 → 1,225 | 1,114,864 → 1,114,680 |
| ~4 MiB hot | 2 → 1 | 723 → 1,225 | 4,573,781 → 4,573,597 |
| ~8 MiB hot | 2 → 1 | 723 → 1,225 | 9,327,300 → 9,327,116 |
| Move, 3 × ~8 MiB | 4 → 3 | 1,243–1,245 → 1,736–1,737 | 28,078,716–28,083,273 → 28,078,612–28,083,171 |
| Absent membership + candidates | 2 → 1 | 761 → 1,274 | 1,114,773 → 1,114,617 |
| Empty | 1 → 1 | 374 → 1,217 | 238 → 267 |

Untimed `executionStats` checked one request per cell. Both foreign stages
use `_id_` (zero collection scans); all probes with matches explicitly
reported that index. The finds show `IDHACK` on Mongo 6 and
`EXPRESS_IXSCAN` on Mongo 8 for single IDs, and `FETCH`/`IXSCAN` for the
multi-ID views. Counts below are docs / keys examined, not matched rows
sent to the client; the empty lookup can probe for a null key.

| Case | Find members | Find views | Lookup members | Lookup views |
|---|---:|---:|---:|---:|
| One sailing (any band/locality) | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| Move | 1 / 1 | 3 / 5 | 1 / 1 | 3 / 3 |
| Absent membership + candidates | 0 / 0 | 1 / 2 | 0 / 0 | 1 / 1 |
| Empty | 0 / 0 | not sent | 0 / 0 | 0 / 1 (6), 0 / 0 (8) |

The pipeline completed with `allowDiskUse: false`; these lookup stages
did not expose a `spills` counter. Through the timed blocks, WiredTiger
read just 2 / 1 pages into cache (Mongo 6 / 8), so this is not evidence
about storage-bound reads. Block-end WiredTiger occupancy was 153–259 /
111–260 MiB, mongod RSS 527–560 / 483–636 MiB, and client maximum RSS
553 / 549 MiB. The Mongo container used 3.66 / 3.13 CPU-seconds summed
across mixed blocks (no cgroup CPU throttling); this includes background
and probe work and cannot attribute server CPU to either variant.
Client CPU includes the relay, decoding and GC, may span threads, and
does not include the untimed checksums.

## Rabbit-to-ACK phase

These are paired observations of one synthetic line amendment, not the
five-command hosted-runtime measurement in #184. The write command's
request size is application Mongo wire traffic, not WiredTiger page,
journal, or replication bytes.

| Mongo | One sailing | Finds receive-to-ACK p50 / p95 / p99 (ms) | `$lookup` receive-to-ACK p50 / p95 / p99 (ms) | Publish-to-ACK p50 (ms), finds / lookup |
|---|---|---:|---:|---:|
| 6.0.27 | ~1 MiB hot | 19.61 / 22.47 / 22.48 | 19.56 / 21.43 / 21.47 | 37.97 / 37.86 |
| 6.0.27 | ~4 MiB hot | 72.26 / 159.73 / 358.44 | 72.42 / 107.72 / 128.70 | 72.77 / 72.89 |
| 6.0.27 | ~8 MiB hot | 158.50 / 192.61 / 196.38 | 149.73 / 198.59 / 200.96 | 159.00 / 150.22 |
| 8.0.14 | ~1 MiB hot | 23.73 / 71.30 / 133.31 | 18.39 / 65.48 / 135.88 | 38.94 / 38.92 |
| 8.0.14 | ~4 MiB hot | 73.52 / 196.93 / 341.56 | 76.19 / 240.60 / 508.94 | 74.07 / 76.68 |
| 8.0.14 | ~8 MiB hot | 159.63 / 830.21 / 1,445.68 | 151.24 / 271.93 / 364.19 | 160.16 / 151.71 |

Five Mongo commands (`find`, `find`, `update`, `update`, `commitTransaction`)
became four (`aggregate`, `update`, `update`, `commitTransaction`). Both paths
sent the same write payload and command sizes. All durable checksums matched.
The ~8 MiB lookup median was about 8–9 ms lower in these small ACK runs;
that did not show up in the larger isolated read samples. The ACK results
do not establish a causal latency win or a tail advantage; in particular
Mongo 8 had large outliers. The event byte count is the AMQP message body,
not the broker/TCP envelope.

| One sailing | Event bytes | Full BSON state bytes written | View `update` request bytes |
|---|---:|---:|---:|
| ~1 MiB hot | 171 | 1,114,215 | 1,114,727 |
| ~4 MiB hot | 173 | 4,573,132 | 4,573,644 |
| ~8 MiB hot | 174 | 9,326,651 | 9,327,163 |

## Reproduce

From the repository worktree with Docker and the locked workspace
dependencies:

```bash
mise exec node@24.21.0 pnpm@11.9.0 -- pnpm install --frozen-lockfile
b=packages/projection-runtime-store-mongodb/integration/lookup-benchmark
out=/tmp/opencode/r2k9/final
mkdir -p "$out"
for v in 6.0.27 8.0.14; do
  mise exec node@24.21.0 -- bash "$b/run.sh" "$v" >"$out/mongo${v%%.*}.json" || exit
done
for v in 6.0.27 8.0.14; do
  LOOKUP_PHASE=ack mise exec node@24.21.0 -- bash "$b/run.sh" "$v" >"$out/ack${v%%.*}.json" || exit
done
node "$b/summarize.mjs" "$out"/{mongo6,mongo8,ack6,ack8}.json
```

The runner removes only its own containers and volumes, and stores the
corpus on the Docker disk volume, not in `/tmp`. Only telemetry receipts
are written to the output path. `LOOKUP_PAIRS` overrides the measured pair
count for quick smoke runs.

| Local receipt | SHA-256 |
|---|---|
| `mongo6.json` | `9754b50fec885d97ac926ac165912ac2adbd0e9a991a7b1516873e3194d891cb` |
| `mongo8.json` | `c74aeb6844644782561f620f52beb6e0c701e8b3cab48f3686c211abd6b5b8f8` |
| `ack6.json` | `6a64cc0625af45ab180c14e6c6b97ff5ba00dfc80b49df40a2e47a43813be468` |
| `ack8.json` | `9a9e7bb9d4b7a7de0d11c69e72e87dea1c082d7bf0416c9c126b44815636b778` |
