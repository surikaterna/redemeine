#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source ../../scripts/projection-mongo-version.sh
PORT="${REDEMEINE_MONGO_PORT:-27134}"
CONTAINER="redemeine-greenfield-$RANDOM-$PORT"
CACHE_GB=0.25
# Hundreds of fresh adapter turns culminate in near-16-MiB updates. Check BSON
# preflight, not WiredTiger transaction-cache exhaustion on MongoDB 6.
if [[ "${1:-}" == "--modifier-matrix" ]]; then CACHE_GB=1; fi
cleanup() {
  local result=$?
  if [[ "$result" != 0 ]]; then
    for port in "$PORT" "$((PORT + 1))" "$((PORT + 2))"; do
      docker exec "$CONTAINER" sh -c 'grep -Ei "rollback|election|sync source|stepdown" "$1" | tail -35' -- "/tmp/log-$port" >&2 || true
    done
  fi
  docker rm -fv "$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach --name "$CONTAINER" --network host "$MONGO_IMAGE" bash -ec '
  for port in "$1" "$(($1 + 1))" "$(($1 + 2))"; do
    mkdir -p "/tmp/db-$port"
    mongod --fork --logpath "/tmp/log-$port" --dbpath "/tmp/db-$port" \
      --port "$port" --bind_ip 127.0.0.1 --replSet greenfield --wiredTigerCacheSizeGB "$2" \
      --setParameter enableTestCommands=1 --setParameter diagnosticDataCollectionEnabled=false
  done
  tail -f /dev/null
' -- "$PORT" "$CACHE_GB" >/dev/null

for i in $(seq 1 60); do
  if docker exec "$CONTAINER" test -d "/tmp/db-$((PORT + 2))"; then
    if docker exec "$CONTAINER" mongosh --port "$((PORT + 2))" --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1; then
      break
    fi
  fi
  if [[ "$i" == 60 ]]; then docker logs "$CONTAINER" >&2; exit 1; fi
  sleep 1
done

docker exec "$CONTAINER" mongosh --port "$PORT" --quiet --eval \
  "rs.initiate({_id:'greenfield',members:[
    {_id:0,host:'127.0.0.1:${PORT}',priority:1},
    {_id:1,host:'127.0.0.1:$((PORT+1))',priority:1},
    {_id:2,host:'127.0.0.1:$((PORT+2))',priority:1}
  ],settings:{catchUpTimeoutMillis:0,chainingAllowed:false}})" >/dev/null

URI="mongodb://127.0.0.1:$PORT,127.0.0.1:$((PORT + 1)),127.0.0.1:$((PORT + 2))/?replicaSet=greenfield"
export REDEMEINE_EXPECTED_MONGO_VERSION="$MONGO_VERSION"
if [[ "${1:-}" == "--modifier-matrix" ]]; then
  # Do not let the Mongo package's tsconfig remap both revisions to one core module.
  REDEMEINE_MONGO_URI="$URI" pnpm exec tsx --tsconfig ../../tsconfig.json integration/greenfield/realModifierMatrix.mjs
elif [[ "${1:-}" == "--modifiers-only" ]]; then
  cd ../..
  REDEMEINE_GREENFIELD_MODIFIER_URI="$URI" pnpm exec jest --runInBand \
    packages/projection-runtime-store-mongodb/test/liveGreenfieldViewModifiers.test.ts
else
  REDEMEINE_MONGO_URI="$URI" pnpm exec tsx integration/greenfield/realGreenfieldMongo.ts
fi
