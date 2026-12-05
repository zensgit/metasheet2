#!/usr/bin/env bash
# Prepare the two final release ZIPs used by the hosted Windows acceptance job.
# The checkout must contain both pinned revisions and the current media build tools.
set -euo pipefail
if [[ $# -lt 3 || $# -gt 4 || ! $1 =~ ^[0-9a-f]{40}$ || ! $2 =~ ^[0-9a-f]{40}$ || $1 == "$2" || -e $3 || -L $3 ]]; then
  echo 'Usage: elearning-offline-media-ci-pack.sh <baseline-commit> <current-commit> <new-output-directory> [verified-input-kits-directory]' >&2
  exit 2
fi
[[ "$(uname -sm)" == 'Linux x86_64' ]] || { echo 'An Ubuntu x64 packaging runner is required.' >&2; exit 2; }
reuse=${4:-}
if [[ -n "$reuse" ]]; then
  reuse=$(realpath -e -- "$reuse")
else
  [[ $(go env GOVERSION) == go1.27.4 && $(pnpm --version) == 9.15.9 ]] || { echo 'Use Go 1.27.4 and pnpm 9.15.9.' >&2; exit 2; }
fi

baseline=$1
current=$2
destination=$(realpath -m -- "$3")
repo=$(cd "$(dirname "$0")/../.." && pwd)
for commit in "$baseline" "$current"; do git -C "$repo" cat-file -e "$commit^{commit}"; done
scratch=$(mktemp -d "${RUNNER_TEMP:-/tmp}/elearning-ci-pack.XXXXXXXX")
checkout="$scratch/app"
cleanup() {
  if [[ -d "$checkout" ]]; then git -C "$repo" worktree remove --force "$checkout" || true; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

export ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR="$scratch/windows-amd64"
if [[ -z "$reuse" ]]; then
  # Isolate module downloads from unrelated caches and build platform defaults.
  export GOTOOLCHAIN=local GOWORK=off GOENV=off GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org
  export GOMODCACHE="$scratch/modules"
  compiler=llvm-mingw-20261202-ucrt-ubuntu-22.04-x86_64
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --output "$scratch/compiler.tar.xz" \
    "https://github.com/mstorsjo/llvm-mingw/releases/download/20261202/$compiler.tar.xz"
  printf '%s  %s\n' a6e2251b0e80035795726afe6b8f5be7c095826ff28434188ce18c4b82f0802b "$scratch/compiler.tar.xz" | sha256sum -c -
  tar -xJf "$scratch/compiler.tar.xz" -C "$scratch"
  export PATH="$scratch/$compiler/bin:$PATH"
  bash "$repo/scripts/ops/elearning-offline-media-build.sh" "$ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR"
  node "$repo/scripts/ops/verify-elearning-offline-media.mjs" "$ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR"
  # Go and LLVM are only needed to produce the shared payload; reclaim space before the two JS builds.
  go clean -modcache
  rm -rf -- "${scratch:?}/$compiler" "$scratch/compiler.tar.xz"
fi

for slot in baseline current; do
  commit=$baseline
  if [[ $slot == current ]]; then commit=$current; fi
  git -C "$repo" worktree add --detach "$checkout" "$commit"
  (
    cd "$checkout"
    if [[ -n "$reuse" ]]; then
      original=("$reuse/$slot"/*.zip)
      [[ ${#original[@]} == 1 && -f ${original[0]} ]] || { echo 'Expected one original ZIP' >&2; exit 1; }
      export ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR="$scratch/media-$slot"
      python3 "$repo/scripts/ops/elearning-offline-media-ci-repack.py" prepare "$slot" "$checkout" "${original[0]}" "$scratch/runtime-$slot.json" "$ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR"
      node scripts/ops/verify-elearning-offline-media.mjs "$ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR"
    else
      pnpm install --frozen-lockfile
      export VITE_MULTITABLE_RANGE_FILL_ENABLED=true VITE_BASE_PATH=/
      pnpm --filter @metasheet/web build
      pnpm --filter @metasheet/core-backend build
    fi
    export OUTPUT_DIR="$scratch/package" PACKAGE_PREFIX=metasheet-cloud-course PACKAGE_TAG="silo-$slot-${commit:0:10}"
    export GITHUB_SHA="$commit"
    bash scripts/ops/multitable-onprem-package-build.sh
    files=("$OUTPUT_DIR"/*.zip)
    [[ ${#files[@]} == 1 && -f ${files[0]} ]] || { echo 'Expected one application ZIP' >&2; exit 1; }
    archive=${files[0]}
    filename=$(basename "$archive")
    (cd "$OUTPUT_DIR" && sha256sum -c "$filename.sha256")
    bash scripts/ops/multitable-onprem-package-verify.sh "$archive"
    python3 - "$archive" "$commit" "$scratch/witness-$slot" <<'PY'
import hashlib, json, sys
from pathlib import Path
from zipfile import ZipFile

archive, commit, witness = sys.argv[1:]
with ZipFile(archive) as package:
    provenance, = [name for name in package.namelist() if name.endswith('/BUILD_PROVENANCE.json')]
    if json.loads(package.read(provenance))['gitCommit'] != commit:
        sys.exit('Invalid packaged git commit')
    root = provenance.rsplit('/', 1)[0] + '/'
    for path in ('install-cloud-course-video.bat', 'scripts/ops/multitable-onprem-package-upgrade-inplace.ps1',
                 'scripts/ops/install-elearning-silo.ps1', 'scripts/ops/start-elearning-silo.ps1'):
        if package.getinfo(root + path).file_size == 0:
            sys.exit('Missing offline provisioning entry point')
    route = package.read(root + 'packages/core-backend/dist/src/routes/elearning-pilot.js')
    Path(witness).write_text(hashlib.sha256(route).hexdigest())
PY
    if [[ -n "$reuse" ]]; then
      python3 "$repo/scripts/ops/elearning-offline-media-ci-repack.py" verify "$slot" "$checkout" "$archive" "$scratch/runtime-$slot.json" "$ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR"
    fi
    mkdir -p "$destination/$slot"
    mv "$archive" "$archive.sha256" "$destination/$slot/"
  )
  git -C "$repo" worktree remove --force "$checkout"
  rm -rf -- "$scratch/package" "$scratch/media-$slot"
done
if cmp -s "$scratch/witness-baseline" "$scratch/witness-current"; then
  echo 'Both packages have identical classroom-route bytes; a distinct application upgrade is required.' >&2
  exit 1
fi
