#!/usr/bin/env bash
# Usage: bash stock-prep-offline-install.sh ABSOLUTE_NEW_DIR alpha|beta PORT TRUSTED_KIT_DIGEST
set -euo pipefail
# shellcheck source=scripts/ops/stock-prep-offline-instance.sh
source "$(dirname "$0")/stock-prep-offline-instance.sh"
inputs "$@"
preflight
if [[ -e $state ]]; then
  existing
  start_db
  [[ $(db_identity) == "$(<"$state/cluster")" ]] || fail B3_CLUSTER
  start_app true
  recheck
  echo 'B3_REENTERED'
  exit 0
fi
prepare
start_db
migrate
seed users
seed sandbox
start_app false
echo "ready-seconds=$SECONDS"
live sandbox verify
echo "sandbox-seconds=$SECONDS"
start_app true
live sandbox project
live users verify
record
echo "B3_INSTALLED seconds=$SECONDS"
