#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=scripts/ops/stock-prep-offline-instance.sh
source "$(dirname "$0")/stock-prep-offline-instance.sh"
inputs "$@"
preflight
existing
projects=true
recheck
echo B3_VERIFIED
