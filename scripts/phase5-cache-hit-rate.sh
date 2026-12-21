#!/usr/bin/env bash
set -euo pipefail

RAW_FILE="${1:-}"

if [ -z "$RAW_FILE" ] || [ ! -f "$RAW_FILE" ]; then
  echo "Usage: $0 <prometheus-raw-metrics-file>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/phase5-cache-hit-rate.mjs" "$RAW_FILE"
