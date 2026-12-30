#!/usr/bin/env bash
# Run on the build host, then again in the bundle after loading on the target.
set -euo pipefail

die() { echo "stock-prep images: $1" >&2; exit 1; }

inventory() {
  local sha=$1 ref meta id platform revision
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || die invalid-revision
  for ref in postgres:15-alpine redis:7-alpine \
    "ghcr.io/zensgit/metasheet2-backend:$sha" "ghcr.io/zensgit/metasheet2-web:$sha"; do
    meta=$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{with index .Config "Labels"}}{{index . "org.opencontainers.image.revision"}}{{end}}' "$ref" 2>/dev/null) ||
      die image-unavailable
    read -r id platform revision <<< "$meta"
    [[ $id =~ ^sha256:[0-9a-f]{64}$ && $platform == linux/amd64 ]] || die incompatible-image
    if [[ $ref == ghcr.io/* && $revision != "$sha" ]]; then
      die revision-mismatch
    fi
    printf '%s %s\n' "$ref" "$id"
  done
}

case "${1:-}" in
  --inventory) inventory "$2"; exit 0 ;;
  --check|--loaded) ;;
  *) die 'expected --check or --loaded' ;;
esac

cd -- "$(dirname -- "$0")"
# Require exactly these files, including the verifier. A partial checksum list
# can still pass sha256sum -c when the missing line was simply deleted.
files=(compose.yml images.env images.lock images.tar instance.env.example verify-images.sh)
shopt -s dotglob nullglob
entries=(*)
(( ${#entries[@]} == ${#files[@]} + 1 )) || die unexpected-bundle-contents
for file in "${files[@]}" SHA256SUMS; do
  [[ -s $file && -f $file && ! -L $file ]] || die missing-file
done
sha256sum "${files[@]}" |
  cmp -s - SHA256SUMS || die invalid-checksums
if [[ $1 == --loaded ]]; then
  read -r tag < images.env
  [[ $tag =~ ^IMAGE_TAG=([0-9a-f]{40})$ ]] || die invalid-image-tag
  inventory "${BASH_REMATCH[1]}" | cmp -s - images.lock || die loaded-image-mismatch
fi
echo 'Stock-prep image checks passed.'
