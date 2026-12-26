#!/usr/bin/env bash
set -euo pipefail

# Generate the exact same patch as the explicit threshold update.
suggestions=${1:-claudedocs/PHASE5_SLO_SUGGESTIONS.json}
thresholds=${2:-scripts/phase5-thresholds.json}
output=${3:-/tmp/phase5-thresholds.patch}
[[ ! "$output" -ef "$thresholds" && ! "$output" -ef "$suggestions" ]] || exit 2
bash "$(dirname "${BASH_SOURCE[0]}")/phase5-update-thresholds.sh" "$suggestions" "$thresholds" --patch > "$output"
cat "$output"
