#!/usr/bin/env bash
set -euo pipefail
umask 077

# Cache-only by design. Use a disposable builder with an approved preloaded
# closure; never send this source archive to a remote builder.
[[ $# == 1 && "$1" == /* ]] || { echo 'Usage: build.sh ABSOLUTE_TAPEWORM_REPO' >&2; exit 2; }
unset BUILDX_BUILDER
endpoint=$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')
[[ "${DOCKER_HOST:-$endpoint}" == unix://* && "$endpoint" == unix://* && $(docker context show) == default ]]
[[ $(docker buildx inspect default | awk '$1 == "Driver:" { print $2 }') == docker ]]

pin=c2b657cb00dde60271e235dec917a7fee28d92f0
archive=fd34486575e7d1ae1cac1fb749a9de4b4c97ff6c1c7d05ee6df0018e7070e7e4
base=sha256:dbaa92e5758cbbcf85d65d5403fdb530fe3442cbe8c6dbfb7ef23365450d5070
[[ $(docker image inspect node:26.9.0-alpine --format '{{.Id}}') == "$base" ]]
root=$(mktemp -d /tmp/opencode/jw4s4-stock.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$root/context"
git -C "$1" archive "$pin" package.json package-lock.json turbo.json tsconfig.base.json \
  packages/tapeworm packages/tapeworm_dispatcher_mdb_rmq > "$root/context.tar"
[[ $(sha256sum < "$root/context.tar" | cut -d' ' -f1) == "$archive" ]]
# The context's parent is private; retain tracked file modes so the stock
# nonroot process can read COPYed manifests in the resulting image.
tar --same-permissions -xf "$root/context.tar" -C "$root/context"
if ! timeout --kill-after=5 180 docker buildx build --builder default --network=none --pull=false \
  --platform linux/amd64 --progress plain --load --iidfile "$root/iid" \
  --build-arg REVISION="$pin" --build-arg VERSION=0.2.0 --build-arg CORE_VERSION=0.6.0 \
  -f "$root/context/packages/tapeworm_dispatcher_mdb_rmq/Dockerfile" "$root/context" > "$root/build.log" 2>&1; then
  echo 'Stock publisher build failed; an approved build cache/dependency closure is required.' >&2
  exit 1
fi
grep -q "node:26.9.0-alpine@$base" "$root/build.log"
[[ $(docker image inspect node:26.9.0-alpine --format '{{.Id}}') == "$base" ]]
docker image inspect "$(cat "$root/iid")" --format '{{.Id}}'
