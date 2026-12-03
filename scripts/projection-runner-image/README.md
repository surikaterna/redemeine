# Projection runner image and local qualification

The image recipe packages **an explicit, trusted application**. There is no
default registry, mounted definitions interface, publishing job or production
configuration. The application supplies prebuilt ESM, its complete
platform-compatible production `node_modules` (including the runner package
as a top-level dependency), and any assets, licenses and notices. Install
its dependencies with a frozen lock before staging it. The
image build does not resolve dependencies, run lifecycle hooks or bundle code.
It imports the runner export as the unprivileged user in a networkless build
step to catch a missing or unlinkable runner; it does not run the app entry.
Supply the production lockfile separately: the recipe records its SHA-256 but
does not independently verify it against the closure. Never stage credentials,
development files or the source checkout as the application directory.

Use Node 24, pnpm 11.9.0, Docker Engine 28+ with BuildKit, and a clean source revision.
Stages below use a disposable Linux Docker daemon. Public pulls and dependency
installation are build inputs, not part of the smoke's runtime network.

```bash
set -euo pipefail
ROOT="$(mktemp -d)"
pnpm install --frozen-lockfile
docker pull node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
docker pull mongo:8.0.14@sha256:6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792
docker pull rabbitmq:4.1.4-alpine@sha256:b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2
bash scripts/projection-runner-image/prepare-fixture.sh "$ROOT/app"
node scripts/projection-runner-image/build.mjs "$ROOT/app" main.js pnpm-lock.yaml "$ROOT/receipts"
node scripts/projection-runner-image/smoke.mjs "$ROOT/receipts"
sha256sum "$ROOT"/receipts/*.json
```

`prepare-fixture.sh` is **only** the synthetic acceptance input: it compiles
the transport example with a frozen workspace lock and stages a production
deployment of the actual runner package and its workspace/third-party
dependency closure. To package another application, replace that script and
its input directory, relative `.mjs` or ESM `.js` entry and production lock.
The entry imports `runGreenfieldProjectionRunner` from
`@redemeine/projection-transport/runner`, calls it once with its own statically
imported definitions, and sets `process.exitCode` to the result. It must not
perform out-of-band I/O or create child processes. This is not a permanent
plugin ABI.

## Artifact handoff (redemeine-jw4s.3 → .4)

- `build.json`: clean **runner recipe** source revision, exact entry, normalized
  app tree hash (path/type/content, symlink targets and executable bits), lock
  hash, and pinned base identity. The app hash identifies external app bytes
  independently of the recipe revision. The source revision and hashes are
  OCI labels; provenance and the project MIT license are in
  `/usr/share/doc/redemeine/`. Dependency notices stay with the dependency
  packages; `/app/.redemeine-dependencies.json` indexes them. Build identity
  does not assert bit-for-bit reproducibility across environments.
- `runner.json`: the versioned artifact receipt (.3's `RunnerArtifactReceipt`
  fields, plus exact argument template). Validate the local image against this
  receipt and the `build.json` hash. `configuration.contractSha256` hashes the
  shipped `contract.json` bytes. `process.readOnlyRootFilesystem` is a required
  launch option, not an image config field; `smoke.json` attests it was applied.
  `image.localImageId` is the immutable local
  Docker identity from `docker image inspect .Id`; launch by that ID, not a
  tag. `image.immutableDigest` is `null`: no registry reference/manifest
  digest is claimed. The image remains in the same Docker daemon after smoke.
  Neither the receipts nor the CI upload transport the image.
- `smoke.json`: exact runner receipt hash, actual service versions and local
  identities, and completed acceptance checks. Only written after the isolated
  sandbox is removed. Image qualification for .4 must use this image on the
  same daemon or build and smoke a fresh artifact and record its own receipt.

For the explicit acceptance app built above, definitions are
[`examples/greenfield/definitions.ts`](../../packages/projection-transport/examples/greenfield/definitions.ts):
`orderSummary/v1` in `order_summaries` handles `Order.amended`;
`sailingManifest/v1` in `sailing_manifests` seeds with `Sailing.scheduled` and
joins `Order.amended` using `payload.sailingIds` (string array). Both use
inline progress markers and no history collection. Each amendment exercises
both registrations; the smoke does not claim separate direct-only or
join-only command counts. The smoke uses partition `orders`; .4 can set its
real producer fixture partition (e.g. `master`) through the runner env without
changing the baked definitions. If .4 needs different definitions, build
and qualify a new explicitly supplied app; do not override the entry or
inject definitions at runtime.

### Exact launch

