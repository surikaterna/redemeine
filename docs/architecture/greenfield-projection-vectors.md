# Greenfield projection acceptance vectors

These are table-driven cases for the [greenfield contract](greenfield-projection-contract.md), not runner configuration. Run the state/routing cases for **both** marker placements, with history off and on. Below, `T:n` means marker `n` for the event's source and generation, and `—` means absent. Counts are handler applications, not delivery attempts. When recording is off, no case touches `changes`.

## Core and persistence

| Case | Arrange and act | Expected |
| --- | --- | --- |
| Direct zero | Existing `Order42`, `count=0`, no cursor. Direct handler increments; deliver sequence `0` twice. | First: `count=1`, `Order42:0`, one revision advance and, with recording, one `update` receipt. Replay: no handler, revision, marker or receipt change. |
| Sparse marker | Existing `A` has `A:0` after a touch; subsequent sequences `1..8` did not route to `A`. Sequence `9` routes to `A`. | Apply once and set `A:9`; no missing-range read. Re-delivery of sequence `0` skips `A`. A marker at `Number.MAX_SAFE_INTEGER` is valid and can still be compared without incrementing it. Reject `-1`, fractions and `Number.MAX_SAFE_INTEGER + 1` before mutation. |
| Isolation | One source touches `A` at `0`; a different source then touches the same `A` also at `0`. Repeat with the same `T,S` in a different generation. | Each first touch applies; both source markers remain on the first `A`. The other generation has independent state, members and markers. Assert `['Order','a\u0000b']` and `['Order\u0000a','b']` yield distinct member keys for the same scope. Assert `members` and `cursor` keys cannot alias. Reject a lone surrogate rather than normalizing it. |
| Single replace/clear | Existing `A`, `B`. Use primary events on their own source streams to call `subscribeTo(Order,'O')` at `A`, then at `B`. Deliver Order `O` sequence `0`, then sequence `1` whose handler calls `unsubscribeFrom(Order,'O')`, then `2`. | Member row goes `[] → [A] → [B] → [B] → [] → []`. Only `B` handles Order sequences `0,1`; `B:1` remains after detach. `A:—` for the Order stream. Order sequence `2` does no writes, not even a `changes` append. In a separate subcase, a primary handler at nonmember `A` calling unsubscribe while `[B]` is saved also clears the **slot**. |
| Event order and staged routing | Single membership `[A]`; `A.count=2`. One Order commit at `0` has events `0: double`, `1: add-one then detach`, `2: add-ten`. | Visits `[A]`, `[A]`, `[]`; final `count=5` (not `4` or `15`), membership empty, `A:0`, one view revision advance. Recording: one receipt with transition indexes `[0,1]`, replacing `/count` with `4`, then `5`. |
| Missing vs no-op | Set selector returns `['X','X','A']`, no members; `X` is missing and `A` exists. Both handlers and hooks leave state unchanged, no attach. Then a later event explicitly attaches `X`, still without changing its initial state. | First: visit each once, only `A` touched and marked; history has only `A` with `noop` and `patch: []`. No view/marker/edge for `X`. Second: `X` materializes with initial state and its marker, an edge `[X]`, and a `create` history transition if enabled. A loaded JSON `null` at `A` never triggers initialization. |
| Empty definition | A handled join event has no saved members or candidates; also exercise an event with no handler. | Definitive no-work, no handler, views, markers, members or history written; eligible for ACK. In real Mongo assert no writes or write transaction, not necessarily zero lookups. |
| Atomic failure | Fault before publication of a nonempty joined plan, after a view operation has been staged (and repeat with history append failing). | No partial state from that definition: original views/revisions, member row and markers, no new receipt. Retrying once the fault clears applies the full plan. |

### Sailing set membership and changed recipients

Start with existing `A,B,C,D` views, `amendments=0`, and membership `[A,B]` for `(Order, Order42)` in `sailing_overview/v1`. There are no Order cursor markers. The Order `amended` selector returns `payload.targets`. On each visit increment `amendments`, set `attached = payload.targets.includes(id)`, and explicitly attach or detach that current target to match. For history, verify actual RFC 6902 transitions against before/after state and the listed targets, not the payload list.

| Step | Deliver | Successful Order handler targets | Final membership | Order markers | Amendments `(A,B,C,D)` |
| --- | --- | --- | --- | --- | --- |
| 1 | Sequence `11`, targets `['C','A','A']` | `A,B,C` | `[A,C]` | `A:11, B:11, C:11, D:—` | `(1,1,1,0)` |
| 2 | Sequence `12`, targets `['B','A']` | `A,B,C` | `[A,B]` | `A:12, B:12, C:12, D:—` | `(2,2,2,0)` |
| 3 | Redeliver `12` unchanged | none | `[A,B]` | unchanged | `(2,2,2,0)` |

