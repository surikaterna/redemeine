# Historical projection controls

PR #198 · redemeine-50t2.55.14 · **offline recovery, not performance qualification**.
The indexed harness below is a recoverable source snapshot, **not** a measurement
revision. Never substitute today's packages, a new run or a smoke result for a
missing control. The commands in the inventory identify historical runs; they
are not part of the offline check.

## Recover without the current workspace

Set `repo` to a full trusted local repository containing the requested commit. Start in
a clean shell with Node 24.20.0 and pnpm 11.9.0 on PATH, without workspace
loaders, service settings, credentials or remote cache configuration. Use a
fresh private directory per checkout, including the native comparator.

```bash
set -euo pipefail
umask 077
pin=3f010ef3812f333785ed7d06cf7222074e0b94d5
scratch=$(mktemp -d /var/tmp/projection-control.XXXXXXXX)
mkdir "$scratch/tmp"
export TMPDIR="$scratch/tmp" XDG_CACHE_HOME="$scratch/cache" TURBO_ENV_MODE=loose HUSKY=0
unset NODE_PATH NODE_OPTIONS GIT_ALTERNATE_OBJECT_DIRECTORIES
git clone --no-local --no-checkout "$repo" "$scratch/control"
cd "$scratch/control"
git checkout --detach "$pin"
test "$(git rev-parse HEAD)" = "$pin"
test ! -e .git/objects/info/alternates
test -z "$(git status --porcelain)"
test "$(node -v)" = v24.20.0
test "$(pnpm -v)" = 11.9.0
echo 'e79c4c1f9e17732ae3fe37fe58281169cd03bff1981c89627bff7f9c2341dc55  pnpm-lock.yaml' | sha256sum -c -
pnpm install --frozen-lockfile --store-dir="$scratch/store"
pnpm run build --force
pnpm run typecheck --force
T=packages/projection-transport
for f in "$T"/integration/{run-*-benchmark,backlog/{run,matrix}}.sh \
  packages/projection-runtime-store-mongodb/integration/run-real-greenfield-mongo.sh; do bash -n "$f"; done
pnpm exec jest --config jest.config.js --no-cache --runInBand --runTestsByPath \
  "$T"/test/{sourceProgressCoverageBenchmark,backlogExecution,backlogMeter}.test.ts
test -z "$(git status --porcelain)"
```

For other pins change the Node and lock checks **before** install. Lock SHA-256 (pnpm 11.9.0):

| Group | `pnpm-lock.yaml` |
|---|---|
| Indexed harness, backlog, raw and ordinary | `e79c4c1f9e17732ae3fe37fe58281169cd03bff1981c89627bff7f9c2341dc55` |
| Delivery and #175 native | `b8cd78949885079b6d73b51bebaeb20853417b6b657663ade6680f83e9249223` |
| Joined field pair | `4b2be74963aec450d608d98616da4c3a9d17e6b43fb75c73700cc1e381bee9bc` |
| P1 and synthetic CAS introduction | `74ee8d83b1011de86785ca90d9756e624ce88e3aa740851354b0a218e589b601` |

Reject external symlinks or resolutions: from transport, realpath each dependency
and `tsx` via plain Node ESM `import.meta.resolve`; projection entries must be this clone's
`dist` files. Repeat under `node --import tsx`: transport's TypeScript aliases
resolve runtime core, Mongo and worker to this clone's `src/index.ts`; the
benchmark imports memory directly from the sibling source tree in the clone.
Check both explicit runtime roots for cross-tree controls. Offline
proof covered the indexed build/typecheck, 15 tests, shell syntax and a simulated
leftover-container rejection, not live cleanup. Separately built #175 with
`pnpm exec turbo run build --force --filter=@redemeine/projection-runtime-store-mongodb... --filter=@redemeine/projection-worker-core...`
and loaded both `modifierMatrixAdapters.mjs` adapters only. Other measurement
pins were inspected, not independently built. Check flags and tests at each pin.

