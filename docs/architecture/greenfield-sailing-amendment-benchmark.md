# One-line amendment: full-state vs. field-level MongoDB writes

`redemeine-6qts`, PR #186, based on `f1c2e81` and the
[#185 lookup benchmark](greenfield-sailing-lookup-benchmark.md).
This is a benchmark projection, not a change to or measurement of the
hosted projection runtime.

## Result

The field update reduced the Mongo write phase from **1.12–9.40 MB
to 1,906–1,909 bytes**, including replies, the cursor update and the
commit. Both arms still issued five commands and two write items, and
the full BSON read and read frame sizes were identical within every pair.

Across both Mongo versions, field reduced the paired median
receive-to-ACK latency by **6–8 ms** at ~1 MiB, **27–31 ms** at ~4 MiB,
and **72–81 ms** at ~8 MiB. At ~8 MiB, the paired median reduction was
67–72 ms for the write transaction and 52–59 ms for the view update
alone. All 12 cells had a lower paired median ACK latency even when
split by which arm ran first. Paired ACK p99 did **not** consistently
favor field: several larger cells had large outliers, and reported
Mongo cgroup memory reached or approached its 2 GiB limit in some cells.
Neither establishes a production tail-latency result.

## What changed between the two arms

A persistent RabbitMQ delivery amends **one line quantity on one existing
order**. Both arms run the same two `_id` reads (membership, then the
deduplicated view target), fetch and decode the **whole** selected BSON
row, find the order and line by semantic identity, and run the same
reduction. Each synthetic membership key is a stable alias for the
selected shipment in its sailing (the order at 80% of the array);
the line within that order varies across pairs.

- **Full:** `$set` the complete reduced `state` and the next `revision`.
- **Field:** `$set` `state.orders.<index>.lineItems.<index>.quantity`
  and the same next `revision`. This is a numeric dotted array path, not
  an array filter, a generic BSON diff or a precomputed path. The indices
  found by the shared semantic search apply to the decoded revision.
  Correctness depends on all writers advancing the revision on any
  same-incarnation state change, including array reorders, and on a
  different incarnation after recreation.

Both use the same `_id`/`revision`/`incarnation` CAS, then the same
sequence-guarded update of an existing cursor in the **same transaction**.
Both require one modified view and one modified marker. ACK is sent only
after a majority/journaled commit; the receiver does not time the broker
receiving that ACK. The timed commands are two finds, two one-item
updates and one `commitTransaction` in each arm. The reads use primary,
majority and an explicit causal session; an untimed command-monitor probe
checks the read and commit settings, item counts and the transaction
boundary. No application history/change collection, hosted validation or
hosted dedupe logic is enabled in either arm. Mongo uses the same
WiredTiger cache and 256 MiB oplog settings in both arms.

## Matching and correctness

- The deterministic #185 corpus has 100,000 indexed views and 100,010
  indexed membership rows before adding test cursors. The timed single
  targets are the ~1/4/8 MiB bands with 512–520, 768–776 and 1,120–1,128
  orders, respectively. Hot uses one ID; rotating cycles through 11
  shuffled IDs disjoint from hot. Both finds examined one key and one
  row in each representative plan.
- Each Mongo version has six cells × 100 measured matched pairs, after
  8 hot or 11 rotating warmup pairs per cell. The same seed shuffles
  cell order, rotating targets and balanced full-first / field-first
  assignments within each cell. The same event body is delivered for
  both halves of a pair. Before **each** delivery (outside the timing),
  the harness restores the complete original row and preceding cursor.
  The new quantity is different from the restored one and both
  mutations must modify a row. This is serialized, warm/rotating
  access, not a cold-cache or concurrent-throughput experiment.
- For every trial, the timed preimage has the untouched full BSON hash;
  for every pair, both find request and reply frame sizes match exactly.
  Independent majority readback after ACK checks the raw BSON hashes
  for the complete expected view, cursor and unchanged route.
  The expected view is constructed separately from the positional
  fixture: only the quantity and revision may differ. The harness
  also hashes every non-cursor row in both indexed collections before
  and after all targeted views are restored, and checks all expected
  cursor IDs and values.
- Untimed negative probes apply in both arms: the same captured
  revision fails a replay; a replay with a fresh view revision and
  stale cursor aborts, rolling back a view write that had modified a
  row; a stale position after a reorder at a newer revision fails the
  revision guard; recreation with the original revision but a new
  incarnation fails the incarnation guard. Each rejected transaction
  leaves view, marker and route BSON unchanged. These are isolated
  store controls, not Rabbit retry/recovery or crash tests.

## Measurement and limits

See the [generated tables](greenfield-sailing-amendment-results.md).
The compressed raw receipts are checked into the repository under
`docs/architecture/greenfield-sailing-amendment-receipts/`.
Mongo byte counts are uncompressed loopback OP_MSG request and reply
lengths, including protocol overhead, not physical storage writes.
The write-phase total includes the view update, cursor update and
commit; the latter two have identical frame sizes pairwise. Transaction
time starts before `withTransaction` and ends on the commit reply.
View update time also includes driver encoding, wire and server work,
but not the cursor or commit. Receive-to-ACK includes message decoding,
both full reads, reduction, payload construction and the transaction.
The paired deltas are percentiles of **field minus full per pair**, not
differences between independently computed percentiles. Negative deltas
favor field; these are nearest-rank observations on one machine.

The shared identification timer measures the semantic array search.
Conversion only constructs the update object and, for Field, formats
the path; it excludes serialization (which is included in the write
timers). These tiny measurements include timer overhead and do not
estimate the cost of a runtime-generic patch planner or diff.
Client CPU covers publish through both publisher confirm and local ACK
call (including the proxy); Mongo cgroup CPU uses the same approximate
window. These counters include incidental activity. The streaming proxy
is present in both arms and contributes to absolute timings. Memory columns
show before/after cell snapshots, not peaks or per-arm allocation;
client RSS includes fixtures retained outside the timed handler, and
Mongo/Rabbit cgroup memory includes charged cache. The receipts also
retain throttling, client heap/RSS and client lifetime peak RSS.
No storage filesystem, journal byte, oplog byte, replication or
multi-node failover savings are inferred from the wire measurements.

## Reproduce

Run from the worktree with a local Docker Engine and Node v26.13.0 on
`PATH` for the runner. The recorded host was an AMD Ryzen 7 9800X3D with
60.5 GiB RAM, Linux x86-64 and Docker Engine 29.9.2; the locked MongoDB
driver was 6.18.0. The Mongo containers have 2 CPUs, 2 GiB and a
0.35 GiB WiredTiger cache; RabbitMQ 4.1.4 has 1 CPU and 512 MiB. MongoDB
is a single-node replica set. The launcher binds to ephemeral loopback
ports, creates its own disk-backed Docker data volume and removes only
its own containers and volumes.

```bash
mise exec node@24.21.0 pnpm@11.9.0 -- pnpm install --frozen-lockfile
b=packages/projection-runtime-store-mongodb/integration
out="$HOME/.local/state/redemeine-6qts"
mkdir -p "$out"
for v in 6.0.27 8.0.14; do
  major=${v%%.*}
  LOOKUP_PHASE=amendment LOOKUP_PAIRS=100 bash "$b/lookup-benchmark/run.sh" "$v" \
    > "$out/mongo$major.json" 2> >(tee "$out/mongo$major.log" >&2) || exit 1
done
node "$b/amendment-benchmark/summarize.mjs" "$out"/{mongo6,mongo8}.json
```

Docker image digests: Mongo 6
`sha256:03cda579c8caad6573cb98c2b3d5ff5ead452a6450561129b89595b4b9c18de2`;
Mongo 8
`sha256:6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792`;
RabbitMQ
`sha256:b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2`.

The two receipts contain 600 measured pairs each and identical corpus
and control hashes. SHA-256 of the committed gzip files:

| Receipt | SHA-256 |
|---|---|
| `mongo6.json.gz` | `379d596a2ceba2feeba7f829223790b30d8e3e3c6ad6d4906826ffeefe293ef8` |
| `mongo8.json.gz` | `b71d4e63e325b6f90ac3afefc7cf359c9a49f058ace335e3d038f2c088a2709e` |

Workspace checks with `mise exec node@24.21.0 pnpm@11.9.0 --`:
`pnpm run lint` passed (27/27 Turbo tasks, 24 cached) and
`pnpm run verify:workspace` passed (53/53 typecheck/build/test tasks,
48 cached). The new harness itself was exercised by the runs above.
The shared #185 runner also passed both `LOOKUP_PHASE=read` and
`LOOKUP_PHASE=ack` with `LOOKUP_PAIRS=2 bash "$b/lookup-benchmark/run.sh" 6.0.27`.
