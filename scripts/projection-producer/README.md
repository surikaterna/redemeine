# Stock producer acceptance — redemeine-9tsp.13

The local runner and smoke pins in `pins.mjs` correspond to integration
revision `81b4b85bb38bae9e0cb0bd2c3574f9385443624b`. Stock publisher and
service pins are unchanged. Both single-node Rabbit launchers check strict
provisioning before admission; check **every** serving node in a cluster.

This local-only gate uses synthetic data. It does not publish an image, deploy,
access production, or copy Tapeworm source into this repository. Do not treat
these tests as evidence for production, Pylons, or PR #178.

## Run

Use Node 24, pnpm 11, and a disposable local Linux/amd64 Docker daemon with
isolated bridge support. Before running, preload all approved artifacts. The
stock build helper uses the default local builder, `--network=none`, no base
pull, and an external mode-0700 archive context. It fails if the approved
dependency/build cache is missing. Do not change it to an unrestricted build.

```bash
set -euo pipefail
umask 077
# Explicit project-root sibling repository, not a path relative to the worktree.
PUBLISHER_IMAGE_ID=$(bash scripts/projection-producer/build.sh /home/sprawl/projects/tapeworm)
RUNNER_RECEIPT="${RUNNER_RECEIPT:?Set the path to the pinned runner.json}"
ROOT=$(mktemp -d /tmp/opencode/jw4s4.XXXXXXXX)
NET=jw4s4-$(openssl rand -hex 8)
MONGO_IMAGE=mongo:8.0.17@sha256:f76c917358b2c4ca1272dd160c82a762408e4e35c8174bf0aede36e7423dbf74
RABBIT_IMAGE=rabbitmq:4.1.4-management@sha256:1021c980f89ffafd43a7a0a583a847a2ba71f1f1ad9a574136849fcce167180b
pnpm --filter @redemeine/projection-transport run test:greenfield-producer -- \
  --publisher-image-id "$PUBLISHER_IMAGE_ID" --runner-receipt "$RUNNER_RECEIPT" \
  --mongo-image "$MONGO_IMAGE" --rabbit-image "$RABBIT_IMAGE" \
  --run-root "$ROOT" --network "$NET" --receipt "$ROOT/receipt.json"
```

The private source pin is `c2b657cb00dde60271e235dec917a7fee28d92f0`;
the curated archive SHA-256 is
`fd34486575e7d1ae1cac1fb749a9de4b4c97ff6c1c7d05ee6df0018e7070e7e4`.
Both stock Dockerfile stages resolve Node 26.9.0 Alpine at digest
`sha256:dbaa92e5758cbbcf85d65d5403fdb530fe3442cbe8c6dbfb7ef23365450d5070`;
the Dockerfile installs npm 11.12.1. Pass only the ID returned by that local
build or an authorized separate stock build with the same pins and recorded
provenance. Image labels are consistency checks, not signed provenance. The `.13`
runner uses the pinned local image `sha256:201990be69aae67b5d9a547fe41cfecf06d1f9277b7abd1895647a7cf810a8df`.
The gate checks that receipt, its sibling build/smoke receipts and the baked
entry and definitions. The image has no portable registry digest.

The stack publishes no ports. It generates per-run credentials and provisions
separate vhosts, source databases, users and feed keys. The stock CLI has no
command override. Its publisher must be the only source of AMQP publications.
The controller uses Tapeworm EventStore 0.6.0 and Mongo persistence 3.1.0 from
the qualified image for synthetic appends and checks majority-visible commit
rows. It provisions bindings and observes a separate bound queue, but never
calls AMQP `publish` or `sendToQueue`. The worker mounts an explicitly
commissioned no-copy owner volume; the successor is admitted only after the
receipt's clean-stop check. Unclean runner state retains its volume. The
operator owns the local built publisher artifact and should remove it by its
recorded ID once no longer needed; the qualification itself borrows both images.

## What the receipt gates

- Durable multi-event Order, a direct Sailing turn, and a warm Sailing join
  from A/B to C,A,A (normalized A/C); exact members and progress, matching
  commit/event IDs, headers, payload hash, stock confirm, and consumer ACK.
- Two Mongo application commands for a direct, already-seeded Sailing turn.
  Cold inserts can require transactions and are counted separately. The warmed
  Order join also runs the baked direct Order registration: expect **two
  Order + five joined** commands, not five for the whole delivery. Cold
  ownership and seeding are separate. A Mongo wire observer tags runner
  connections by `appName`; fixture, capture, checkpoint and majority-read
  assertions are not runner commands. Handshakes and session teardown are
  excluded. The runner receives only target-DB credentials.
