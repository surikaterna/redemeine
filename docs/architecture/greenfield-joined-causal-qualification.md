# Greenfield joined causal-read qualification — PR #184

This compares milestone `redemeine-9hxs.1` with PR #183 at `938575f`, not with
the legacy projection transport. The comparison uses the [same Rabbit-to-ACK
fixture and measurement boundaries](greenfield-projection-qualification.md) on
RabbitMQ 4.1.4 and both supported three-member Mongo replica sets. It uses no
MongoDB 8-specific batching, server-side joins, or profile selection.

## Reproduce

From clean checkouts of the baseline and this implementation, use Node 24 and
pnpm 11. Run the existing stack runner on each version, to distinct receipt paths:

```sh
pnpm install --frozen-lockfile
REDEMEINE_MONGO_MAJOR=6 GREENFIELD_RECEIPT=/tmp/greenfield-6.json pnpm run test:projection-greenfield
REDEMEINE_MONGO_MAJOR=8 GREENFIELD_RECEIPT=/tmp/greenfield-8.json pnpm run test:projection-greenfield
```

By default the runner verifies ten warmup and 100 measured deliveries per cell.
The receive-to-`basic.ack`-call timings are descriptive, not a latency gate or a
broker-confirmation measurement. `commandOrder` identifies emitted commands
and their exact database/namespace, logical roles, and item counts; `byCommand`
aggregates the physical commands, item counts, request/reply BSON and Mongo
frame bytes and retained view bytes. A batch of three views is one command,
not three commands. Inline markers are part of those view items.

## Exact warm joined profile

`E` = `engine`, `V` = `views`, `C` = `changes`, `W` = `admin.commitTransaction`
with majority+journal. Joined reads are standalone primary majority `find`s
using one causal session and the driver's `afterClusterTime`; the fixture also
checks the same `lsid` across each turn and the causal floor across turns.

| Vector | Inline/off in exact order | With history | With own-record |
|---|---|---|---|
| Single replace | `V.find E.find[members] V.find[existence] V.update E.update[members] W` | `C.insert` before `W` | Insert `E.find[cursor]` after the full view read; add one cursor item to `E.update` |
| Single route | `E.find[members] V.find V.update` | `C.insert W` | Add `E.find[cursor]` after the view read and `E.update[cursor] W` after the view update |
| Single clear | `E.find[members] V.find V.update E.delete[members] W` | `C.insert` before `W` | Add `E.find[cursor]` after the view read and `E.update[cursor]` before `E.delete` |
| Empty route | `E.find[members]` | No change | No change |
| Sailing `[A,B]`↔`[A,C]` | `E.find[members] V.find V.update E.update[members] W` | `C.insert` before `W` | Add `E.find[cursor]` after the view read; add three cursor items to `E.update` |
| Sailing changed recipient | Same as sailing, only one view write | `C.insert` before `W` | Same as sailing, with one rather than three cursor write items |
| Sailing duplicate | `E.find[members] V.find` | No change | Add `E.find[cursor]` after the view read |

When both optional columns apply, there is only one `W`. In sailing the view
read includes three candidates; on changed-recipient replay only `D` is written.
All view, membership, marker and optional history writes remain in the original
atomic transaction when the plan requires one. Direct-only command sequences
are unchanged, including two commands for the existing inline/off route.
The ordinary raw-store constructor still uses the original read-only snapshot
transaction for multi-command decisions.

The first joined turn of an owner epoch adds one primary linearizable point
read to establish its causal floor. It is checked on the first warmup, not timed
as a steady-state sample, and is not a startup probe. A cold empty route therefore
uses two commands; a warm empty route uses one. Reconnect and election within
the same epoch keep the session, while a clean successor re-establishes the floor.

## Failure gates

The joined gates inject a failed first causal barrier and a failed `_id`-only
presence read discovered inside a callback; neither may send a write or ACK.
An actual stepdown elects a different primary, then the original owner session
replays without applying twice, ACKs an empty route using one primary read, and
completes the reverse membership change. The test confirms the old endpoint is
a secondary. With that endpoint pinned (`directConnection=true`), the service
refuses to open: the duplicate, empty route and pending mutation all stay
unconsumed and durable state does not change.
After clean release, a new owner recovers the last commit offline; its barrier
makes the read observe durable prior state without rewriting it.

