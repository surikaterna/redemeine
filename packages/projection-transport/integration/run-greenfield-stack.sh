#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source ../../scripts/projection-mongo-version.sh
MONGO_PORT="${REDEMEINE_MONGO_PORT:-27234}"
RABBIT_PORT="${REDEMEINE_RABBIT_PORT:-27238}"
MONGO="redemeine-greenfield-stack-mongo-$MONGO_PORT-$RANDOM"
RABBIT="redemeine-greenfield-stack-rabbit-$RABBIT_PORT-$RANDOM"
WORK="$(mktemp -d)"
RECEIPT="${GREENFIELD_RECEIPT:-${TMPDIR:-/tmp}/redemeine-greenfield-${MONGO_VERSION}-$(date +%s).json}"
STRACE="${GREENFIELD_STRACE:-$(command -v strace || true)}"
cleanup() {
  local result=$?
  if [[ "$result" != 0 ]]; then
    docker logs --tail 20 "$RABBIT" >&2 || true
    docker logs --tail 20 "$MONGO" >&2 || true
  fi
  docker rm -fv "$MONGO" "$RABBIT" >/dev/null 2>&1 || true
  rm -rf -- "$WORK"
}
trap cleanup EXIT
if [[ ! -x "$STRACE" ]]; then echo 'strace is required for the Linux owner I/O gate (or set GREENFIELD_STRACE).' >&2; exit 2; fi
pnpm exec turbo run build --filter=@redemeine/projection-transport >&2

docker run --detach --name "$MONGO" --network host "$MONGO_IMAGE" bash -ec '
  for port in "$1" "$(($1 + 1))" "$(($1 + 2))"; do
    mkdir -p "/tmp/db-$port"
    mongod --fork --logpath "/tmp/log-$port" --dbpath "/tmp/db-$port" --port "$port" \
      --bind_ip 127.0.0.1 --replSet greenfield --wiredTigerCacheSizeGB 0.25 \
      --setParameter enableTestCommands=1 --setParameter diagnosticDataCollectionEnabled=false
  done
  exec tail -f /dev/null
' -- "$MONGO_PORT" >/dev/null
rabbit_limits=''
if [[ "${GREENFIELD_DIRECT_WINDOW:-0}" == 1 ]]; then rabbit_limits=' max_message_size 65536'; fi
docker run --detach --name "$RABBIT" --publish "127.0.0.1:$RABBIT_PORT:5672" \
  -e "RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2 -rabbit quorum_relaxed_checks_on_redeclaration false$rabbit_limits" rabbitmq:4.1.4-alpine >/dev/null

# Docker can accept TCP before the Rabbit node is registered with epmd.
if ! timeout -k 2s 60s bash -eu -c '
  probe() { timeout --foreground -k 1s 5s "$@"; }
  while true; do
    if [[ "$(probe docker inspect --format "{{.State.Running}}" "$1")" != true ]]; then
      echo "Rabbit container $1 is not running or could not be inspected" >&2
      exit 1
    fi
    if probe docker exec --user rabbitmq "$1" rabbitmq-diagnostics -q ping >/dev/null 2>&1 &&
       probe bash -c "exec 3<>/dev/tcp/127.0.0.1/\$1" -- "$2" 2>/dev/null &&
       probe docker exec "$3" mongosh --port "$4" --quiet --eval "db.adminCommand({ping:1}).ok" >/dev/null 2>&1; then
      exit 0
    fi
    sleep 1
  done
' -- "$RABBIT" "$RABBIT_PORT" "$MONGO" "$((MONGO_PORT + 2))"; then
  echo 'Stack readiness failed: Rabbit node ping, AMQP TCP and Mongo ping required within 60s' >&2
  exit 1
fi
rabbitctl=(docker exec --user rabbitmq "$RABBIT" rabbitmqctl --quiet)
timeout -k 2s 50s "${rabbitctl[@]}" await_startup --timeout 45
bash ../../scripts/check-greenfield-rabbit-provisioning.sh "${rabbitctl[@]}"
if [[ -n "$rabbit_limits" ]]; then
  [[ $("${rabbitctl[@]}" eval 'application:get_env(rabbit, max_message_size).') == '{ok,65536}' ]]
fi
docker exec "$MONGO" mongosh --port "$MONGO_PORT" --quiet --eval \
  "rs.initiate({_id:'greenfield',members:[
    {_id:0,host:'127.0.0.1:${MONGO_PORT}'},
    {_id:1,host:'127.0.0.1:$((MONGO_PORT+1))'},
    {_id:2,host:'127.0.0.1:$((MONGO_PORT+2))'}
  ]})" >/dev/null

REDEMEINE_MONGO_URI="mongodb://127.0.0.1:$MONGO_PORT,127.0.0.1:$((MONGO_PORT+1)),127.0.0.1:$((MONGO_PORT+2))/?replicaSet=greenfield" \
REDEMEINE_RABBIT_URI="amqp://guest:guest@127.0.0.1:$RABBIT_PORT" \
REDEMEINE_EXPECTED_MONGO_VERSION="$MONGO_VERSION" GREENFIELD_TEST_DIRECTORY="$WORK" \
GREENFIELD_MEASURED="${GREENFIELD_MEASURED:-100}" GREENFIELD_RECEIPT="$RECEIPT" GREENFIELD_REVISION="$(git rev-parse HEAD)" GREENFIELD_STRACE="$STRACE" \
GREENFIELD_DIRTY="$(if [[ -n "$(git status --porcelain)" ]]; then printf true; else printf false; fi)" \
  timeout 600 pnpm exec tsx --tsconfig tsconfig.integration.json integration/greenfield/realGreenfieldStack.ts
if [[ "${GREENFIELD_PACKED:-0}" == 1 ]]; then
  pnpm --dir ../.. exec turbo run build --filter=@redemeine/projection... --filter=@redemeine/projection-runtime-store-inmemory...
  REDEMEINE_MONGO_URI="mongodb://127.0.0.1:$MONGO_PORT,127.0.0.1:$((MONGO_PORT+1)),127.0.0.1:$((MONGO_PORT+2))/?replicaSet=greenfield" \
  REDEMEINE_RABBIT_URI="amqp://guest:guest@127.0.0.1:$RABBIT_PORT" \
    pnpm --dir ../.. run check:projection-contract-consumer
fi
printf 'Greenfield receipt: %s\n' "$RECEIPT"
sha256sum "$RECEIPT"