## Control inventory

Paths below are relative to transport `integration/` unless specified. Record
the exact source, harness and any separately approved input hashes; there is no
global RNG seed. Fixture IDs may be random even when the recipe is fixed.

**[Delivery I/O](https://github.com/surikaterna/redemeine/blob/3f010ef3812f333785ed7d06cf7222074e0b94d5/packages/projection-transport/integration/delivery-io.md)** · Node 26.13.0.
`REDEMEINE_MONGO_MAJOR=8 bash run-delivery-io-benchmark.sh 100 10` or major 6
with `5 2` (samples then warmups). Harness → runtime:

- 8 `51a0b38510de8c80e23abe25c3fc2a3a81d28230`, 6 `ae8ac131ade1909e7cb5a7278839c3884ca61716` → `ae202c0b51a71e314dda0338ced9e23dda9febae`.
- Both `06d7278b50a7b5302565a98c93170f05916b00a6` → `c85114635d349b762056b126775682876891bc11`.

Direct then joined, each recording off/on; integrated runs that sequence first
with trust omitted, then explicit indexed. Ordered preinsert, joined A/B → A/C
and reset. Rechecked four reports (1,260 samples), command multisets and byte
totals. Baseline delivery checks establish freshness and allowed commands,
not the integrated harness's exact ACK identity, command multiset and probe
checks. Offline reports cannot retroactively establish those checks, durable
state or broker ACK.

**Joined field writes** · Node 26.13.0. Harness/head `f163864a2024f45074bef57501ec4f6927d6f3d8`,
base `000d4bcbd98bd5909878930c5c1cd9b30fcd3c81`. From the head transport package:
`pnpm exec tsx --tsconfig tsconfig.integration.json integration/joinedFieldWriteBenchmark.ts 100`.
Set `REDEMEINE_FIELD_RUNTIME_ROOT` to each built tree, `REDEMEINE_FIELD_SHA`
to its verified HEAD and `REDEMEINE_FIELD_MONGO_URI` to a disposable replica set.
6 base/head, 8 head/base, separate 8 reverse pair. Open A; leaf then array,
64 KiB then 1 MiB sibling, recording off/on, ten warmups each. Rechecked six
reports for order, BSON sizes, one revision/write-ID CAS and local modifiers.
Runtime labels are supplied, not proof of loader identity. Preserve that exact
`tsx --tsconfig tsconfig.integration.json` invocation: even for the base worker
and store `dist` builds, the alias resolves runtime-core to **head source**.
The builds differ; this is a mixed graph, not an isolated all-base measurement.

**[Source progress](projection-p1-qualification.md)** · root command only in the
isolated `3f010ef3812f333785ed7d06cf7222074e0b94d5` checkout above. Both aliases
are retired at current HEAD. The synthetic CAS tests, admission setup and own-record
benchmark helpers also belong only to that snapshot. Never substitute a Mongo-only run or splice rows:

```bash
pnpm run bench:projection-source-progress -- --events-per-commit 1,10,100 --inline-source-counts 1000,1001 --own-record-source-cardinalities 10000,100000 --samples 30 --seed-batch-size 1000
```

P1 `d493a8e333946fab5883d87ad144b1f1b12423c3` predates synthetic CAS
`ce42cb0a612e0c3583bc0ae1d2220e0f3e276cd5`. P1 receipt reported SHA-256
`1365218b941299f4b3e4719aadfba9f2ae1dac8ac5cf189e026181e59957b0c7`;
not recovered, nor a verified later CAS report or measured Node pin.
At the indexed harness require 15 rows, zero warmups: memory then Mongo 8,
each own-record events ×3, inline ×2, none (zero Mongo operations); then Mongo
batched own-record cardinalities ×2 and standalone synthetic coverage CAS.
Check actual parameters, seeded rows, samples, warnings and operation counts;
separate indexed empty B=−1 setup/admission from 30 advances (no source rows).
`finalizeSourceProgressBenchmark.ts` stamps a constant command, checks container
absence and writes exclusively; it does **not** validate completeness. Check
database drop and cleanup flags independently. The wrapper uses host networking,
fixed temporary paths and name-based removal: disposable isolated host only.

**[Backlog](https://github.com/surikaterna/redemeine/blob/3f010ef3812f333785ed7d06cf7222074e0b94d5/packages/projection-transport/integration/backlog/README.md)** · Node 24.21.0, `BACKLOG_COUNT=500`.
At `5a00bceeee8ed3d2d532cff4eeeba4f089254dc9`, Mongo 8,
`BACKLOG_PORT=41237 BACKLOG_CREDITS='1 2 10 25 50' bash backlog/run.sh indexed-disjoint indexed`
(20 warmups, 50 lanes then hot). Ten rows verified, SHA-256
`0084a7c3f6c4c661d7e8613798850d0d06a4bd900422c802d09592b90681da79`.

At `bbb1e369829da2dadf2601cb16c47650b800f0e9`, `bash backlog/run.sh matrix`
sources `backlog/matrix.sh`. Order: Mongo 8 primary, 8 sensitivity suffix,
then Mongo 6 (`REDEMEINE_MONGO_MAJOR` 8/8/6, `BACKLOG_PORT` 38468/38488/38478),
50 warmups.
Disjoint/shared/hot × credits above × indexed,
serial, window, pair, parallel, chain (omit window/chain at 1), then disjoint
50 history/separate/both and sailing 50 joined. Reverse all 88 exactly.
Verified [original hashes](https://github.com/surikaterna/redemeine/blob/3f010ef3812f333785ed7d06cf7222074e0b94d5/packages/projection-transport/integration/backlog/MATCHED.md),
176 rows each plus **separate** 8 sensitivity suffix `BACKLOG_FROM=167 BACKLOG_PORT=38488`
(10, historical only, never replace originals), order, deterministic direct body hashes,
ACK frames, drain and durable oracle. Compare only same shape, credit and
definition count. Keep live credit/fault cases and non-indexed variants;
`run.sh`, `run.ts` and `matched.ts` mix both families. `indexed.ts` and
`indexedPlan.ts` pull in `deliveryIoFixture` and `realStackFixtures`. Preserve
live `greenfield/benchmark.ts`, execution/meter tests and shared fixtures.
After separation the live matrix has 73 cells per direction (146 total);
smoke has 10 including both concurrency proofs. Never transfer historical
resume ordinals to the live plan.

**[Modifier differential](https://github.com/surikaterna/redemeine/blob/3f010ef3812f333785ed7d06cf7222074e0b94d5/packages/projection-runtime-store-mongodb/integration/greenfield/modifier-matrix.md)** ·
`REDEMEINE_MATRIX_LEGACY` = native #175 `bf7b198c87ad76980456317a4c89d8a069654a4d`;
`REDEMEINE_MATRIX_CANDIDATE` = separate hosted tree. For majors 6 then 8,
`REDEMEINE_MATRIX_STRICT=1 pnpm --dir packages/projection-runtime-store-mongodb run test:greenfield-mongo --modifier-matrix`
with `REDEMEINE_MONGO_MAJOR` set, no case filter. Fixture order, eligible
direct/join × inline/own × history off/on; native, hosted, forced-full in order.
Rechecked ordinary-candidate reports (382 rows each): matching state hashes,
two forced near-limit rejections without writes each, history-order flags only.
Reports name roots, not immutable revisions. Keep strict shape, byte growth,
replay, callback and CAS checks; not timing evidence.

**redemeine-9tsp.10/.11** · native above (N), raw `9d39a380512e54236de7550a9363d8eb006439a2`
(C), ordinary `5a68dc8e5c5eeedac3d9baae07946ce0261d2a29` (T). C/T resolve
locally only (no observed remote-tracking ref or tag). Node 24.21.0, shared
historical dependency links, not attested frozen installs. Private inputs and
harness required; no standalone replay claim. Verified manifest SHA-256 and
listed files, block pins and counts:

- .10 `429a782d2cbb71d6b9ff5fea3490475458cd45b688fd5112f181b236de4ac622`.
  W6/M96 large rotating direct inline history off, N/C/T; W6/M24 runner C/T then
  adapter N/C/T (16 and 13 vectors, 142 blocks). Reverse arms and vectors
  in block two. Preserve .4/.5 nearest-rank thresholds against the same
  control in both blocks: p50 ≥10% **and** ≥1 ms or p95 ≥20% **and** ≥3 ms.
  Retain isolated native p95 crossings (rotate B2, hot B2, cold B1), paging
  and short-run uncertainty. No pooled vote; correctness failures block.
- .11 `65ffff27864b33f9a9fdba7475813610850c5b7b56cc4127075d8fb29698cf42`.
  Separate W6+16 profiles and W6+1 traversal, 36 each, direct inline history
  off, 2/1,120 orders × hot A/cold distinct/rotate ABCDEF, N/C/T then reverse.
  Sampling, GC, paging and RSS uncertainty
  preclude peak, leak or latency conclusions.

## Evidence boundary

Offline report SHA-256 (identity, not original attestations):

| Report | Mongo 6 | Mongo 8 |
|---|---|---|
| Delivery baseline | `543e97bae14e3ee27f5b61336ff03f2bf0733d79089b6f1ab951f266519b8bfa` | `5390fd664fff233487d86e76413a160f5b51150ff888276be4b452ddd6426ac8` |
| Delivery integrated | `45e011cb4f6d09d61b98e17b1126b354151507e229871db3f1c1766b2f68f3f2` | `dbe47b83513c16eb1968b0a6413580c365f3ecf9f47858852d62f6f704891407` |
| Field base | `eacaf8ed1fc8c529db98d748559fbbd7cd66a17dc2dc31341f3a9e8da38de5a9` | `5ac589a29c1a590f4ba31b8a3ea396162a3af5f9543905f62949143ab47c2a66` |
| Field head | `c4c5932111f560752899bad90192421558e272d1572a7bfd3f40fc9d34498990` | `07276b5f87e629397c74a605bccab1a7da382ac2d3762d4f8ae83f31c2c3d1c4` |
| Field reverse base/head | — | `2fc2c99a3afefd4a436335829415f0799007659e3440b73cf064f2246baecfcb` / `663edbd60f3e15677aa435431a55d7226b38d4498e773a49673e8f8960bd57ea` |
| Modifier | `a7ac13ff82ebfa198ff9d06820d16112b8c2e9377f11062bca9f86b32f03483f` | `ad9504642f5aec4e6ae85f6718ed3ad5d23aa3b3c82c5c108a86af8b1d2ee93d` |

Recorded image SHA-256 (delivery and applicable .10/.11 runs; don't infer
digests from tags for other reports): Mongo 6.0.27 `03cda579c8caad6573cb98c2b3d5ff5ead452a6450561129b89595b4b9c18de2`,
8.0.14 `6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792`,
Rabbit 4.1.4 Alpine `b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2`.
Retain raw reports, failures, hashes, environment and access records privately
beyond CI expiry. Offline consistency does not attest original execution or
cleanup. Verify owned databases, queues, containers, volumes and networks gone
even on failure; remove only identified run resources and owned scratch after
audit. The indexed Rabbit suite's 33 cases are historical; see the
[retirement inventory](projection-p1-qualification.md#retired-rabbit-evidence).
Keep Mongo 6/8, hosted Rabbit and packed unified gates distinct. These controls
do not resolve durable recovery or the redemeine-9tsp.12 owner decision.