Replication is also paused before the joined write. An unresolved transaction
blocks new admission and owner acquisition, and old majority state contains none
of the view/member/marker/history changes. On recovery only the original commit
is retried (same `lsid` and `txnNumber`); actual Rabbit redelivery is a read-only
duplicate. `SIGKILL` after a majority joined commit but before the ACK leaves a
durable atomic result, a broker redelivery and a held epoch that refuses a
successor. The inherited direct-only before/after-majority crash checks and
raw-store snapshot/rollback suite remain separate gates.

## Original measurement (before topology validation)

The measurements use Node 24.21.0 / pnpm 11.9.0. Command orders, items and
byte totals match across the two Mongo majors for each revision. The entries below are
**commands/physical write items; request/reply BSON bytes per delivery**.

These historical measurements pinned the wire tap to the selected primary.
The fixed fixture uses taps for all advertised members; it translates only
discovery replies and leaves measured application traffic unmodified. The new
topology does not send the pinned client's `primaryPreferred` metadata.

| Warm vector | Inline/off | Inline/on | Own-record/off | Own-record/on |
|---|---|---|---|---|
| Existing direct | 2/1; 984/1,657 unchanged | 4/2; 2,359/2,008 unchanged | 6/2; 2,669/2,451 unchanged | 7/3; 3,675/2,660 unchanged |
| Empty route | 2/0 → 1/0; 796/356 → 433/214 | same | same | same |
| Sailing, either direction | 6/4 → 5/4; 3,177/4,938 → 2,846/4,796 | 7/5 → 6/5; 4,776/5,147 → 4,445/5,005 | 7/7 → 6/7; 4,368/5,351 → 4,069/5,209 | 8/8 → 7/8; 5,967/5,560 → 5,668/5,418 |

Example per physical command: sailing `[A,B]`→`[A,C]`, own-record/history on,
normalized per delivery from 100 samples. The two engine reads and, at the
baseline, the two commits are shown together by physical command; the receipt's
`commandOrder` disambiguates member vs cursor reads and read vs write commits.

| Namespace and command | Commands/write items | Request/reply BSON bytes | Request/reply Mongo frame bytes |
|---|---|---|---|
| `green_sailing_3.engine.find` | 2/0 | 1,052/895 → 1,033/895 | 1,094/937 → 1,075/937 |
| `green_sailing_3.views.find` | 1/0 | 371/3,724 → 403/3,724 | 392/3,745 → 424/3,745 |
| `green_sailing_3.views.update` | 1/3 | 1,033/224 | 1,054/245 |
| `green_sailing_3.engine.update` | 1/4 | 1,288/224 | 1,309/245 |
| `green_sailing_3.changes.insert` | 1/1 | 1,599/209 | 1,620/230 |
| `admin.$cmd.commitTransaction` | 2/0 → 1/0 | 624/284 → 312/142 | 666/326 → 333/163 |

The full-view bytes are unchanged (3,648 inline, 3,501 own-record per sailing
delivery). The same AMQP workload carries 34,520 body bytes in 100 turns to
`[A,C]` and 34,120 body bytes in 100 turns to `[A,B]`; the ACK frames total
2,100 bytes in each direction's sample set. Removing the read commit does not
remove any application items or change the write batching.

## Receive-to-ACK-call latency

Each cell is baseline → milestone **p50/p95/p99 in ms**. All measured sailing
and empty-route quantiles improved in these runs; the unchanged direct control
was mixed, including slightly worse median and p95 in both inline modes. These
are local serialized measurements, not a production latency or throughput claim.

