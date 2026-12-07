# Greenfield Mongo modifier differential

The control is merge `bf7b198` (#175), not the extracted compiler. The runner executes that revision's real native coordinator and Mongo adapter, the current hosted composition, and the same hosted turn with its private hint removed by cloning only the view write descriptor. The candidate loader isolates the hosted source graph from the legacy adapter. The three runs have isolated databases and matched callback recipes, input events, canonical preexisting state, route, history toggle, and progress placement. A joined run follows a real stored membership.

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
  pnpm exec turbo run build --force \
    --filter=@redemeine/projection-runtime-store-mongodb... \
    --filter=@redemeine/projection-worker-core...
)
pnpm exec turbo run build --force \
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

The forced-full control must have identical commands aside from write operands and identical durable results. The two near-limit, history-off `own_record` cases are the explicit exception: full preflight must reject without sending a mutation, and the bounded candidate must complete with exactly the same admission trace. A copied-state history receipt still has its own BSON budget; near-limit view tests do not waive that independent limit.

Strict mode fails on changed modifier shapes, ancestor `$set` replacing a #175 descendant modifier, and growth greater than `max(64 bytes, 5%)` in either the full statement or state operands. Only JSON history object-order observations are informational. Callback instrumentation serializes draft visits for comparison, so **matrix timings are not performance measurements**.

## Copied-shape audit fixtures

Observed driver statement bytes on MongoDB 8.0.14; direct inline with history off except the last row, which uses separate progress. In-place and copied variants produced the same shapes and bytes where shown.

| Edit | Emitted state operation | #175 | Greenfield | Forced full |
|---|---|---:|---:|---:|
| Record add, in-place or copied | `$set state.nested.extra` | 353 | 212 | 4,194,601 |
| Record remove, in-place or copied | `$unset state.nested.obsolete` | 370 | 229 | 4,194,576 |
| Array append, in-place or copied | `$push state.items` | 383 | 242 | 4,194,602 |
| Array pop, in-place or copied | `$pop state.items` | 357 | 216 | 4,194,581 |
| Copied array head shift | `$set state.items` (the retained two-item array) | 365 | 224 | 2,097,430 |
| Copied array prepend | `$set state.items` (changed prefix, retained 2 MiB string) | 2,097,537 | 2,097,396 | 4,194,602 |
| Near-limit record add, in-place or copied | `$set state.nested.extra` | 304 | 169 | Rejected before write |

Both near-limit bounded writes stored 16,777,141 bytes (75 bytes below the cap). The copied fixtures also run with history on and both progress placements away from the limit.

```bash
pnpm exec tsx --tsconfig tsconfig.json \
  packages/projection-runtime-store-mongodb/integration/greenfield/modifierTraversalProbe.mjs
```

In the traversal probe, initial certification scans the 12 MiB primitive once; a nested edit and a wide shallow copy each scan it zero further times. Replacing the primitive scans the new value once. A shared 50,000-element sibling is not enumerated during capture. The 4,098-field copied record still needs immediate-field certification (4,100 observed descriptor lookups, including shape checks). Proving object order can compare the old and new **immediate key vectors**; proving an array tail operation can compare the retained slots during certification. Neither revisits unrelated subtrees or revalidates identical certified strings. Shape changes without that witness, such as a copied array shift or object insertion ahead of a surviving key, keep a subtree replacement. The probe does not measure BSON decode, Immer's changed-container copy, or runtime equality costs for independently reconstructed equal strings.
