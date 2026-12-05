#!/usr/bin/env bash
# Packaging-host tool. Target machines only consume the finished Windows kit.
set -euo pipefail
[[ $# == 1 && ! -e $1 && ! -L $1 ]] || { echo 'Usage: elearning-offline-media-build.sh <new-output-directory>' >&2; exit 2; }
script_dir=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$(dirname "$1")"
output=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
scratch=$(mktemp -d "$(dirname "$output")/.silo-build.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
payload=$scratch/payload
source_dir=$payload/source
stage=$scratch/download
mkdir -p "$source_dir" "$stage"
tag=RELEASE.2026-11-12T00-00-00Z
version=20261112000000.0.0
silo=44e848fedf8cec3d8c0da4b1aa8422390a2b7a8b
mcli=a37a9f054fba828a0bbbceb4e9ff247ccf09c28d
silo_zip_hash=4064756dcea753b21480f985bde045e111e4b68a593a5ad0e4e932625574e8e0
mcli_zip_hash=dab3b7d61ced27a92a469bfeaf71619c9dd70ed53afb6c313b7d0553b66a4313
[[ $(go env GOVERSION) == go1.27.4 ]] || { echo 'Go 1.27.4 required' >&2; exit 1; }
fetch() {
  local url=$1 sha=$2 dest=$3 name
  name=$(basename "$dest")
  if [[ -n ${ELEARNING_MEDIA_SOURCE_CACHE:-} && -f "$ELEARNING_MEDIA_SOURCE_CACHE/$name" ]]; then
    cp "$ELEARNING_MEDIA_SOURCE_CACHE/$name" "$dest"
  else
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --output "$dest" "$url"
  fi
  printf '%s  %s\n' "$sha" "$dest" | shasum -a 256 -c - >/dev/null
}
release_asset() {
  local project=$1 name=$2 hash=$3 destination=$4
  fetch "https://github.com/pgsty/$project/releases/download/$tag/$name" "$hash" "$destination/$name"
}
for component in silo mcli; do
  if [[ "$component" == silo ]]; then
    project=silo
    revision=$silo
    zip_hash=$silo_zip_hash
    src_hash=5290b657ccf4656d069421d3ef3dfcade6c37090f58c849562c58fb548d282c0
    sum_hash=42396ae8facec7baad31527f75ca974c41b5a8c8fc128f9928bba6d72aec802d
  else
    project=mc
    revision=$mcli
    zip_hash=$mcli_zip_hash
    src_hash=dbf494364e6f82203272352cc2cf45b91eac64fe5473bf01d95241ce4e959642
    sum_hash=9ed70cd2e35a366d1cd3b0a335123faf6e94fb3628f536dd643e20420b72e6f8
  fi
  stem=${component}_${version}
  zip=${stem}_windows_amd64.zip
  release_asset "$project" "$zip" "$zip_hash" "$stage"
  release_asset "$project" "${stem}_checksums.txt" "$sum_hash" "$source_dir"
  awk -v hash="$zip_hash" -v file="$zip" '$1==hash && $2==file {found=1} END{exit !found}' "$source_dir/${stem}_checksums.txt"
  unzip -p "$stage/$zip" "$component.exe" > "$payload/$component.exe"
  for notice in LICENSE NOTICE; do unzip -p "$stage/$zip" "$notice" > "$source_dir/$component-$notice"; done
  fetch "https://codeload.github.com/pgsty/$project/tar.gz/$revision" "$src_hash" "$source_dir/$component.tar.gz"
  tar -xOzf "$source_dir/$component.tar.gz" "$project-$revision/CREDITS" > "$source_dir/$component-CREDITS"
done
stem=silo_${version}
release_asset silo "${stem}_checksums.txt.sigstore.json" ccc3f215c40d1de94932130b4389fa4a77fd3c50a986aabd4f674fb51ea8cade "$source_dir"
release_asset silo "${stem}_provenance.sigstore.json" fe85cd32a3b0f258a66937174556bf4f41d9a75d4c11dfb10706a7eeb832e31a "$source_dir"
release_asset silo "${stem}_windows_amd64.zip.sbom.json" eaab8049ccdc761108540b0b814feb4c168ded0e77723c82033d5716f5912b30 "$source_dir"
# The console Go module contains generated frontend assets. Include the original TS/React project as well.
fetch 'https://codeload.github.com/pgsty/silo-console/tar.gz/0e7953ff59c4' 2270f2f4ec0d4ca1e7016fd78d58339ccf1f793fa88a156f43ec3f9242076eba "$source_dir/console.tar.gz"
fetch 'https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz' 1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433 "$source_dir/ffmpeg-9.1.tar.xz"

tar -xf "$source_dir/ffmpeg-9.1.tar.xz" -C "$scratch"
cp "$scratch/ffmpeg-9.1/COPYING.LGPLv2.1" "$source_dir/ffmpeg-LICENSE"
cross=x86_64-w64-mingw32-
llvm_bin=$(dirname "$(command -v "${cross}clang")")
llvm_root=$(cd "$llvm_bin/.." && pwd)
[[ $("${cross}clang" --version) == 'clang version 23.1.7 ('*'6532c21545b74e8dbc62183785d397da73e2442e)'* ]] || { echo 'LLVM-MinGW 20261202 UCRT required' >&2; exit 1; }
if [[ -n ${ELEARNING_MEDIA_FFPROBE_BINARY:-} ]]; then
  cp "$ELEARNING_MEDIA_FFPROBE_BINARY" "$payload/ffprobe.exe"
  printf '%s  %s\n' 982eb0c113258b185cab7f3aa41cd26e6a440062d09b1a9d6589fdae600f8f6c "$payload/ffprobe.exe" | shasum -a 256 -c - >/dev/null
else
  (
    cd "$scratch/ffmpeg-9.1"
    ./configure --target-os=mingw32 --arch=x86_64 --enable-cross-compile \
      --cross-prefix="$cross" --cc="${cross}clang" --disable-autodetect --disable-x86asm \
      --extra-ldflags=-Wl,--no-insert-timestamp --disable-debug --disable-doc --disable-network --disable-everything --disable-programs \
      --enable-ffprobe --enable-protocol=file --enable-demuxer=mov --enable-parser=h264,aac --enable-decoder=h264,aac
    "${MAKE:-make}" -j4 ffprobe.exe
    cp ffprobe.exe "$payload/ffprobe.exe"
  )
fi
cp "$llvm_root/LICENSE.TXT" "$source_dir/LLVM-LICENSE"
mkdir "$source_dir/mingw-runtime-licenses"
cp "$llvm_root"/x86_64-w64-mingw32/share/mingw32/COPYING* "$source_dir/mingw-runtime-licenses/"
goroot=$(go env GOROOT)
tar -czf "$source_dir/go-stdlib.tar.gz" -C "$goroot" LICENSE PATENTS VERSION src
cp "$goroot/LICENSE" "$source_dir/go-LICENSE"
cp "$0" "$source_dir/build.sh"
cp "$script_dir/elearning-offline-media-source.py" "$source_dir/"
python3 "$source_dir/elearning-offline-media-source.py" "$payload" "$tag" "$silo" "$silo_zip_hash" "$mcli" "$mcli_zip_hash"
(cd "$payload" && shasum -a 256 -c SHA256SUMS >/dev/null)
mv "$payload" "$output"
