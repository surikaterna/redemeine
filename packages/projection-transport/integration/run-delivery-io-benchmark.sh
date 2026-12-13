#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source ../../scripts/projection-mongo-version.sh
RABBIT_IMAGE="rabbitmq:4.1.4-alpine"
mongo=""
rabbit=""
cleanup() {
  if [[ -n "$rabbit" ]]; then docker rm -fv "$rabbit" >/dev/null; fi
  if [[ -n "$mongo" ]]; then docker rm -fv "$mongo" >/dev/null; fi
}
trap cleanup EXIT

wait_ready() {
  local attempt
  for attempt in {1..60}; do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "Timed out waiting for $*" >&2
  return 1
}

# Docker allocates the host ports atomically; only these fresh containers/volumes are removed.
mongo=$(docker run --detach --publish 127.0.0.1::27017 "$MONGO_IMAGE" --replSet rs0 --bind_ip_all)
rabbit=$(docker run --detach --publish 127.0.0.1::5672 "$RABBIT_IMAGE")
mongo_address=$(docker port "$mongo" 27017/tcp)
rabbit_address=$(docker port "$rabbit" 5672/tcp)
wait_ready docker exec "$mongo" mongosh --quiet --eval 'if (db.adminCommand({ping:1}).ok !== 1) quit(1)'
docker exec "$mongo" mongosh --quiet --eval \
  'if (rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]}).ok !== 1) quit(1)' >/dev/null
wait_ready docker exec "$mongo" mongosh --quiet --eval 'if (!db.hello().isWritablePrimary) quit(1)'
wait_ready docker exec "$rabbit" rabbitmq-diagnostics -q check_running
wait_ready docker exec "$rabbit" rabbitmq-diagnostics -q check_port_listener 5672

REDEMEINE_DELIVERY_MONGO_URI="mongodb://${mongo_address}/?replicaSet=rs0&directConnection=true" \
REDEMEINE_DELIVERY_RABBIT_URI="amqp://${rabbit_address}" \
REDEMEINE_DELIVERY_MONGO_IMAGE="$(docker image inspect "$MONGO_IMAGE" --format '{{index .RepoDigests 0}}')" \
REDEMEINE_DELIVERY_RABBIT_IMAGE="$(docker image inspect "$RABBIT_IMAGE" --format '{{index .RepoDigests 0}}')" \
REDEMEINE_DELIVERY_GIT_SHA="$(git rev-parse HEAD)" \
  ./node_modules/.bin/tsx --tsconfig tsconfig.integration.json integration/deliveryIoBenchmark.ts "$@"
