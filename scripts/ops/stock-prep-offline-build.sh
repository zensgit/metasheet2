#!/usr/bin/env bash
# Package only explicitly selected local images. Never pull, tag, build or start services here.
set -euo pipefail
umask 077
[[ $# == 2 && $1 =~ ^[0-9a-f]{40}$ ]] || { echo 'Usage: stock-prep-offline-build.sh IMAGE_COMMIT NEW_DIRECTORY' >&2; exit 2; }
sha=$1
out=$2
[[ ! -e $out && ! -L $out ]] || { echo 'Output already exists' >&2; exit 1; }
ops=$(cd -- "$(dirname -- "$0")" && pwd)
stage=$(mktemp -d -- "$(dirname -- "$out")/.stock-prep-offline.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT

cp -- "$ops/../../docker-compose.app.offline.yml" "$stage/compose.yml"
cp -- "$ops/stock-prep-offline-images.sh" "$stage/verify-images.sh"
printf 'IMAGE_TAG=%s\n' "$sha" > "$stage/images.env"
cat > "$stage/instance.env.example" <<'ENV'
# Generate a separate 32-byte random hex value for each secret on the target.
WEB_PORT=
POSTGRES_PASSWORD=
JWT_SECRET=
ENCRYPTION_KEY=
ENCRYPTION_SALT=
ENV

(
  cd -- "$stage"
  bash verify-images.sh --inventory "$sha" > images.lock
  mapfile -t refs < <(cut -d ' ' -f1 images.lock)
  [[ ${#refs[@]} == 4 ]]
  docker image save -o images.tar "${refs[@]}"
  python3 "$ops/stock-prep-offline-archive.py" images.tar "${refs[@]}"
  sha256sum compose.yml images.env images.lock images.tar instance.env.example verify-images.sh > SHA256SUMS
  # Inspect again to catch a local tag changing during the export.
  bash verify-images.sh --loaded
)
mv -Tn -- "$stage" "$out"
[[ ! -e $stage ]] || { echo 'Output appeared during export' >&2; exit 1; }
trap - EXIT
echo 'Stock-prep offline images packaged. Verify the checksum manifest independently before loading.'
