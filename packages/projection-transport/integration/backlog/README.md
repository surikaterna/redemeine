# Preloaded projection backlog (#183, redemeine-50t2.23)

From the repository root with Node 24, pnpm 11.9, Docker and `timeout`:

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@redemeine/projection-transport
BACKLOG_COUNT=1000 bash packages/projection-transport/integration/backlog/run.sh > backlog.jsonl
```

Use an output path outside the worktree for a clean revision stamp. `BACKLOG_COUNT`
defaults to 500 measured messages (10–20000), plus 20 warmups. Optional arguments
select cases in order, e.g. `indexed hot hot indexed`. `BACKLOG_PORT` starts four
loopback ports (default 37234); `REDEMEINE_MONGO_MAJOR` selects 8 or 6. Use the
shell launcher, not `run.ts` against existing services. It creates a disposable
network, three co-located Mongo members (256 MiB WiredTiger cache each), and
Rabbit with two schedulers and strict queue-type equivalence. Each case uses
a new Node process, database, queue and owner directory on that same stack.

All messages are synthetic, persistent, one event per commit. The publisher
honors backpressure, waits for confirms and checks the **entire** ready count
with zero consumers before consumption. No timed publishing, source insertion,
or per-message oracle queries. One durable classic queue, prefetch one, one
in-flight delivery, one definition (no parallel definition work), inline progress,
history off, 16 KiB message limit. These are separate settings, not a concurrency sweep.

| Case | Work and durable check |
|---|---|
| hot | One Order stream incrementing an existing target. |
| indexed | Same logical direct increment under #182's indexed worker and real coordinator. Bootstrap first, install source before consume, periodic tail disabled as in `deliveryIoBenchmark`. Verify coverage, inline marker, state and untouched sentinel. |
| disjoint | Round robin over 16 Order streams with distinct targets. |
| shared | Same streams sharing one target. Both multi-stream cases require the next target-local ordinal in the handler. |
| sailing | One Order stream alternating A,B → A,C → A,B. Update the old/new union, with 64 KiB synthetic string in each view including untouched D. |

Greenfield compares majority-read states, revisions, all inline source positions,
membership and absence of history against a serial fold including warmups.
Indexed uses the existing direct durable assertions and majority reads. The hot
pair compares business work, not identical bytes or guarantees: envelope names,
state schema, source validation and coverage differ. Do not extrapolate to joins.

Each JSON line reports nearest-rank percentiles in ms. Throughput divides measured
ACKs by wall time from the final warmup ACK call to the final measured ACK call
(monotonic clock). Inter-ACK intervals include dispatch gaps. Receive-to-ACK
starts at worker delivery entry (indexed: channel adapter callback), ends just
before the local ACK call, and excludes queue residence and broker confirmation.
Separately require contiguous fresh ACKs, matching AMQP basic.ack frame count,
zero ready/dead messages and no consumer after shutdown. Not an ACK durability proof.

`mongoOpMsg` totals actual uncompressed request/reply frame bytes by command on
the worker's proxied primary connection over the timed interval, excluding hello,
setup and teardown, not replication or TCP overhead. Rabbit body bytes exclude
framing. RSS and heap used are sampled at the warmup boundary, every ten ACKs
and at drain; they include the harness, buffered inputs and wire proxies, not
container memory or a continuous high-water mark. Proxies affect latency.

This is a baseline, not a speed gate. Outstanding matrix: repeated randomized
orders and longer runs on both Mongo majors, history/own-record placement,
more payload sizes and membership fanouts, multi-definition dispatch, and
independent credit/delivery sweeps only where the runner safely supports them.
