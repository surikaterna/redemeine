# Greenfield projection qualification — PR #183

This qualifies the [greenfield service](greenfield-projection-service.md), not the legacy delivery-I/O benchmark or production throughput. PR #182 measures the older accepted-baseline path; it is not replay, durability or latency evidence for this service.

The results below are historical for PR #183. See the [PR #184 comparison](greenfield-joined-causal-qualification.md) for the current hosted joined profile.

## Reproduce

Use Linux, Node 24, pnpm 11, Docker, and `strace` (or set `GREENFIELD_STRACE` to its absolute executable path). The runner provisions disposable RabbitMQ 4.1.4 and a three-member Mongo replica set on loopback; the cluster is unauthenticated and unsuitable for production. Use isolated free ports (`REDEMEINE_MONGO_PORT` plus its next two ports, and `REDEMEINE_RABBIT_PORT`).

```sh
pnpm install --frozen-lockfile
REDEMEINE_MONGO_MAJOR=8 GREENFIELD_RECEIPT=/tmp/greenfield-8.json pnpm run test:projection-greenfield
REDEMEINE_MONGO_MAJOR=6 GREENFIELD_RECEIPT=/tmp/greenfield-6.json pnpm run test:projection-greenfield
GREENFIELD_MEASURED=6 GREENFIELD_RECEIPT=/tmp/greenfield-smoke.json pnpm run test:projection-greenfield
```

For the installed-package seed test, add `GREENFIELD_PACKED=1`. The consumer gate installs tarballs into a temporary project and processes a real Rabbit delivery through the hosted entry point with a reader bound by the independently imported worker package. Without live service URLs, the consumer gate validates admission and stops before owner acquisition.

Default: ten warmups and 100 measured turns **per scenario and mode**; smoke: ten warmups and six measured. The receipt is written only on pass, to a new path. It contains exact ordered DB-qualified command signatures, logical roles, per-item writes, byte totals by physical command, one-way Rabbit body/ACK bytes and descriptive nearest-rank p50/p95/p99 in milliseconds. There is no latency threshold.

The hosted Mongo qualification workflow runs the real smoke on both Mongo majors, with a 12-minute step limit and 30-minute matrix-job limit. A missing or empty greenfield receipt fails that matrix job. Successful cells retain `projection-greenfield-mongo-{6,8}-receipt` separately from the legacy artifacts for 14 days. The hosted run is a smoke gate, not a 100-sample timing run.

The measured application enters through the actual AMQP delivery callback; timing ends just before `basic.ack` is called locally. It excludes publication/setup, verification reads, and round-trip proof of broker settlement (AMQP ACK is one-way). The harness matches driver request IDs to the actual uncompressed OP_MSG request/reply frames on a loopback relay to the current primary of the real replica set. BSON counts sum payload documents, not OP_MSG section or wire headers; wire counts include those headers, but not TCP/IP overhead. The view-read subtotal counts embedded **full raw BSON rows**, including seeded untouched 1,024-byte binary fields, and not just returned `state`. Broker methods are also tapped: startup declarations, QoS and consume; exactly one Basic.Ack per warm delivery; close of channel and connection. Heartbeats, initial Mongo hello and `endSessions` are connection-level. Producer confirms, fixture seeding/verification, fault controls, the relays, `strace`, and the receipt itself are test harness I/O, not production service dependencies. In the actual host process the `strace` gate checks permitted connections and the three epoch-file fsyncs, one unlink, and no per-turn file activity.

## Expected command and item gates

Modes: inline/off, inline/on, own-record/off, own-record/on. `V` = projection DB `views`, `E` = `engine`, `C` = `changes`; `R/W` are `admin.$cmd.commitTransaction` for read proof/write publication. `E` holds **both** member lists and target cursors, not a second physical progress collection.