- Drop one actual `Basic.Ack` frame, then let the first runner drain and close.
  RabbitMQ must requeue that unacknowledged delivery and give the same message
  ID and bytes to the successor with `redelivered=true`. State and progress
  must not change; no duplicate write or transaction commit is allowed.
- A stock publish in the isolated negative vhost matches neither its
  wrong-partition nor wrong-collection binding. Require `Basic.Return 312`
  and independently observe Rabbit's publisher confirm; even with that confirm,
  require the producer checkpoint to be unchanged before and after clean stop.
  No worker delivery or target mutation is allowed. The worker's separate
  Rabbit credential must be denied access to that vhost.

## Historical preparation and execution record (redemeine-jw4s.4)

The initial offline attempt lacked the `npm@11.12.1` install closure and
stopped at `EAI_AGAIN`. After separate preparation was authorized, the
official Docker Hub linux/amd64 service manifests above were pulled by
digest. The unchanged stock Dockerfile was built on the local daemon from
the verified `git archive`. The context stayed in an owner-only scratch
directory, with tracked file modes preserved. The build network had no
default route; an isolated preparation-only TLS forwarding proxy allowed
only `registry.npmjs.org:443` and `dl-cdn.alpinelinux.org:443` and recorded
a blocked non-registry request. There were no credential mounts, remote
builders, or image exports to a registry. The stock npm build performed
its normal dependency audit against the public registry: the development
stage reported 9 moderate, 3 high, and 2 critical advisories; the production
install reported 0 at build time. This is not a security clearance for the image.

The prepared local image is
`sha256:aff7314a52462cf0e2e7a7885b67748d0fe3b49ca94048d5ce2d2486f8792985`.
Its npm lock SHA-256 is `6d287ebdbe3ddd875646238abbff62fdecfa850b34cbb368d49faad5b3462420`;
the build installed Alpine 3.24.2 `tini` 0.19.0-r3. A local provenance
receipt and build/destination log hashes are in
`/tmp/opencode/jw4s4-allowed-build.PPhi4QpD/preparation.json`.
The preparation proxy and network were removed before acceptance. The
runtime checks the worker and stock containers have no IPv4 default route,
and disables IPv6 and publishes no ports on the isolated network.

Initial full runs stopped before publication because extraction with a
private umask did not preserve the manifest file mode: the stock nonroot
entrypoint could not read `/app/package.json`. A networkless control
reproduced the exact Node error. The unusable image was removed by its ID.
After the corrected build, a full attempt measured stock publication,
publisher confirm, consumer ACK, and checkpoint advance for cold Sailing A,
then failed on the observer's next capture. Failure receipts are retained
separately from acceptance evidence. An older dispatcher image or a
harness AMQP publish is not a substitute.

The corrected full gate then passed on Mongo 8.0.17 and RabbitMQ
4.1.4-management: majority-visible Order amendments went from two to
three; Sailing membership moved from A/B to A/C with matching progress.
The warmed direct Sailing turn used two Mongo commands, and the warmed
combined Order/Sailing turn used two direct plus five joined commands.
The cold first Sailing used four commands (including the epoch read); the
two later Sailing seeds used three each. No runner source query was
observed. The withheld consumer ACK caused broker redelivery of the same
message and a clean successor ACK with four read commands and no writes.
In the unroutable lane, the broker returned 312 `NO_ROUTE` even though it
sent a publisher confirm. The initial checkpoint hash did not change,
and no consumer was admitted to that lane. Acceptance run receipts are
local scratch, not committed runtime artifacts.

`--infrastructure-only` is a separate diagnostic: omit publisher and service
flags and supply the same runner receipt, fresh root/network, and output
path. It uses the `.2` fixture images (Mongo 8.0.14 / RabbitMQ 4.1.4-alpine),
starts the exact runner, but performs **no AMQP publication**. It measured
readiness and clean stop, worker denial by the foreign vhost (530) and by
both source DB ACLs, a majority-persisted two-event Order, no idle runner
Mongo commands, a separately attributed observer `create`, `update`,
`commitTransaction` control, and run-resource cleanup. A Mongo profiler
control was tried and omitted `commitTransaction`; the accounting therefore
uses the wire observer instead. `infrastructure-only` is not a pass and
does not establish any delivery budget, durable projected effects, ACK
redelivery, or producer checkpoint outcome.

Historical `.2` smoke measured image/owner lifecycle and projected states with
direct harness injection; historical greenfield service harness measured
2/5 command budgets. Neither proves stock routing or these combined baked
registrations. Producer confirm-before-checkpoint crash, history-gap repair,
alternate exchange, availability and scale remain out of scope.
