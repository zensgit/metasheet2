#!/usr/bin/env bash
# Add the synthetic B4 evidence to a verified instance. Recreate only its backend.
set -euo pipefail
# shellcheck source=scripts/ops/stock-prep-offline-recovery.sh
source "$(dirname "$0")/stock-prep-offline-recovery.sh"
inputs "$@"
preflight
existing
projects=true
recheck
live human seed
live attachment seed
before=$(dc ps -q backend)
snapshot > "$state/before-rebuild.txt"
dc up -d --no-deps --force-recreate --pull never backend > "$state/rebuild.log" 2>&1 </dev/null
start_app true
after=$(dc ps -q backend)
[[ -n $before && -n $after && $before != "$after" ]] || fail B4_REBUILD
recheck
business_checks
snapshot > "$state/after-rebuild.txt"
cmp -s "$state/before-rebuild.txt" "$state/after-rebuild.txt" || fail B4_DIFFERENCE
echo "B4_REBUILT seconds=$SECONDS differences=0"
