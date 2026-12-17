# Sourced before provisioning, so listing and execution use the same plan.
if [[ $1 == smoke ]]; then
  export BACKLOG_COUNT=10
  cases=('disjoint 2 window proof' 'disjoint 1 parallel proof'
         'hot 1 serial' 'shared 2 window' 'disjoint 50 chain' 'disjoint 10 pair')
else
  for shape in disjoint shared hot; do
    for credit in 1 2 10 25 50; do
      for variant in serial window pair parallel chain; do
        if [[ $credit == 1 && ( $variant == window || $variant == chain ) ]]; then continue; fi
        cases+=("$shape $credit $variant")
      done
    done
  done
fi
for control in history separate both; do cases+=("disjoint 50 $control"); done
cases+=("sailing 50 joined")
if [[ $1 == matrix ]]; then
  round_size=${#cases[@]}
  for ((i=round_size-1; i>=0; i--)); do cases+=("${cases[i]}"); done
  from=${BACKLOG_FROM-1}
  [[ $from =~ ^[1-9][0-9]{0,2}$ ]] && ((from <= ${#cases[@]})) || exit 2
fi
