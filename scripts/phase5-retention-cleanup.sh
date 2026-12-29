#!/usr/bin/env bash
set -euo pipefail

# Only canonical, calendar-valid report names carry a retention date.
dir=${1:-results/nightly}
days=${2:-45}
[[ "$days" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid retention window' >&2; exit 2; }
[[ ! -L "${dir%/}" ]] || { echo 'Refusing a linked retention directory' >&2; exit 2; }
[[ -d "$dir" ]] || exit 0
cutoff=$(date -u -d "$days days ago" +%Y%m%d)
removed=0
for file in "$dir"/phase5-????????.json; do
  [[ -f "$file" && ! -L "$file" && ${file##*/} =~ ^phase5-([0-9]{8})\.json$ ]] || continue
  day=${BASH_REMATCH[1]}
  [[ "$day" < "$cutoff" ]] || continue
  [[ $(date -u -d "$day" +%Y%m%d 2>/dev/null) == "$day" ]] || continue
  rm -- "$file"
  removed=$((removed + 1))
done
echo "[retention] Removed $removed expired reports"
