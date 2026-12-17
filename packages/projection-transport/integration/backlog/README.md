# Preloaded projection backlog (#183, redemeine-50t2.23)

From the repository root with Node 24, pnpm 11.9, Docker and `timeout`:

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@redemeine/projection-transport
BACKLOG_COUNT=1000 bash packages/projection-transport/integration/backlog/run.sh > backlog.jsonl
```

Use an output path outside the worktree for a clean revision stamp. `BACKLOG_COUNT`
defaults to 500 measured messages (10–20000), plus 20 warmups. Optional arguments
select cases in order, e.g. `shared hot hot shared`. Defaults are `hot disjoint shared sailing`.
Pass `--list` first to inspect the plan without starting services. `BACKLOG_PORT` starts four
loopback ports (default 37234); `REDEMEINE_MONGO_MAJOR` selects 8 or 6. Use the
shell launcher, not `run.ts` against existing services. It creates a disposable
network, three co-located Mongo members (256 MiB WiredTiger cache each), and
Rabbit with two schedulers and strict queue-type equivalence. Each case uses
a new Node process, database, queue and owner directory on that same stack.

All messages are synthetic, persistent, one event per commit. The publisher
honors backpressure, waits for confirms and checks the **entire** ready count
with zero consumers before consumption. No timed publishing, source insertion,
or per-message oracle queries. One durable classic queue, default prefetch one, one
in-flight delivery at that default, one definition (no parallel definition work), inline progress,
history off, 16 KiB message limit. These are separate settings, not a concurrency sweep.

| Case | Work and durable check |
|---|---|
| hot | One Order stream incrementing an existing target. |
| disjoint | Round robin over 16 Order streams with distinct targets. |
| shared | Same streams sharing one target. Both multi-stream cases require the next target-local ordinal in the handler. |
| sailing | One Order stream alternating A,B → A,C → A,B. Update the old/new union, with 64 KiB synthetic string in each view including untouched D. |

Greenfield compares majority-read states, revisions, all inline source positions,
membership and absence of history against a serial fold including warmups.

Each JSON line reports nearest-rank percentiles in ms. Throughput divides measured
greenfield ACKs by wall time from the final warmup ACK call to the final measured ACK call
(monotonic clock). Inter-ACK intervals include dispatch gaps. Receive-to-ACK
starts at worker delivery entry, ends just
before the local ACK call, and excludes queue residence and broker confirmation.
Separately require fresh contiguous delivery tags and one ACK each, matching AMQP basic.ack frame count,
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
independent delivery sweeps only where the runner safely supports them.

## Raw credit experiment (redemeine-50t2.26)

```sh
BACKLOG_CREDITS='1 2 10 25 50' BACKLOG_COUNT=1000 \
  bash packages/projection-transport/integration/backlog/run.sh credit hot sailing
```

`credit` runs the fault matrix once, at all five settings. Other cases run once
per listed credit. The source-only symbol used here is
not exported by either package entry point. Greenfield production stays at **1**. For greenfield, neither
delivery nor definition execution width changes. `queueWaitMs` measures raw
callback to head start; `turnMs` includes decode through the local settlement
call. `ackToStartMs` includes telemetry. Session raw peaks include warmups; external and
array-buffer samples overlap and must not be added together.

The launcher sets and checks Rabbit `max_message_size=65536` **before** loading
the empty broker. Never infer that bound from the worker decode limit: amqplib
already has the whole body. Previously queued or imported messages must also
meet the broker bound. Retained raw bodies including the head are limited to
P × 65536 (3,276,800 bytes at 50). Without that provisioning, budget production
credit 1 against Rabbit's actual message limit (up to 512 MiB), plus properties,
framing, client buffers, decoded head, Mongo and GC. Account for queued turns,
slow I/O and retries in the consumer acknowledgement timeout.

Fault cases preload P+1. A held synthetic dispatch fills credit with 64 KiB
bodies and checks one ready successor, retry, exhausted pause/replay, offline
recovery and actual broker cancellation by queue deletion (no continuity claim
after deletion). Real Mongo increments check same-source effects and markers
after asymmetric client loss with an exclusive replacement refused, and after
the first basic.ack is dropped on the wire (both marker placements). Another
head can be admitted before socket loss is observable. Replay checks exact IDs,
redelivery flags and channel-local tags. This is scoped to the pinned, strictly
declared nonpriority classic broker with one ordered producer and no other
readers, expiry, overflow or queue recreation, not a general requeue guarantee.

## Live matched trials

The [historical observations](MATCHED.md) include indexed controls. For the
original prefetch sweep and matched order use the [pinned recipe](../../../../docs/architecture/projection-historical-controls.md),
not the live launcher.

```sh
B=packages/projection-transport/integration/backlog/run.sh
bash "$B" --list smoke
bash "$B" --list matrix
```

Omit `--list` only for authorized trials. `smoke` has 10 cases including both
proofs. `matrix` runs 73 cells, then their exact reverse, one process per cell.
`BACKLOG_FROM` is matrix-only (1–146) and resumes on a new stack;
record any interruption and retain failures. Never combine dirty or mixed-revision receipts.
One definition: `serial` D1 A1 and `window` D2 A1. Separately, two definitions over two collections:
`pair` D1 A1, `parallel` D1 A2, `chain` D2 A1. Only compare within the same group,
shape and P. P=1/2/10/25/50 except D2 needs P>=2. No D2 A2. D2 qualification is
source-only: exclusive ownership, no DDL, pre-existing plain _id-only collections,
immutable deterministic direct inline projections, no history. P50 D2 requests
`history`, `separate`, `both` and `joined` must remain serial; the latter uses
Sailing above and isn't a matched direct case. No runtime or default changes.

Each direct shape uses identical deterministic body bytes (SHA-256 of concatenated
warmup + measured bodies), Order amendments, state and touched IDs across variants.
Hot: one source. Disjoint/shared: 50 round-robin stream IDs with 50/one target ID(s).
Shared artificially maps distinct streams to the same Order ID; this is contention,
not a claim about aggregate identity in production. Check majority-read business state,
revision, per-source progress and untouched D against the serial count fold, plus
applicable cursors/patches. Greenfield checks measured direct write order
by revision, source marker and value. Greenfield trusts delivery, has no source
coverage or routine source I/O, and ACKs in order.

50 warmups touch all streams; drain and stop/cancel, preload a separate confirmed
batch, then time first measured callback through last ACK call. Greenfield opens a
fresh Rabbit session; D2 startup catalog probes are outside the interval. Report
aggregate matched OP_MSG pairs (including requests spanning earlier ACKs), not
per-delivery wire attribution. Sampled process memory includes fixtures and observers.
`queueWaitMs` is greenfield raw callback to decode; `turnMs` includes lane and
settlement-frontier waits. `peakDecodeToAckSlots` includes completed followers.
Direct `execution` measures first view find start through last view update success
(dispatch delay after decode start includes lane wait). `peakContexts` counts those
individual definition find-to-update spans; execution-to-ACK includes
frontier wait. Driver outstanding
view updates are distinct from simultaneous server work. Only `smoke` enables Mongo
test commands: it holds the first two updates during untimed warmup and requires
`currentOp` active on separate sessions at the expected targets for disjoint D2 and
sibling A2. Proof establishes capability, not a timed server concurrency fraction.
No ACK durability, recovery, general join speedup or retirement inference.
