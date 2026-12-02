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
replays without applying twice and completes the reverse membership change.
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
