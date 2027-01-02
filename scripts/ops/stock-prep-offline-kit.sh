#!/usr/bin/env bash
# This is the external trusted builder/checker. Do not run code from an unverified kit.
set -euo pipefail
umask 077
export LC_ALL=C
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
files=(stock-prep-offline-{attachment.mjs,backup.sh,human.mjs,install.sh,instance.sh,lab.yml,rebuild.sh,recovery.sh,restore.sh,sandbox.mjs,users.mjs,verify.sh})
check_files() {
  local file entries
  shopt -s dotglob nullglob
  entries=(*)
  [[ ${#entries[@]} == "$#" ]] || exit 1
  for file in "$@"; do [[ -f $file && ! -L $file && -s $file ]] || exit 1; done
}
check_images() (
  [[ -d images && ! -L images ]]
  cd images
  list=(compose.yml images.env images.lock images.tar instance.env.example verify-images.sh)
  check_files SHA256SUMS "${list[@]}"
  sha256sum "${list[@]}" | cmp -s - SHA256SUMS
)
if [[ ${1:-} == --check ]]; then
  [[ $# == 3 && $3 =~ ^[a-f0-9]{64}$ ]] || exit 2
  cd "$2"
  printf '%s  KIT.SHA256\n' "$3" | sha256sum --strict --status -c -
  shopt -s dotglob nullglob
  items=(*)
  (( ${#items[@]} == ${#files[@]}+2 ))
  for file in KIT.SHA256 "${files[@]}"; do [[ -f $file && ! -L $file && -s $file ]]; done
  sha256sum images/SHA256SUMS "${files[@]}" | cmp -s - KIT.SHA256
  check_images
  echo 'KIT_OK'
  exit 0
fi
[[ $# == 2 && -d $1 && ! -e $2 && ! -L $2 ]] || exit 2
stage=$(mktemp -d -- "$(dirname -- "$2")/.kit.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -R -- "$1" "$stage/images"
for file in "${files[@]}"; do cp -- "$here/$file" "$stage/$file"; done
(
  cd "$stage"
  check_images
  sha256sum images/SHA256SUMS "${files[@]}" > KIT.SHA256
)
mv -Tn -- "$stage" "$2"
[[ ! -e $stage ]]
trap - EXIT
sha256sum "$2/KIT.SHA256" | cut -d' ' -f1
