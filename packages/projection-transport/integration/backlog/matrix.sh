# Sourced from run.sh after the disposable stack is ready.
trial() {
  timeout 600 pnpm exec tsx --tsconfig tsconfig.integration.json integration/backlog/run.ts "$@"
}
if [[ $exec_mode == smoke ]]; then
  export BACKLOG_COUNT=10
  trial disjoint 2 window proof
  trial disjoint 1 parallel proof
  trial shared 50 indexed
  trial disjoint 10 indexed
  trial hot 2 indexed
  trial hot 1 serial
  trial shared 2 window
  trial disjoint 50 chain
  trial disjoint 10 pair
  for control in history separate both; do trial disjoint 50 "$control"; done
  trial sailing 50 joined
  return
fi
cases=()
for shape in disjoint shared hot; do
  for credit in 1 2 10 25 50; do
    for variant in indexed serial window pair parallel chain; do
      if [[ $credit == 1 && ( $variant == window || $variant == chain ) ]]; then continue; fi
      cases+=("$shape $credit $variant")
    done
  done
done
for control in history separate both; do cases+=("disjoint 50 $control"); done
cases+=("sailing 50 joined")
from=${BACKLOG_FROM:-1}
[[ "$from" =~ ^[1-9][0-9]*$ ]] && ((from <= 2 * ${#cases[@]})) || exit 2
for BACKLOG_ROUND in 1 2; do
  export BACKLOG_ROUND
  for ((i=0; i<${#cases[@]}; i++)); do
    ordinal=$(((BACKLOG_ROUND - 1) * ${#cases[@]} + i + 1))
    if (( ordinal < from )); then continue; fi
    index=$(( BACKLOG_ROUND == 1 ? i : ${#cases[@]} - i - 1 ))
    read -r shape credit variant <<< "${cases[index]}"
    echo "$(date -u +%FT%TZ) $ordinal $shape $credit $variant" >&2
    trial "$shape" "$credit" "$variant"
  done
done
