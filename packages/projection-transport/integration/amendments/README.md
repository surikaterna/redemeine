# Nested Sailing amendment controls (redemeine-50t2.35)

Standalone, informational only. From the root with Node 24, pnpm 11.9, Docker
and GNU timeout, after `pnpm install --frozen-lockfile`:

```sh
pnpm exec turbo run build --filter=@redemeine/projection-transport
BACKLOG_PORT=38535 BACKLOG_COUNT=100 bash packages/projection-transport/integration/amendments/run.sh > /tmp/amendments.jsonl
```

Use the launcher, never an existing deployment. It follows the [.23 stack](../backlog/README.md)
with four consecutive loopback ports, disposable Rabbit and three co-located Mongo
members (256 MiB WiredTiger each). `REDEMEINE_MONGO_MAJOR=6` selects 6 instead of 8.
Cases run sequentially with a fresh process (768 MiB V8 old-space limit, 600 s timeout),
database, owner and queue. `AMENDMENT_SIZE=1120` or `500` selects just one size;
append space-separated case names to select/reorder. Defaults: both sizes, all four
cases, 20 warmups plus 100 measured deliveries (10–200 measured allowed). Keep
receipts outside the worktree. Cold seeds and verifies one document at a time.

Each preexisting Sailing has 500 or 1120 synthetic Orders with booking information
and four lines each with nested cargo. Only active Orders have preseeded join
memberships. An Order event addresses one array slot, checks identity and prior
quantity, and changes only the third line's quantity. No source loading, padding,
search cost, fanout, membership churn or inserts in the timed path.

| Case | Round-robin schedule including warmups |
| --- | --- |
| hot | One Order repeatedly amends the middle Order of one Sailing. |
| cold | A previously unseen Order and preseeded Sailing every delivery; worker-cold, **not** cold disk or Mongo cache. |
| rotating | Eight distinct Order/Sailing pairs, reuse distance eight deliveries. |
| shared | Sixteen distinct Order streams at spaced positions in the same Sailing. |

Use the [.23 measurement boundaries](../backlog/README.md): confirmed persistent
backlog before start, classic queue, credit/delivery/definition concurrency 1/1/1,
inline progress, history off. JSONL includes ACK-call throughput and nearest-rank
p50/p95/p99 receive-to-local-ACK-call and inter-ACK-call milliseconds, not queue
residence or broker confirmation. `mongoOpMsg` counts actual application frames
and request/reply bytes by command over measured deliveries, not TCP or replication.
`seedViewBytes` is calculated seed BSON, **not** traffic. `cpuMicros` is process
user/system CPU between timing callbacks at the final warmup and final measured
ACKs. RSS/heap samples at warmup boundary, every ten ACKs and drain include Node
harness, proxies and GC effects (including seed allocations), not container costs
or continuous peaks. Proxies buffer full frames and can materially distort timing.

Require fresh contiguous ACKs, matching ACK frames, no ready/dead messages or
consumers after shutdown, clean owner, and majority-read equality of all nested
state, revisions, inline source positions, unchanged memberships and empty history.
Expected visits per stream come from the schedule including warmups. Independent
line updates commute: this checks lost updates, not cross-stream ordering safety.

For confirmed-state reuse and #189, run unchanged controls first, then vary only
one optimization at a time with the same machine, versions, sizes, credit and
counts. Repeat in counterbalanced order on an idle host without parallel loads.
Compare find reply and update request bytes per measured ACK separately alongside
CPU, memory and tails; record cache capacity and eviction policy. Cold still needs
initial reads; a cache hit alone need not shrink writes. Eight targets may fit in
cache. Short-run p99 can be a single observation. No speed gate, cache correctness
proof, failure/recovery coverage or production traffic inference.
