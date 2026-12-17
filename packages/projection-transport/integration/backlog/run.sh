#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
source ../../scripts/projection-mongo-version.sh
list=false
if [[ ${1:-} == --list ]]; then list=true; shift; fi
if (( $# == 0 )); then set -- hot disjoint shared sailing; fi
if [[ -v BACKLOG_FROM && $1 != matrix ]]; then exit 2; fi
cases=()
from=1
if [[ $1 == matrix || $1 == smoke ]]; then
  (( $# == 1 )) || exit 2
  source integration/backlog/matrix.sh
else
  credits=${BACKLOG_CREDITS:-1}
  [[ $credits =~ ^[0-9[:blank:]]+$ ]] || exit 2
  read -ra sweep <<< "$credits"
  (( ${#sweep[@]} )) || exit 2
  for shape in "$@"; do
    case "$shape" in
      credit) cases+=(credit); continue ;;
      hot|disjoint|shared|sailing) ;;
      *) echo "Invalid backlog shape: $shape" >&2; exit 2 ;;
    esac
    for credit in "${sweep[@]}"; do
      [[ $credit =~ ^(1|2|10|25|50)$ ]] || exit 2
      cases+=("$shape $credit")
    done
  done
fi
if $list; then printf '%s\n' "${cases[@]:from-1}"; exit 0; fi

work=$(mktemp -d)
mongo=''
rabbit=''
network=''
cleanup() {
  local result=$?
  if [[ -n "$mongo" ]]; then docker rm -fv "$mongo" >/dev/null || result=1; fi
  if [[ -n "$rabbit" ]]; then docker rm -fv "$rabbit" >/dev/null || result=1; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null || result=1; fi
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
port=${BACKLOG_PORT:-37234}
[[ "$port" =~ ^[1-5][0-9]{4}$ ]] || exit 2
network=$(docker network create "projection-backlog-$$-$RANDOM")
test_commands=0
if [[ ${1:-} == smoke ]]; then test_commands=1; fi
mongo=$(docker run --rm -d --network "$network" -p "127.0.0.1:$port-$((port+2)):$port-$((port+2))" "$MONGO_IMAGE" bash -ec '
  for p in "$1" "$(($1+1))" "$(($1+2))"; do
    mkdir "/tmp/db-$p"
    mongod --fork --logpath "/tmp/log-$p" --dbpath "/tmp/db-$p" --port "$p" \
      --bind_ip_all --setParameter enableTestCommands="$2" --replSet greenfield --wiredTigerCacheSizeGB 0.25
  done
  exec tail -f /dev/null
' -- "$port" "$test_commands")
rabbit=$(docker run --rm -d --network "$network" -p "127.0.0.1:$((port+3)):5672" \
  -e 'RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2 -rabbit max_message_size 65536 quorum_relaxed_checks_on_redeclaration false' rabbitmq:4.1.4-alpine)
ctl=(docker exec --user rabbitmq "$rabbit" rabbitmqctl --quiet)
for attempt in {1..30}; do
  if "${ctl[@]}" await_startup --timeout 45 >/dev/null 2>&1 &&
    docker exec "$mongo" mongosh --port "$((port+2))" --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1; then break; fi
  if (( attempt == 30 )); then echo 'Backlog stack failed to start' >&2; exit 1; fi
  sleep 1
done
bash ../../scripts/check-greenfield-rabbit-provisioning.sh "${ctl[@]}" >&2
[[ $("${ctl[@]}" eval 'application:get_env(rabbit, max_message_size).') == '{ok,65536}' ]]
docker exec "$mongo" mongosh --port "$port" --quiet --eval \
  "rs.initiate({_id:'greenfield',members:[
    {_id:0,host:'127.0.0.1:$port'},
    {_id:1,host:'127.0.0.1:$((port+1))'},
    {_id:2,host:'127.0.0.1:$((port+2))'}
  ]})" >/dev/null
export REDEMEINE_MONGO_URI="mongodb://127.0.0.1:$port,127.0.0.1:$((port+1)),127.0.0.1:$((port+2))/?replicaSet=greenfield"
export REDEMEINE_RABBIT_URI="amqp://guest:guest@127.0.0.1:$((port+3))"
export REDEMEINE_EXPECTED_MONGO_VERSION="$MONGO_VERSION" GREENFIELD_TEST_DIRECTORY="$work"
export GREENFIELD_REVISION="$(git rev-parse HEAD)" GREENFIELD_DIRTY="$(if [[ -n "$(git status --porcelain)" ]]; then echo true; else echo false; fi)"
for ((i=from-1; i<${#cases[@]}; i++)); do
  if [[ $1 == matrix ]]; then
    export BACKLOG_ROUND=$((1 + i / round_size))
    echo "$(date -u +%FT%TZ) $((i+1)) ${cases[i]}" >&2
  fi
  if [[ ${cases[i]} == credit ]]; then
    timeout 600 pnpm exec tsx --tsconfig tsconfig.integration.json integration/credit/run.ts
  else
    read -ra args <<< "${cases[i]}"
    timeout 600 pnpm exec tsx --tsconfig tsconfig.integration.json integration/backlog/run.ts "${args[@]}"
  fi
done