Steps 1 and 2 each append one receipt for `A,B,C` if enabled; step 3 appends none. `D` is not loaded as a recipient, touched or marked in these steps. No duplicate visit for overlap. In a separate set-mode subcase, attaching `B` while `A` is saved gives `[A,B]`, and detaching only `B` gives `[A]`; do not implement single-slot replacement/clear in set mode.

**Changed-recipient branch from step 1 (instead of step 2):** A primary `Sailing` handler on `D` explicitly subscribes its view to `Order42` using a different source stream. It does not increment amendments. Saved members are now `[A,C,D]`, and `D` still has no marker for the Order stream. Redeliver the **identical** sequence `11` commit (same bytes, commit ID and event ID, not altered payload). This time only `D` runs the Order handler; it increments to `1`, sets `attached=false`, detaches itself, and commits `D:11`. Final membership is `[A,C]`, amendments `(1,1,1,1)`. Another identical delivery makes no writes. With recording, holding the first Order receipt from step 1 must not block this: the second Order receipt has the same source, sequence and commit ID, a different application identity, and only the `D` transition. The first receipt is unchanged. The primary attach can have its own receipt under its own source.

### Mongo command gates

Measure command-started events from normal admission to settlement on a warm connection, with setup, verification queries and injected faults outside the sample. Assert both commands **and write items/durable rows**; a batched update of three views is not three commands.

- **Existing direct view, inline, history off, fresh state-changing commit:** exactly `views.find` then `views.update` (one item), no transaction. With history on, require a same-transaction `views.update` and `changes` append; the two-command budget is for recording off. Duplicate: no write/transaction.
- **Sailing steps 1 and 2, all recipients exist:** bounded batched membership/view lookup, plus batched cursor lookup for `own_record` only. In each step, commit three view writes, one changed member list, three target marker updates (inline in those views, or three `cursor` rows in `engine`), plus one `changes` append if enabled, atomically in one write transaction. Step 3 has no writes. The changed-recipient replay writes only `D`, its Order marker, the changed member list, and its own receipt if enabled.
- All normal deliveries and startup: zero source, transport, approval, coverage, dedicated progress and presence-fence commands; no synthetic probe transactions. Report actual joined command counts/namespace traces, bytes and timings in `.5` on Mongo 6 and 8; the direct two-command budget is a hard gate, not a latency target.

## Rabbit and recovery

Use the structural coordinator seam with a controllable `process` stub for Rabbit unit tests. Use the same state expectations above when running real commits; observe `ack`/`nack` separately from durable state.

| Case | Arrange and act | Expected |
| --- | --- | --- |
| Source offline | Start with the source unreachable and no recovery reader configured. Send valid direct zero, exact duplicate, and an empty joined turn. | Consumer starts and ACKs each once, after completion; zero source calls. |
| Admission failures | Over byte limit, bad JSON, wrong partition, absent or mismatching `messageId`, or unsafe sequence. | Single permanent reject to the DLX per delivery, zero coordinator calls and engine writes. |
| Partial definition retry | Registry `[P,Q]`. For the same commit, `P` commits while `Q` fails before its atomic write. Re-deliver after the fault clears. | First turn: no ACK, no Q effects, P survives. Retry begins at `P`: same already-marked targets skip; `Q` commits. Exactly one ACK for that successful delivery. If recipients have since legitimately changed, normal target rules still apply. |
| Unknown and crash-before-ACK | Inject an unknown store result after either publication or rollback, or kill the owner after durability but before ACK. Retry from broker. | No ACK on the uncertain/interrupted attempt. Durable publication path skips the marked targets and appends no duplicate history; rollback path applies once. Retry ACKs only after definite completion. If ACK itself throws, no second settlement on that delivery. |
| No overtaking / drain | Stall `process(N)` and offer a later delivery plus a recovery/admin request; also exercise stop and consumer cancel while the first call is pending. | At most one mutating turn. Nothing enters while `N` is unresolved; if retryable, retry first or stop for broker redelivery. A draining success may ACK `N`; a draining uncertain result cannot. No second owner until mutation drains. Not-admitted deliveries are not ACKed. |
| Explicit interval | With broker admission paused, request `S,(null,2]`, budget 3 commits/fixed byte limit. Reader returns complete `S:0,1,2` inside limits. | Validate all three first, then process `0,1,2` serially through the same seam. No broker ACK by the range reader or recovery call. A pending notification must be processed normally before ACK. Retry a failed interval from an explicit boundary; no hidden resume cursor. |
| Recovery rejection | For that request return `[0,2]`, wrong source, sliced or unavailable history, or exceed the byte/commit bound. | No reduction, writes or ACK for the invalid interval. Stay paused until the caller resolves it. A known missing sequence discovered after a later effect overtook it requires a fresh-generation rebuild, not lowering a marker. |
