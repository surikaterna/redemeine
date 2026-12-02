# Greenfield projection qualification — PR #183

This qualifies the [greenfield service](greenfield-projection-service.md), not the legacy delivery-I/O benchmark or production throughput. PR #182 measures the older accepted-baseline path; it is not replay, durability or latency evidence for this service.

## Reproduce

Use Linux, Node 24, pnpm 11, Docker, and `strace` (or set `GREENFIELD_STRACE` to its absolute executable path). The runner provisions disposable RabbitMQ 4.1.4 and a three-member Mongo replica set on loopback; the cluster is unauthenticated and unsuitable for production. Use isolated free ports (`REDEMEINE_MONGO_PORT` plus its next two ports, and `REDEMEINE_RABBIT_PORT`).

```sh
pnpm install --frozen-lockfile
REDEMEINE_MONGO_MAJOR=8 GREENFIELD_RECEIPT=/tmp/greenfield-8.json pnpm run test:projection-greenfield
REDEMEINE_MONGO_MAJOR=6 GREENFIELD_RECEIPT=/tmp/greenfield-6.json pnpm run test:projection-greenfield
GREENFIELD_MEASURED=6 GREENFIELD_RECEIPT=/tmp/greenfield-smoke.json pnpm run test:projection-greenfield
```

Default: ten warmups and 100 measured turns **per scenario and mode**; smoke: ten warmups and six measured. The receipt is written only on pass, to a new path. It contains exact ordered DB-qualified command signatures, logical roles, per-item writes, byte totals by physical command, one-way Rabbit body/ACK bytes and descriptive nearest-rank p50/p95/p99 in milliseconds. There is no latency threshold.

The measured application enters through the actual AMQP delivery callback; timing ends just before `basic.ack` is called locally. It excludes publication/setup, verification reads, and round-trip proof of broker settlement (AMQP ACK is one-way). The harness matches driver request IDs to the actual uncompressed OP_MSG request/reply frames on a loopback relay to the current primary of the real replica set. BSON counts sum payload documents, not OP_MSG section or wire headers; wire counts include those headers, but not TCP/IP overhead. The view-read subtotal counts embedded **full raw BSON rows**, including seeded untouched 1,024-byte binary fields, and not just returned `state`. Broker methods are also tapped: startup declarations, QoS and consume; exactly one Basic.Ack per warm delivery; close of channel and connection. Heartbeats, initial Mongo hello and `endSessions` are connection-level. Producer confirms, fixture seeding/verification, fault controls, the relays, `strace`, and the receipt itself are test harness I/O, not production service dependencies. In the actual host process the `strace` gate checks permitted connections and the three epoch-file fsyncs, one unlink, and no per-turn file activity.

## Expected command and item gates

Modes: inline/off, inline/on, own-record/off, own-record/on. `V` = projection DB `views`, `E` = `engine`, `C` = `changes`; `R/W` are `admin.$cmd.commitTransaction` for read proof/write publication. `E` holds **both** member lists and target cursors, not a second physical progress collection.

| Warm scenario | Inline/off in exact order | Adds with history | Adds with own-record |
|---|---|---|---|
| Existing direct Order | `V.find V.update` | `C.insert W` | `E.find[cursor] R` before writes; `E.update[cursor] W` |
| Single replace A→B | `V.find E.find[members] V.find[existence] R V.update E.update[members] W` | `C.insert` before `W` | `E.find[cursor]` after first `V.find`; +1 cursor in the existing `E.update` |
| Single route B | `E.find[members] V.find R V.update` | `C.insert W` | `E.find[cursor]` before `R`; `E.update[cursor] W` |
| Single clear B | `E.find[members] V.find R V.update E.delete[members] W` | `C.insert` before `W` | `E.find[cursor]` before `R`; `E.update[cursor]` before `E.delete` |
| Empty saved membership | `E.find[members] R` | none | none |
| Sailing `[A,B]`→`[A,C]` and reverse | `E.find[members] V.find R V.update E.update[members] W` | `C.insert` before `W` | `E.find[cursor]` before `R`; +3 cursor rows in the existing `E.update` |
| Sailing changed-recipient replay | `E.find[members] V.find R V.update E.update[members] W` | `C.insert` before `W` | `E.find[cursor]` before `R`; +1 cursor in the existing `E.update` |

`W` appears at most once per definition. Existing direct inline/off asserts majority `find`, majority+journal conditional single update including both revision and incarnation, no upsert, and no confirmation command. Sailing touches three views in one command, plus one member row and either three inline markers or three own-record cursors. No target, duplicate and changed-recipient deliveries have independent gates: empty only finds members and proves the snapshot; same-recipient replay does not write or read history; identical republished bytes after a primary attachment reroute and write only `D`, its marker, changed membership and, if enabled, a new immutable history receipt. The republish fixture is distinct from the broker redelivery in the lost-ACK gate. Command-gating all measured turns rejects any extra namespace, logical role, operation or write item.

## Real failure evidence versus measured fixtures

- The measured inputs are deterministic synthetic notifications/definitions, with existing views and controlled retained BSON. The transports, Mongo transactions, command bytes and state/receipt checks are real. This is serialized local receive-to-ACK-call latency, not application end-to-end capacity or proof about a source producer.
- On the real stack, the harness checks empty-DB startup and DLX, a TCP relay dropping an actual `basic.ack` before it reaches Rabbit followed by `redelivered=true` without a second application, partial completion across two real definitions, bounded explicit recovery using a supplied complete-commit fixture reader, exclusive drain and handoff, same-operation majority proof, and `SIGKILL` before the ACK both before and after the original write can be proven majority-visible.
- The process-kill test does **not** unlock the dirty epoch or ACK its pending broker message as production work. It verifies broker requeue and refusal to restart the same deployment, including after an initially local write becomes majority-visible. A same-process transaction can resume after retrying its original commit identity; an exhausted direct retry or lost session identity cannot.
- For real election/rollback, invalid stored records, BSON capacity boundaries and driver retry details, also run the separate Mongo gate on each supported major:

```sh
REDEMEINE_MONGO_MAJOR=6 pnpm --filter @redemeine/projection-runtime-store-mongodb run test:greenfield-mongo
REDEMEINE_MONGO_MAJOR=8 pnpm --filter @redemeine/projection-runtime-store-mongodb run test:greenfield-mongo
```
