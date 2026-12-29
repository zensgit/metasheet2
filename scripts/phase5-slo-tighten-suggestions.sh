#!/usr/bin/env bash
set -euo pipefail

# Usage: scripts/phase5-slo-tighten-suggestions.sh <nightly-json-dir> <out-json> [window_days]
SRC_DIR="${1:-results/nightly}"
OUT_JSON="${2:-claudedocs/PHASE5_SLO_SUGGESTIONS.json}"
WINDOW_DAYS="${3:-30}"
THRESHOLDS="$(dirname "${BASH_SOURCE[0]}")/phase5-thresholds.json"

command -v jq >/dev/null 2>&1 || { echo "jq required" >&2; exit 2; }
[[ -d "$SRC_DIR" && ! -L "$SRC_DIR" ]] || { echo "Expected a local report directory" >&2; exit 1; }
[[ "$WINDOW_DAYS" =~ ^[1-9][0-9]*$ ]] || { echo "Expected positive window_days" >&2; exit 2; }

# A checkout resets mtimes. Enumerating UTC dates admits at most one report per day.
now=$(date -u +%s)
names=$(jq -nr --argjson now "$now" --argjson days "$WINDOW_DAYS" '
  range(0; $days) | ($now - . * 86400) | strftime("phase5-%Y%m%d.json")
')
files=()
while IFS= read -r name; do
  file="$SRC_DIR/$name"
  if [[ -f "$file" && ! -L "$file" ]]; then files+=("$file"); fi
done <<< "$names"

report=$(jq -en --argjson now "$now" --argjson days "$WINDOW_DAYS" --argjson count "${#files[@]}" \
  --slurpfile policy "$THRESHOLDS" '
  def positive: numbers | select(isfinite and . > 0);
  def metric_key:
    .prometheus_metric + (if .label_selector then
      "{" + (.label_selector | to_entries | map("\(.key)=\"\(.value)\"") | join(",")) + "}"
    else "" end);
  [inputs | {file: input_filename, report: .}]
  | if length != $count or (unique_by(.file) | length) != $count or any(.[]; (.report | type) != "object")
    then error("Expected one report per day") else map(.report) end
  | . as $reports
  | {
      generated_at: ($now | todateiso8601),
      window_days: $days,
      file_count: $count,
      suggestions: [
        $policy[0].thresholds[]
        | select(.kind == "latency" and .type == "upper_bound" and (.metric | endswith("_p95")))
        | .metric as $metric
        | (.threshold | positive) as $current
        | metric_key as $key
        | [$reports[] | .percentiles[$key] | objects
           | select((has("count") | not) or (.count | type == "number" and isfinite and . > 0 and floor == .))
           | .p95 | positive] | sort
        | length as $n | select($n >= 5)
        | ((.[(($n - 1) / 2 | floor)] + .[($n / 2 | floor)]) / 2) as $median
        | ($median * 115 | round / 100 | positive) as $proposed
        | select($proposed < $current)
        | {metric: $metric, current_threshold: $current, median_observed: $median,
           suggested_threshold: $proposed, sample_count: $n}
      ]
    }
' "${files[@]}" </dev/null)
printf '%s\n' "$report" > "$OUT_JSON"
echo "[tighten] Suggestions written to $OUT_JSON (count: $(jq '.suggestions | length' <<< "$report"))"
