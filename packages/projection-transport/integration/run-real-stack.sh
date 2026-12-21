#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/../../../scripts/projection-mongo-version.sh"
MONGO_CONTAINER="redemeine-transport-mongo-$RANDOM"
available_port() {
  local port listeners
  while true; do
    port=$((30000 + RANDOM % 20000))
    listeners="$(ss -Hltn "sport = :$port")" || return
    if [[ -z "$listeners" ]]; then
      printf '%s' "$port"
      return
    fi
  done
}

MONGO_PORT="${REDEMEINE_TRANSPORT_MONGO_PORT:-$(available_port)}"
GIT_SHA="$(git rev-parse HEAD)"
WORK_DIR="$(mktemp -d)"
EVIDENCE_PATH="$WORK_DIR/evidence.json"
MEMBERSHIP_EVIDENCE_PATH="$WORK_DIR/memberships.json"
JOIN_INITIALIZATION_EVIDENCE_PATH="$WORK_DIR/join-initialization.json"
RECEIPT_PATH="${REDEMEINE_ZYFY4_RECEIPT_PATH:-${TMPDIR:-/tmp}/redemeine-zyfy4-${GIT_SHA}-mongo-${MONGO_VERSION}.json}"

cleanup() {
  docker rm -fv "$MONGO_CONTAINER" >/dev/null 2>&1 || true
  rm -rf -- "$WORK_DIR"
}
trap cleanup EXIT

docker run --detach --name "$MONGO_CONTAINER" --network host \
  "$MONGO_IMAGE" mongod --port "$MONGO_PORT" --replSet rs0 --bind_ip 127.0.0.1 --setParameter enableTestCommands=1 >/dev/null
for _ in $(seq 1 60); do
  if [[ "$(docker inspect "$MONGO_CONTAINER" --format '{{.State.Running}}')" != true ]]; then
    docker logs "$MONGO_CONTAINER"
    exit 1
  fi
  docker exec "$MONGO_CONTAINER" mongosh --port "$MONGO_PORT" --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$MONGO_CONTAINER" mongosh --port "$MONGO_PORT" --quiet --eval \
  "rs.initiate({_id:'rs0',members:[{_id:0,host:'localhost:${MONGO_PORT}'}]})" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$MONGO_CONTAINER" mongosh --port "$MONGO_PORT" --quiet --eval 'if (!db.hello().isWritablePrimary) quit(1)' >/dev/null 2>&1 && break
  sleep 1
done
MONGO_DIGEST="$(docker image inspect "$MONGO_IMAGE" --format '{{index .RepoDigests 0}}')"
export REDEMEINE_MONGO_URI="mongodb://localhost:${MONGO_PORT}/?replicaSet=rs0"
export REDEMEINE_GIT_SHA="$GIT_SHA" REDEMEINE_EXPECTED_MONGO_VERSION="$MONGO_VERSION"
export REDEMEINE_MEMBERSHIP_EVIDENCE_PATH="$MEMBERSHIP_EVIDENCE_PATH"
export REDEMEINE_JOIN_INITIALIZATION_EVIDENCE_PATH="$JOIN_INITIALIZATION_EVIDENCE_PATH"
export REDEMEINE_INDEXED_EVIDENCE_PATH="$WORK_DIR/indexed.json"
REDEMEINE_MONGO_DIGEST="$MONGO_DIGEST" REDEMEINE_EVIDENCE_PATH="$REDEMEINE_INDEXED_EVIDENCE_PATH" \
pnpm exec tsx integration/realStack.ts
pnpm run test:real-join-memberships
pnpm run test:join-initialization
export REDEMEINE_EVIDENCE_PATH="$EVIDENCE_PATH"
pnpm exec tsx integration/combineStackEvidence.ts

docker rm -fv "$MONGO_CONTAINER" >/dev/null
REDEMEINE_EVIDENCE_PATH="$EVIDENCE_PATH" REDEMEINE_RECEIPT_PATH="$RECEIPT_PATH" \
REDEMEINE_MONGO_CONTAINER="$MONGO_CONTAINER" \
pnpm exec tsx integration/finalizeReceipt.ts