| Warm scenario | Inline/off in exact order | Adds with history | Adds with own-record |
|---|---|---|---|
| Existing direct Order | `V.find V.update` | `C.insert W` | `E.find[cursor] R` before writes; `E.update[cursor] W` |
| Plain attach B while A remains | `V.find E.find[members] V.find[existence] R V.update E.update[members] W` | `C.insert` before `W` | `E.find[cursor]` after first `V.find`; +1 cursor in the existing `E.update` |
| Plain route A,B | `E.find[members] V.find R V.update W` | `C.insert` before `W` | `E.find[cursor]` before `R`; `E.update[cursor]` with two rows before `W` |
| Plain detach A,B (each removes itself) | `E.find[members] V.find R V.update E.delete[members] W` | `C.insert` before `W` | `E.find[cursor]` before `R`; `E.update[cursor]` with two rows before `E.delete` |
| Empty saved membership | `E.find[members] R` | none | none |
| Sailing `[A,B]`→`[A,C]` and reverse | `E.find[members] V.find R V.update E.update[members] W` | `C.insert` before `W` | `E.find[cursor]` before `R`; +3 cursor rows in the existing `E.update` |
| Sailing changed-recipient replay | `E.find[members] V.find R V.update E.update[members] W` | `C.insert` before `W` | `E.find[cursor]` before `R`; +1 cursor in the existing `E.update` |

`W` appears at most once per definition. Existing direct inline/off asserts majority `find`, majority+journal conditional single update including both revision and incarnation, no upsert, and no confirmation command. Sailing touches three views in one command, plus one member row and either three inline markers or three own-record cursors. No target, duplicate and changed-recipient deliveries have independent gates: empty only finds members and proves the snapshot; same-recipient replay does not write or read history; identical republished bytes after a primary attachment reroute and write only `D`, its marker, changed membership and, if enabled, a new immutable history receipt. The republish fixture is distinct from the broker redelivery in the lost-ACK gate. Command-gating all measured turns rejects any extra namespace, logical role, operation or write item.

The 32 measured cells still use the same event inputs as `a3591d6`. Compare `plain.add / route / removeAll / empty` with the historical `single.replace / route / clear / empty`. Adding B stores `[A,B]` instead of `[B]`, with the same command and item counts. Routing and detaching now touch both documents, with two view writes/markers (one command per collection) and two targets per history receipt if enabled. Only plain inline/off routing needs a new command, the write transaction commit for two view writes. Detach still deletes one row after both handlers remove themselves. More retained BSON, state bytes and callback work are expected with increased fanout; there is no new fixed overhead for a given recipient count.

## Real failure evidence versus measured fixtures

- The measured inputs are deterministic synthetic notifications/definitions, with existing views and controlled retained BSON. The transports, Mongo transactions, command bytes and state/receipt checks are real. This is serialized local receive-to-ACK-call latency, not application end-to-end capacity or proof about a source producer.
- All four modes also exercise mixed public DSL routing, including shared Vessel recipients, materialization of a new Order candidate and replay for a new target. For the Meerkat P2 case, an absent nonmember cannot edit Port's member edge. An actual member's removal is faulted inside the Mongo transaction after its view operation; no partial state or ACK is allowed. Rabbit redelivery commits the ordinary view/marker, membership deletion and optional history in the same majority+journal transaction before ACK.
- On the real stack, the harness checks empty-DB startup and DLX, a TCP relay dropping an actual `basic.ack` before it reaches Rabbit followed by `redelivered=true` without a second application, partial completion across two real definitions, bounded explicit recovery using a supplied complete-commit fixture reader, exclusive drain and handoff, same-operation majority proof, and `SIGKILL` before the ACK both before and after the original write can be proven majority-visible.
- For Meerkat P1 (`r4912366809`), a second TCP relay holds Rabbit's first `Basic.Deliver` before it reaches amqplib, then cuts only the client leg. Rabbit still has that consumer and its unacked N, with N+1 ready for the same source and target. On `0709cec` a replacement applies N+1, and the redelivered N is later ACKed as a duplicate: one effect instead of two. With the exclusive consumer, both a same-owner restart and a clean successor are refused until the old broker leg closes. An explicit retry observes N redelivered before fresh N+1 and both effects persist, in all four placement/history modes. The qualification also verifies strict-equivalence provisioning and rejection of quorum, stream, priority, Single Active Consumer, transient, auto-delete and exclusive queues.
- The process-kill test does **not** unlock the dirty epoch or ACK its pending broker message as production work. It verifies broker requeue and refusal to restart the same deployment, including after an initially local write becomes majority-visible. A same-process transaction can resume after retrying its original commit identity; an exhausted direct retry or lost session identity cannot.
- The clean-paused handoff gate runs the packed entry point in a child with an unavailable recovery reader. Rabbit and Mongo TCP taps record zero connections before that child exits cleanly. The successor remains offline, retries a complete explicit interval against real Mongo, requires an explicit continuity assertion, and only then opens Rabbit. The partial-definition case also shuts down paused, then requires explicit safe replay under a successor. A healthy epoch adds only the startup pause-file lookup, with no added warm filesystem, Mongo or broker I/O.
- For real election/rollback, invalid stored records, BSON capacity boundaries and driver retry details, also run the separate Mongo gate on each supported major:

