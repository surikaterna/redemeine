#!/usr/bin/env bash
set -euo pipefail

# Supply the operator's rabbitmqctl invocation, including the node if remote.
# Fail closed on both unsafe settings and inability to verify the effective setting.
if [[ $# -eq 0 ]]; then
  echo 'Usage: check-greenfield-rabbit-provisioning.sh rabbitmqctl --quiet [--node rabbit@host]' >&2
  exit 2
fi

if ! result="$("$@" eval 'application:get_env(rabbit, quorum_relaxed_checks_on_redeclaration, false).')" ||
  [[ "$result" != false ]]; then
  echo 'Greenfield admission unsafe: could not verify strict queue-type equivalence. Disable quorum_queue.property_equivalence.relaxed_checks_on_redeclaration on the Rabbit node.' >&2
  exit 1
fi