| Mongo major | Mode | Existing direct | Empty route | Sailing to `[A,C]` | Sailing to `[A,B]` |
|---|---|---|---|---|---|
| 6 | Inline/off | 1.940/2.121/2.482 → 1.944/2.126/2.189 | 1.529/1.708/1.885 → 0.336/0.422/0.459 | 3.680/4.043/4.429 → 2.333/2.674/2.797 | 3.639/4.037/4.118 → 2.352/2.648/3.097 |
| 6 | Inline/on | 2.111/2.318/2.455 → 2.129/2.383/2.454 | 1.430/1.640/2.001 → 0.306/0.367/0.417 | 3.753/4.196/4.501 → 2.405/2.823/3.163 | 3.763/4.245/4.900 → 2.405/2.806/2.943 |
| 6 | Own/off | 3.913/4.287/4.672 → 3.485/3.724/3.842 | 1.593/1.771/1.793 → 0.301/0.379/0.470 | 4.020/4.529/4.780 → 2.454/2.885/2.944 | 3.946/4.502/5.226 → 2.400/2.870/2.904 |
| 6 | Own/on | 3.507/4.059/4.426 → 3.238/3.553/3.593 | 1.503/1.757/1.851 → 0.296/0.395/0.643 | 3.866/4.382/4.681 → 2.559/3.121/3.211 | 3.883/4.276/4.341 → 2.560/3.145/3.467 |
| 8 | Inline/off | 1.952/2.178/2.440 → 1.965/2.210/2.448 | 1.547/1.672/1.841 → 0.323/0.416/0.490 | 3.510/3.903/4.022 → 2.360/2.773/2.922 | 3.469/3.795/3.916 → 2.358/2.795/2.861 |
| 8 | Inline/on | 1.953/2.210/2.710 → 2.027/2.258/2.547 | 1.419/1.569/1.664 → 0.292/0.350/0.376 | 3.578/3.956/4.139 → 2.287/2.668/2.792 | 3.561/4.059/5.853 → 2.299/2.719/2.812 |
| 8 | Own/off | 3.025/3.331/4.119 → 3.020/3.489/3.840 | 1.360/1.481/1.552 → 0.283/0.348/0.532 | 3.544/3.934/4.087 → 2.456/3.042/3.805 | 3.568/3.903/4.035 → 2.438/2.911/3.905 |
| 8 | Own/on | 3.152/3.395/3.820 → 3.092/3.405/3.494 | 1.433/1.564/1.642 → 0.275/0.311/0.335 | 3.757/4.436/5.409 → 2.599/3.116/3.297 | 3.801/4.333/6.350 → 2.527/3.185/4.211 |

### Receipt provenance

All four runs passed their real-stack checks from clean checkouts. Each receipt
includes the 32 measured cells and the scenario names of the passing fault gates.
The milestone receipts include the joined failure, election, recovery, unknown
commit and process-death gates described above.

| Profile | Mongo | Measured revision | Receipt SHA-256 |
|---|---|---|---|
| PR #183 | 6.0.27 | `938575f` | `08d2fb841d56d0350a4a8fd74abf0495f8a110250d8efabe9b934abd25413339` |
| PR #183 | 8.0.14 | `938575f` | `3436e7e99a2f3e876b4de1cb6fa78cc3ca2ef9785c300459971ab4806cfdadc0` |
| PR #184 milestone | 6.0.27 | `ca2b886` | `905147d55ffbd83ec41d6553898924339ea2baccbaa67b94ed79db439738df3e` |
| PR #184 milestone | 8.0.14 | `ca2b886` | `db7d374a35cdaae9e48cc4e328a0e6bd5a6ce596a1fb59941a16ca5e66fedb77` |

## Replica-set discovery requalification

The discovery-enabled runner matched all 32 warm command orders, role and write
item counts, reply bytes, and Rabbit bytes on both Mongo majors. Each Mongo
request is 49 bytes smaller because the driver no longer sends the pinned
client's `primaryPreferred` field. The command gates still require two commands
for direct inline/off, five for sailing inline/off, and one for an empty route.
The driver handles discovery through its existing monitoring, not a per-turn
probe. The historical latency table above is not a like-for-like comparison of
pinned versus discovery-enabled clients.

The final code and test revision `7f52f50` passed `GREENFIELD_MEASURED=6`
from clean checkouts on both versions, including `rejectPinnedSecondary` and
`joinedElectionAndHandoff`. Per-delivery command, item and Mongo byte counts
matched the 100-sample discovery runs.

| Mongo | Clean smoke receipt SHA-256 |
|---|---|
| 6.0.27 | `b86c8f2168b208e853f5d1874bb56af79b123c29b4ae7d85ef22559bc00152d4` |
| 8.0.14 | `19e3242120a33a35a5c6690386b1e91d7c912de681a0eb0366bf4c3a3fe06af0` |