```sh
REDEMEINE_MONGO_MAJOR=6 pnpm --filter @redemeine/projection-runtime-store-mongodb run test:greenfield-mongo
REDEMEINE_MONGO_MAJOR=8 pnpm --filter @redemeine/projection-runtime-store-mongodb run test:greenfield-mongo
```

## Hosted retry before settlement (PR #199)

The retired indexed predecessor at `62eb4b01` (`packages/projection-transport/integration/realStack.ts:199–264` and `realStackChild.ts`) checked poison, a missing indexed commit and an unknown source. The hosted equivalent for a **definitive transient failure** retries inside one admitted delivery, not through the indexed delayed queue.

The unconditional `retryBeforeSettlement` smoke case publishes one confirmed persistent sequence-zero bump. With default serial dispatch, inline progress, two attempts and positive backoff, P commits before a single scoped Mongo error 2 on Q's read. The second attempt rereads P without rewriting it, then reads and commits Q. The receipt requires that command sequence, majority+journal writes, one non-redelivered ACK and no pause. Driver completions must precede the local ACK call for the original message ID. A consumer-side tap sees one outgoing `60.80`, no retry publication or NACK; this is **not** broker confirmation. After shutdown both majority reads show count one and marker zero, both queues are empty and no owner or pause file remains. `partialDefinitions` separately retains exhaustion, paused handoff and explicit broker redelivery.

This does not qualify indexed confirmed delayed-retry topology, source authority, unknown-source handling or poison disposition, and authorizes no retirement of those or other assurances. The indexed gates remain required.

## Hosted joined redelivery (PR #200)

`joinedRedelivery` carries the partial completion case from `integration/realMultiDefinitionRabbit.ts` to default serial, single-attempt hosted delivery. A confirmed persistent assignment commits P before Q's proven projection seed reader returns null (seed unavailable, **not** a throwing initializer). With no settlement, clean shutdown leaves a pause and one queued message. A successor must resolve the pause explicitly. With the seed available, Rabbit redelivers the original ID without republication. P is reread without another handler call or write; Q initializes A to 30 through sequence zero. Only then does a fresh assignment advance totals to 2 and 35 with guarded field edits, unchanged membership and proof, and no new initialization.

The receipt checks both own-record cursors, history identities and seed provenance, successful majority+journal transaction completions before local ACK calls, two outgoing `60.80` methods and empty queues after shutdown. The tap does not establish wire tags or broker confirmation. This is not equivalence to indexed coverage, approvals or retry protocols; the indexed tests remain required.

## Rabbit delivery assurance (PR #201)

The hosted smoke and `leanRabbitWorker.test.ts` replace the standalone `realLeanRabbit.ts` dispatch stub:

