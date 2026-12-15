#!/usr/bin/env bash
set -euo pipefail

RAW_FILE="${1:-}"

if [ -z "$RAW_FILE" ] || [ ! -f "$RAW_FILE" ]; then
  echo "Usage: $0 <prometheus-raw-metrics-file>" >&2
  exit 2
fi

sum_metric() {
  local metric_name="$1"

  awk -v metric="$metric_name" '
    # Label values can contain whitespace and braces. Strip the series name
    # and complete label set before reading the value (an optional timestamp follows).
    sub("^[[:blank:]]*" metric "(\\{.*\\})?[[:space:]]+", "") {
      sum += $1
    }
    END { printf "%.0f", sum + 0 }
  ' "$RAW_FILE"
}

emit_result() {
  local source="$1"
  local hits="$2"
  local misses="$3"
  local total=$((hits + misses))
  local hit_rate="0"

  if [ "$total" -gt 0 ]; then
    hit_rate=$(awk -v h="$hits" -v t="$total" 'BEGIN { printf "%.2f", (h * 100) / t }')
  fi

  jq -n \
    --argjson evidence "${4:-null}" \
    --arg source "$source" \
    --argjson hits "$hits" \
    --argjson misses "$misses" \
    --argjson total "$total" \
    --argjson hit_rate "$hit_rate" \
    '{
      source: $source,
      hits: $hits,
      misses: $misses,
      total: $total,
      hit_rate: $hit_rate
    } + (if $evidence == null then {} else {counter_evidence: $evidence} end)'
}

generic_hits=$(sum_metric cache_hits_total)
generic_misses=$(sum_metric cache_miss_total)
generic_total=$((generic_hits + generic_misses))

if [ "$generic_total" -gt 0 ]; then
  emit_result generic_cache "$generic_hits" "$generic_misses"
  exit 0
fi

rbac_hits=$(sum_metric rbac_perm_cache_hits_total)
rbac_misses=$(sum_metric rbac_perm_cache_miss_total)
rbac_total=$((rbac_hits + rbac_misses))
legacy_rbac_misses=$(sum_metric rbac_perm_cache_misses_total)
legacy_rbac_total=$((rbac_hits + legacy_rbac_misses))

if [ "$rbac_misses" -eq 0 ] && [ "$legacy_rbac_total" -gt 0 ]; then
  emit_result rbac_permission_cache_legacy "$rbac_hits" "$legacy_rbac_misses"
  exit 0
fi

if [ "$rbac_total" -gt 0 ]; then
  emit_result rbac_permission_cache "$rbac_hits" "$rbac_misses"
  exit 0
fi

# Only inspect the failed scrape. Record supported names and states, never labels.
counter_evidence=$(awk '
  function supported(name) {
    return name ~ /^(cache_(hits|miss)|rbac_perm_cache_(hits|miss|misses))_total$/
  }
  $1 == "#" && ($2 == "HELP" || $2 == "TYPE") && supported($3) {
    if (!($3 in state)) state[$3] = "declared_only"
    next
  }
  {
    name = $1
    sub(/\{.*/, "", name)
    if (!supported(name) || !sub("^[[:blank:]]*" name "(\\{.*\\})?[[:space:]]+", "")) next
    if ($1 !~ /^[+-]?(0+(\.0*)?|\.0+)([eE][+-]?[0-9]+)?$/) state[name] = "other_sample"
    else if (state[name] != "other_sample") state[name] = "zero"
  }
  END {
    printf "{"
    for (name in state) {
      printf "%s\"%s\":\"%s\"", sep, name, state[name]
      sep = ","
    }
    print "}"
  }
' "$RAW_FILE")
emit_result none 0 0 "$counter_evidence"
