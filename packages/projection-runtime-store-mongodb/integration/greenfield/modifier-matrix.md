# Greenfield Mongo modifier differential

The control is merge `bf7b198` (#175), not the extracted compiler. The runner executes that revision's real native coordinator and Mongo adapter, the current greenfield coordinator and Mongo adapter, and the same greenfield turn with its private hint removed by cloning only the view write descriptor. The three runs have isolated databases and matched callback recipes, input events, preexisting state, route, history toggle, and progress placement. A joined run follows a real stored membership.

From the candidate checkout root, with Node 24, pnpm 11 and Docker (the script starts an isolated three-member replica set):

```bash
set -euo pipefail
export REDEMEINE_MATRIX_CANDIDATE="$PWD"
export REDEMEINE_MATRIX_LEGACY="$PWD/.cache/modifier-matrix/bf7b198"
mkdir -p "$REDEMEINE_MATRIX_LEGACY"
git archive bf7b198 | tar -xf - -C "$REDEMEINE_MATRIX_LEGACY"
(
  cd "$REDEMEINE_MATRIX_LEGACY"
  pnpm install --frozen-lockfile
  pnpm exec turbo run build \
    --filter=@redemeine/projection-runtime-store-mongodb... \
    --filter=@redemeine/projection-worker-core...
)
pnpm exec turbo run build \
  --filter=@redemeine/projection-runtime-store-mongodb... \
  --filter=@redemeine/projection-worker-core...
for major in 6 8; do
  REDEMEINE_MONGO_MAJOR="$major" REDEMEINE_MATRIX_STRICT=1 \
    pnpm --dir packages/projection-runtime-store-mongodb run test:greenfield-mongo --modifier-matrix \
    > "$REDEMEINE_MATRIX_LEGACY/../mongo-$major.jsonl"
done
```

Set `REDEMEINE_MATRIX_CASE` to a scenario-name regular expression to isolate failures. Set `REDEMEINE_MONGO_PORT` to an available starting port for concurrent runs. The JSON Lines record the actual driver trace (including legacy first-use commands), statement shape and BSON size, exact state BSON hash, revision and marker, handler-to-handler order, and per-event receipt replay. CAS metadata are compared to each adapter's own schema, not byte-compared across different protocols. Receipt object enumeration order is informational; JSON values, array order, callback order and durable BSON order are not. The oversized-modifier case uses history off to isolate the write statement limit from the independent receipt limit.

The matrix replica set uses a 1 GiB WiredTiger cache per member. MongoDB 6 can reject the near-limit writes from all three adapters with `-31800` after this volume of writes using the standard suite's 256 MiB cache. The larger matrix-only cache does not change BSON size limits or production settings.

For a compact view of the actual per-case command paths:

```bash
jq -rc 'select(.scenario and .route == "direct" and .placement == "in_document" and (.history | not)) |
  [.scenario, (.legacy.writes[-1] | [.kind, .operands, .statementBytes]),
   (.candidate.writes[-1] | [.kind, .operands, .statementBytes]), .flags]' \
   .cache/modifier-matrix/mongo-8.jsonl
```

The forced-full control must have identical commands aside from write operands and identical durable results; therefore an apparent modifier win cannot hide an extra normal read. Callback instrumentation serializes draft visits for comparison, so **matrix timings are not performance measurements**.
