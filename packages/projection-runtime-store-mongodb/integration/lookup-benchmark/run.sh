#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

version="${1:?Usage: bash run.sh 6.0.27|8.0.14}"
case "$version" in 6.0.27|8.0.14) ;; *) exit 2 ;; esac
name="redemeine-r2k9-${version//./-}-$$"
volume="$name-data"
rabbit="$name-rabbit"
if docker container inspect "$name" >/dev/null 2>&1 || docker volume inspect "$volume" >/dev/null 2>&1; then
  echo "Refusing to reuse $name or $volume" >&2
  exit 1
fi
phase="${LOOKUP_PHASE:-read}"
case "$phase" in read|ack|amendment) ;; *) exit 2 ;; esac
needs_rabbit=false
if [[ "$phase" != read ]]; then needs_rabbit=true; fi
if $needs_rabbit && docker container inspect "$rabbit" >/dev/null 2>&1; then
  echo "Refusing to reuse $rabbit" >&2
  exit 1
fi

docker volume create "$volume" >/dev/null
cleanup() {
  docker rm -f -v "$name" >/dev/null 2>&1 || true
  if $needs_rabbit; then docker rm -f -v "$rabbit" >/dev/null 2>&1 || true; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker run -d --name "$name" --memory=2g --memory-swap=2g --cpus=2 \
  --mount "type=volume,source=$volume,target=/data/db" -p 127.0.0.1::27017 \
  "mongo:$version" --replSet lookupbench --bind_ip_all --wiredTigerCacheSizeGB 0.35 --oplogSize 256 >/dev/null

for (( attempt=0; attempt<60; attempt++ )); do
  if docker exec "$name" mongosh --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$name" mongosh --quiet --eval \
  'const r=rs.initiate({_id:"lookupbench",members:[{_id:0,host:"127.0.0.1:27017"}]}); if (r.ok !== 1) throw Error(EJSON.stringify(r));' >&2
port="$(docker port "$name" 27017/tcp)"
if $needs_rabbit; then
  docker run -d --name "$rabbit" --memory=512m --memory-swap=512m --cpus=1 \
    -e RABBITMQ_DEFAULT_USER=lookup -e RABBITMQ_DEFAULT_PASS=lookup \
    -e 'RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2 +A 4' -e 'RABBITMQ_CTL_ERL_ARGS=+S 2:2' \
    -p 127.0.0.1::5672 rabbitmq:4.1.4-alpine >/dev/null
  for (( attempt=0; attempt<60; attempt++ )); do
    if docker exec --user rabbitmq "$rabbit" rabbitmq-diagnostics -q check_running >/dev/null 2>&1; then break; fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$rabbit") != true ]]; then break; fi
    sleep 1
  done
  if ! docker exec --user rabbitmq "$rabbit" rabbitmq-diagnostics -q check_running >&2; then
    docker logs --tail 60 "$rabbit" >&2
    exit 1
  fi
  rabbit_port="$(docker port "$rabbit" 5672/tcp)"
  export LOOKUP_RABBIT_URI="amqp://lookup:lookup@127.0.0.1:${rabbit_port##*:}"
  export LOOKUP_RABBIT_CONTAINER="$rabbit"
fi
entry=main.mjs
if [[ "$phase" == amendment ]]; then entry=../amendment-benchmark/main.mjs; fi
LOOKUP_UPSTREAM_PORT="${port##*:}" LOOKUP_CONTAINER="$name" node --expose-gc "$entry"