`contract.json` (also expanded into `runner.json`) is authoritative for
required/optional environment keys and defaults, health paths and outcomes.
Use a private `0600` env file with sandbox URIs for qualification; do not
record its values in receipts. Mongo requires replica-set discovery with a
named `replicaSet`, e.g.
`mongodb://mongo-a:27017,mongo-b:27017/?replicaSet=projection-rs`.
Do not set `directConnection=true` or `loadBalanced=true`; a plain URI
without a named replica set also fails before AMQP admission. Leave the image's entrypoint/CMD and user as
inspected. Default drain is 30 seconds; 40 seconds below leaves a margin.
Increase container stop timeout if a longer drain is configured.

For **initial commissioning only**, while no runner exists for the exclusive
namespace set, choose and record its permanent volume name/backing in operator
inventory. Run this once on a local Docker daemon:

```bash
node scripts/projection-runner-image/owner-volume.mjs provision "$RUNNER_IMAGE_ID" "$OWNER_VOLUME"
```

The tool refuses an existing volume. Its networkless initializer uses root
with only `CHOWN` to set ownership `10001:10001`, directory mode `0700`,
and a root-owned `0444` provisioning stamp. The stamp is not a lease; the
runner's existing active/paused markers still govern ownership. If setup is
interrupted, stop and investigate; do not use provisioning as recovery.

On **every launch**, verify the existing volume and, on replacement, the
previous container's clean handoff before starting. Serialize these commands
and filesystem/volume administration for the namespace.

```bash
set -e
node scripts/projection-runner-image/owner-volume.mjs verify "$RUNNER_IMAGE_ID" "$OWNER_VOLUME"
docker run --detach --name "$CONTAINER" --pull=never --network "$INTERNAL_NETWORK" \
  --restart=no --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --stop-timeout 40 --env-file "$RUNNER_ENV" \
  --mount "type=volume,source=$OWNER_VOLUME,target=/var/lib/redemeine-projection,volume-nocopy" \
  "$RUNNER_IMAGE_ID"
docker exec "$CONTAINER" /usr/local/bin/node /app/.redemeine-probe.mjs
```

To stop, keep the container until the following check succeeds. On upgrades
pass the **stopped** container's image ID, not its replacement's image ID.

```bash
set -e
docker stop "$CONTAINER"
node scripts/projection-runner-image/owner-volume.mjs check-stopped \
  "$RUNNER_IMAGE_ID" "$OWNER_VOLUME" "$CONTAINER"
```

`docker stop` succeeding does not mean the runner drained: the check requires
the actual exited container's exit code `0`, its signal diagnostic, correct
volume attachment, and no active/paused markers on a read-only mount of the
same provisioned volume. A failed or unavailable check is not safe handoff.

Routine launch never seeds or writes provisioning metadata. Docker may
silently create a missing named volume if the host preflight is bypassed,
but the launcher refuses the uninitialized mount before importing the app.
The host checker requires the default `local` volume driver with no driver
options; the launcher checks the exact mount, stamp, UID/GID and mode, and
allows only the filesystem types listed in `contract.json` (rejecting
detectable tmpfs, network filesystems and unknown types). This cannot prove
storage continuity, hardware durability or exclusive placement: the operator
must preserve the **same backing storage**, prohibit alternate volumes and
writers, and fail-stop on loss, rollback, restore, or unverified history.
No automatic provisioning at replacement, distributed lease, shared
multi-host rollout, forced unlock or anonymous volume. Application
files are root-owned and non-writable; the launch also requires read-only
root. Node is PID 1 and handles SIGTERM/SIGINT via the runner. `/live` and
`/ready` are loopback-only process checks; do not publish health ports. A
successful signal exit with no active/paused marker permits a successor on
**the same** volume. Unknown or unsuccessful exit is not safe handoff; preserve
the volume and investigate, even if a process restart appears possible.

### What the smoke proves

The smoke runs the exact built image by local ID on a private internal
Docker bridge in isolated gateway mode with no published ports, a random sandbox-only Rabbit
credential, and disposable unauthenticated single-member Mongo replica set.
It exercises direct delivery, an A/B → A/C joined amendment with normalized
candidates, SIGTERM with a real admitted Mongo operation and a queued
successor, and clean restart processing the queued delivery. It interrupts
another admitted delivery with SIGKILL and verifies the retained `0600`
active marker and that a successor cannot consume on the same volume. It
also rejects an absent mount, permissive mount mode, and a live overlapping
owner. It asserts zero consumers for a missing named volume (including a
raw Docker launch that implicitly creates it), an unprovisioned existing
volume, and a tmpfs-backed named volume inspected both before and after the
test holder is killed with SIGKILL and its contents disappear. Mongo URIs
without replica-set discovery are also tested for zero consumers.
It is **not** real producer, HA, production equivalence or registry/release
acceptance. The reusable CI workflow builds/smokes and uploads sanitized JSON
only; image release is a separate, explicitly authorized workflow, not
included here.
