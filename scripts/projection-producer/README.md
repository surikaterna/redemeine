# Stock producer acceptance — redemeine-jw4s.4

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
RUNNER_RECEIPT=/tmp/opencode/jw4s2-7b8e4b9.Rqt8O3/receipts/runner.json
ROOT=$(mktemp -d /tmp/opencode/jw4s4.XXXXXXXX)
NET=jw4s4-$(openssl rand -hex 8)
# Set these to the exact approved, locally preloaded repo digests:
: "${MONGO_IMAGE:?expected mongo:8.0.17@sha256:...}"
: "${RABBIT_IMAGE:?expected rabbitmq:4.1.4-management@sha256:...}"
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
build; image labels are consistency checks, not signed provenance. The `.2`
runner uses the pinned local image `sha256:538422f51d0593d0a9fd4b6f7f50ca8cd51aaa53476dda23de129ea9a3aa0295`.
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
- Two Mongo application commands for the direct Sailing turn. The warmed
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

## Execution record and current blockers

The pinned offline stock build was attempted and **failed**: BuildKit had
the pinned base but not the `npm@11.12.1` install layer/closure, and npm
received `EAI_AGAIN` under `--network=none`. No approved alternate build
mirror or stock c2 image was supplied. Mongo 8.0.17 and RabbitMQ
4.1.4-management were also not preloaded. The full scenarios therefore
have not run; an older dispatcher image or a harness AMQP publish is not a
substitute.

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
