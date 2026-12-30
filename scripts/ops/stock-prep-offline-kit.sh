#!/usr/bin/env bash
# Wrap the immutable B2 directory and this version of the installation tools.
set -euo pipefail
umask 077
[[ $# == 2 && -d $1 && ! -e $2 && ! -L $2 ]] || exit 2
here=$(cd -- "$(dirname -- "$0")" && pwd)
stage=$(mktemp -d -- "$(dirname -- "$2")/.kit.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -R -- "$1" "$stage/images"
bash "$stage/images/verify-images.sh" --check >/dev/null
for tool in instance.sh install.sh verify.sh sandbox.mjs users.mjs lab.yml; do
  cp -- "$here/stock-prep-offline-$tool" "$stage/stock-prep-offline-$tool"
done
(
  cd "$stage"
  sha256sum images/SHA256SUMS stock-prep-offline-* > KIT.SHA256
  sha256sum KIT.SHA256
)
mv -Tn -- "$stage" "$2"
[[ ! -e $stage ]]
trap - EXIT