- `drainOwnership` checks prefetch and drain with another delivery queued. `retryBeforeSettlement` checks partial retry against Mongo; worker tests check sparse dispatch.
- `pristineStartup` records `deadLetter`: malformed JSON, a wrong-partition bump and a valid bump one byte over the limit each settle permanently once with the expected reason and unchanged DLQ bytes and ID. The same consumer ACKs an unhandled event exactly at the limit. No pause, Mongo commands or collections are expected.
- `latePublication` fences unresolved work and checks transaction proof before redelivery and fresh work. Worker tests cover stop during unresolved dispatch. `lostAck` drops a real ACK and checks same-ID replay without duplicate effects.
- `throwingAck` exercises the standalone adapter, whose channel close differs from hosted shutdown. A throwing ACK yields `ack_uncertain`; stopping must close the channel and retain `settlement_uncertain`. Rabbit redelivers the original commit ID to a successor only after explicit ownership confirmation.

`realStack.ts` crash and reconnect cases overlap in outcome with hosted `processDeath` (SIGKILL, owner fence and requeue), partial completion (#199/#200), lost ACK and `asymmetricLoss` (exclusive restart and ordered redelivery). These are not identical crash points. Keep the indexed gates for before-save, after-P, after-all and after-coverage barriers, `none` duplicate effects, queue coverage, source-gap catch-up and confirmed delayed retry. Hosted replay does not automatically repair gaps or qualify that retry protocol.

## Historical PR #183 results (before unified sets for plain joins)

Measured the implementation revision `6c59ebbd0ce840bf2c1c55a6a261635a68f95c7a` on Node 24.21.0 / pnpm 11.9.0 with RabbitMQ 4.1.4. The full runs measure 100 turns after 10 warmups in each of 32 cells; the MongoDB 8.0.14 smoke passed with 6 measured + 10 warmups per cell. The host trace found only configured Rabbit and the three Mongo endpoints; 3 opens, 3 fsyncs and 1 unlink for the epoch, and no warm-delivery file calls. The Linux gate accounts separately for at most one runtime clock-calibration file probe before the first ACK. No application Mongo command or connection occurred on startup.

Each cell below is **Mongo commands/physical write items; average request/reply/full-view BSON bytes per delivery**. The two measured majors had the same command order and byte totals at this fixture size. Inline marker edits are part of the view write, not additional physical items. Full-view bytes are a subset of reply bytes.

| Scenario | Inline/off | Inline/on | Own-record/off | Own-record/on |
|---|---|---|---|---|
| Direct Order | 2/1; 984/1,657/1,217 | 4/2; 2,359/2,008/1,217 | 6/2; 2,669/2,451/1,168 | 7/3; 3,675/2,660/1,168 |
| Single replace | 7/2; 3,009/2,738/1,233 | 8/3; 3,955/2,947/1,233 | 8/3; 3,642/2,990/1,156 | 9/4; 4,588/3,199/1,156 |
| Single route | 4/1; 1,730/2,140/1,233 | 6/2; 3,099/2,491/1,233 | 7/2; 3,034/2,758/1,156 | 8/3; 4,034/2,967/1,156 |
| Single clear | 6/2; 2,515/2,491/1,233 | 7/3; 3,515/2,700/1,233 | 8/3; 3,450/2,967/1,156 | 9/4; 4,450/3,176/1,156 |
| No target | 2/0; 796/356/0 | 2/0; 796/356/0 | 2/0; 796/356/0 | 2/0; 796/356/0 |
| Sailing, either direction | 6/4; 3,177/4,938/3,648 | 7/5; 4,776/5,147/3,648 | 7/7; 4,368/5,351/3,501 | 8/8; 5,967/5,560/3,501 |
| Changed recipient D | 6/2; 2,659/4,975/3,676 | 7/3; 3,660/5,184/3,676 | 7/3; 3,434/5,360/3,501 | 8/4; 4,435/5,569/3,501 |

For example, the Mongo 8 inline/off direct 100-sample run averaged 397/1,433 BSON bytes for `views.find` (1,217 full view bytes) and 587/224 for the conditional `views.update`. Sailing A,B→A,C averaged 485/335 `engine.find` (members), 371/3,871 `views.find`, 624/284 for the two `admin` commits combined (read proof and write), 1,162/224 `views.update` (three views/markers), and 535/224 `engine.update` (one member list). The respective Rabbit totals were 31,820 and 34,520 body bytes, and 2,100 ACK-frame bytes each. The generated JSON retains the exact DB-qualified command ordering and per-command role, item, BSON and frame-byte totals for every cell.

### MongoDB 8.0.14 — receive-to-ACK-call p50/p95/p99 ms

| Scenario | Inline/off | Inline/on | Own-record/off | Own-record/on |
|---|---|---|---|---|
| Direct Order | 1.943/2.145/2.309 | 2.085/2.348/2.437 | 3.225/3.533/3.674 | 3.017/3.447/4.201 |
| Single replace | 3.575/4.003/4.157 | 3.555/3.952/4.229 | 4.023/4.747/5.063 | 3.473/3.898/4.154 |
| Single route | 2.920/3.294/3.480 | 3.283/3.610/3.731 | 3.764/4.538/4.958 | 3.328/3.841/4.801 |
| Single clear | 3.424/3.845/4.345 | 3.435/3.831/4.098 | 3.942/4.679/4.874 | 3.433/3.976/4.237 |
| No target | 1.499/1.663/1.747 | 1.466/1.565/1.604 | 1.584/1.764/2.185 | 1.391/1.546/1.573 |
| Sailing → A,C | 3.501/3.799/4.313 | 3.339/3.740/3.982 | 3.784/4.415/4.824 | 3.729/4.369/4.701 |
| Sailing → A,B | 3.535/3.884/4.369 | 3.334/3.823/3.911 | 3.860/4.293/4.832 | 3.788/4.284/4.639 |
| Changed recipient D | 3.422/3.818/4.376 | 3.241/3.684/3.749 | 3.625/4.064/4.146 | 3.611/3.980/4.084 |

### MongoDB 6.0.27 — receive-to-ACK-call p50/p95/p99 ms

| Scenario | Inline/off | Inline/on | Own-record/off | Own-record/on |
|---|---|---|---|---|
| Direct Order | 2.061/2.312/3.942 | 2.060/2.345/2.593 | 3.467/3.761/4.039 | 3.320/3.552/3.831 |
| Single replace | 3.988/5.135/9.146 | 3.708/4.271/4.637 | 3.718/4.167/4.497 | 3.726/4.286/4.731 |
| Single route | 3.390/4.183/6.607 | 3.353/3.756/3.969 | 3.548/3.984/4.392 | 3.608/3.976/4.189 |
| Single clear | 3.875/4.644/6.805 | 3.525/3.927/4.139 | 3.671/4.065/4.276 | 3.695/4.113/4.389 |
| No target | 1.649/1.904/2.668 | 1.471/1.673/1.868 | 1.537/1.669/1.715 | 1.486/1.602/1.655 |
| Sailing → A,C | 3.548/4.246/4.583 | 3.833/4.462/4.771 | 3.626/3.999/4.266 | 3.833/4.383/4.473 |
| Sailing → A,B | 3.547/4.130/4.917 | 3.806/4.445/5.056 | 3.598/4.171/4.589 | 3.852/4.394/4.646 |
| Changed recipient D | 3.468/4.009/4.127 | 3.693/4.329/4.747 | 3.529/3.962/5.045 | 3.693/4.241/4.609 |

### Receipt provenance

| Run | Clean checkout | Receipt SHA-256 |
|---|---|---|
| Mongo 8 smoke | `6c59ebb` | `dd04983eb3460f98114b4a28d1aa98ea7200e81d53fcdbd452f166d8aa5d4ab4` |
| Mongo 8 full | `6c59ebb` | `d970a73d698cc457d65e89d398e115f138919208d0aa7f4273a92e23c1189552` |
| Mongo 6 full | `ee31955` | `ff681765617abe47244e7998578a67e9234ec47ad083719b63f1da001f79030b` |

Between these checkouts, production code and measured vectors did not change. The Mongo 6 fault verifier was bounded and precreated an empty `engine` collection in its isolated own-record fault fixture so verification couldn't wait on the faulted transaction's catalog lock; clean-start and measurement fixtures did not adopt this setup.

### Other release gates

- Workspace `pnpm exec turbo run build typecheck test --force --continue`: 53/53 uncached; transport 19 suites / 144 tests. `pnpm run lint`: 27/27 Turbo tasks, two existing Biome warnings.
- Runtime dependency boundaries, installed projection contract consumer, `pnpm run test:release:simple` (39 tests), and the packed transport's private `./greenfield` JS/type paths passed. `changeset status --since 196a5a4` recognizes the additive private transport minor. `pnpm run docs:build` passed with the existing Path-Aware Routing anchor warning.
- Standalone real Mongo persistence/rollback gates passed on replica sets for 6.0.27 and 8.0.14; the lower-level Rabbit-only test also passed on 4.1.4. The Rabbit-only test uses a stub dispatch and is not substitute evidence for the integrated service.

## Clean-paused handoff requalification

At clean implementation revision `3eee83448d1f30a6dea1451bdc749cabcade468f`, Node 24.20.0 / pnpm 11.9.0 ran both the hosted-equivalent smoke (6 + 10) and the full measurement run (100 + 10) against RabbitMQ 4.1.4 and each three-member Mongo replica set. This was a local run of the workflow commands, not a hosted check result.

| MongoDB | Smoke receipt SHA-256 | Full receipt SHA-256 |
|---|---|---|
| 6.0.27 | `83325c132cbaa2668aca0f443782ca453e0247ecd839cae40c5423fa79ba74f5` | `b5c3857ff609f5bfb9a1272df15f7a145547ab05e72cc738ceb20bd8a62f13a1` |
| 8.0.14 | `bfc19a7613db866f239508f47138a4c370849f40b689b8211550d881e271e233` | `7b2a665af39a119db0c13bedd282ff370e0c4769137311affa9ce77586865577` |

All 32 ordered signatures in all four receipts matched the original PR #183 measurements. The two full receipts also matched every per-command role/count/item total and Mongo BSON, OP_MSG, and Rabbit byte total exactly. Inline/off direct versus Sailing `[A,B]`→`[A,C]` p50/p95/p99 ms: Mongo 6 `2.095/2.461/2.679` vs `3.630/4.070/4.337`; Mongo 8 `1.838/2.092/2.128` vs `3.750/4.105/4.342`. These are descriptive local timings, not throughput, broker confirmation, or a comparison with #182.

The original unavailable-reader audit repro now permits a replacement after clean shutdown. The integrated gate confirms zero Rabbit/Mongo connections on failure and clean handoff, no Rabbit connection while a successor runs a positive offline interval, explicit live re-enable, and normal target-local ACK on replay. A safe partial-definition failure also handed off paused and replayed from the first definition only after an explicit retry. The unresolved mutation and real process-loss gates still refuse restart; a stale clean pause cannot override a held active file. On the healthy host path `strace` saw the one extra startup lookup, the same three successful epoch opens/fsyncs and one unlink, and no warm-delivery file calls.

The local Mongo 6/8 matrix runs also passed the two unchanged hosted legacy aliases (`test:projection-mongo-real` and `test:projection-real-stack`). Workspace build/typecheck/test (53/53; transport 19 suites / 147 tests), lint, runtime boundaries, packed contract consumer, private subpath metadata, Changesets and docs build passed. The release/policy suite passed 40/40, and `actionlint` passed for the changed workflow. Repo-wide `actionlint` still reports two pre-existing diagnostics in the unchanged documentation-audit workflow (`redemeine-uge4`).

The standalone `test:greenfield-mongo` gate passed again on both majors when run sequentially after the matrix. Its first concurrent Mongo 6 run returned `unresolved` at the retained-fields capacity boundary; the result did not reproduce on the isolated rerun. No store code, timeouts, assertions, or fault gates were changed for that rerun.
