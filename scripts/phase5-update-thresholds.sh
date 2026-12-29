#!/usr/bin/env bash
set -euo pipefail

# phase5-update-thresholds.sh <suggestions.json> <thresholds.json> [--dry-run|--patch|--apply [--backup]]
# --patch is the same preview with empty stdout when there are no changes.
suggestions=${1:?Missing suggestions}
target=${2:?Missing thresholds}
mode=${3:---dry-run}
case "$mode" in
  --dry-run|--patch) [[ $# -le 3 ]] || exit 2 ;;
  --apply) [[ $# -eq 3 || ( $# -eq 4 && "$4" == --backup ) ]] || exit 2 ;;
  *) echo 'Unknown threshold update mode' >&2; exit 2 ;;
esac
[[ -f "$target" && ! -L "$target" && -f "$suggestions" ]] || { echo 'Invalid threshold inputs' >&2; exit 2; }

# Validate the complete batch before replacing anything. The producer has already
# included headroom. Only existing P95 latency ceilings can be tightened.
candidate=$(mktemp "$target.tmp.XXXXXXXX")
trap 'rm -f -- "$candidate"' EXIT
cp -p -- "$target" "$candidate"
jq -es --slurpfile reports "$suggestions" '
  def positive: type == "number" and isfinite and . > 0;
  if length != 1 or (.[0].thresholds | type) != "array"
    or ($reports | length) != 1 or ($reports[0].suggestions | type) != "array"
  then error("Invalid threshold or suggestion document") else .[0] end
  | $reports[0].suggestions as $changes
  | if ($changes | unique_by(.metric) | length) != ($changes | length)
    then error("Duplicate metric") else . end
  | reduce $changes[] as $change (.;
      [.thresholds[] | select(.metric == $change.metric)] as $targets
      | $targets[0] as $old
      | if ($targets | length) == 1 and $old.kind == "latency" and $old.type == "upper_bound"
          and ($old.metric | endswith("_p95")) and ($old.threshold | positive)
          and $old.threshold == $change.current_threshold
          and ($change.sample_count | positive and . >= 5 and floor == .)
          and ($change.suggested_threshold | positive and . < $old.threshold)
        then (.thresholds[] | select(.metric == $change.metric).threshold) = $change.suggested_threshold
        else error("Unsupported, stale or non-tightening suggestion") end)
' "$target" > "$candidate"

if jq -e --slurpfile original "$target" '. == $original[0]' "$candidate" >/dev/null; then
  if [[ "$mode" != --patch ]]; then echo 'No threshold changes.'; fi
  exit 0
fi

# Use stable patch labels, even when previewing a copy outside the checkout.
diff -u --label "a/$target" --label "b/$target" "$target" "$candidate" || [[ $? == 1 ]]
if [[ "$mode" == --apply ]]; then
  if [[ ${4:-} == --backup ]]; then cp -p -- "$target" "$target.bak"; fi
  mv -- "$candidate" "$target"
fi
