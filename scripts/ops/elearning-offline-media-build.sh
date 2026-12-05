#!/usr/bin/env bash
# Build the optional Windows x64 test-machine media payload. Requires bash, Go 1.27.4,
# LLVM-MinGW (20261202 UCRT), GNU make, python3, shasum and curl on the packaging host. The output includes Corresponding Source.
# The installer consumes the output offline. No target downloads or machine credentials.
set -euo pipefail
[[ $# == 1 && ! -e $1 && ! -L $1 ]] || { echo 'Usage: elearning-offline-media-build.sh <new-output-directory>' >&2; exit 2; }
minio_rev=7aac2a2c5b7c882e68c1ce017d8256be2feea27f
mc_rev=77f82e18b5401a65958f1619df6ebb994634bd88
ffmpeg_ver=9.1
# Every final upstream community release is affected by GHSA-9c4q-hq6p-c237.
if [[ $minio_rev == 7aac2a2c5b7c882e68c1ce017d8256be2feea27f ]]; then
  echo 'Distribution blocked: the selected MinIO server has no upstream community fix for GHSA-9c4q-hq6p-c237.' >&2
  exit 1
fi
script_dir=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$(dirname "$1")"
output=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
scratch=$(mktemp -d "$(dirname "$output")/.elearning-build.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
payload=$scratch/payload
sources=$payload/source
mkdir -p "$sources" "$scratch/src" "$scratch/go-modules"
# Reuse a host's private Go cache for packaging runs. A delivered source archive is
# collected from the module graph below, never by recursively copying this cache.
export GOTOOLCHAIN=local GOWORK=off GOENV=off CGO_ENABLED=0
[[ $(go env GOVERSION) == go1.27.4 ]] || { echo 'Go 1.27.4 is required' >&2; exit 1; }
cross=x86_64-w64-mingw32-
llvm_bin=$(dirname "$(command -v "${cross}clang")")
llvm_root=$(cd "$llvm_bin/.." && pwd)
[[ $("${cross}clang" --version) == "clang version 23.1.7 ("*"6532c21545b74e8dbc62183785d397da73e2442e)"* ]] || { echo 'LLVM-MinGW 20261202 UCRT is required' >&2; exit 1; }
make_cmd=${MAKE:-make}
offline=0
if [[ -f "$script_dir/go-modules.tar.gz" ]]; then
  offline=1
  (cd "$script_dir/.." && shasum -a 256 -c SHA256SUMS >/dev/null)
  mkdir -p "$scratch/proxy"
  tar -xzf "$script_dir/go-modules.tar.gz" -C "$scratch/proxy"
  export GOPROXY="file://$scratch/proxy" GOSUMDB=off GOMODCACHE="$scratch/go-modules"
else
  # Dependencies must match the signed checksum database and the pinned upstream go.sum.
  export GOPROXY=${GOPROXY:-https://proxy.golang.org} GOSUMDB=sum.golang.org
fi

source_archive() {
  local name=$1 url=$2 expected=$3 file="$sources/$1"
  if [[ $offline == 1 ]]; then
    cp "$script_dir/$name" "$file"
  elif [[ -n ${ELEARNING_MEDIA_SOURCE_CACHE:-} && -f ${ELEARNING_MEDIA_SOURCE_CACHE}/$name ]]; then
    cp "${ELEARNING_MEDIA_SOURCE_CACHE}/$name" "$file"
  else
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 --output "$file" "$url"
  fi
  printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c - >/dev/null
}
# The Git commit (including its tree) is the immutable pin for this source.
if [[ $offline == 1 ]]; then
  cp "$script_dir/minio.tar.gz" "$sources/minio.tar.gz"
else
  # The module proxy serves the original source at this immutable Go pseudo-version.
  # This ZIP SHA256 also matches the tree recorded in the Go checksum database.
  source_archive minio.zip 'https://proxy.golang.org/github.com/minio/minio/@v/v0.0.0-20260212201848-7aac2a2c5b7c.zip' b59009618a3dc07fada026b4426930727a44ef4e23c7b9e04744b627a050a39d
  python3 - "$sources/minio.zip" "$sources/minio.tar.gz" <<'PYMODULE'
import pathlib, sys, tarfile, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive, tarfile.open(sys.argv[2], 'w:gz') as bundle:
    for entry in archive.infolist():
        path = pathlib.PurePosixPath(entry.filename)
        if path.parts[:3] != ('github.com', 'minio', 'minio@v0.0.0-20260212201848-7aac2a2c5b7c') or '..' in path.parts:
            raise ValueError('unexpected path in MinIO source archive')
        if entry.is_dir(): continue
        member = tarfile.TarInfo(pathlib.PurePosixPath('minio', *path.parts[3:]).as_posix())
        member.size = entry.file_size
        member.mode = 0o755 if ((entry.external_attr >> 16) & 0o111) else 0o644
        with archive.open(entry) as body: bundle.addfile(member, body)
PYMODULE
  rm "$sources/minio.zip"
fi
source_archive mc.tar.gz "https://codeload.github.com/minio/mc/tar.gz/$mc_rev" 167415edd21bc29f5360943dac64272aa5cda0a39f3070b15cfeca671c43d975
source_archive ffmpeg-9.1.tar.xz 'https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz' 1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433

# Keep a list of only the Go modules used by these executables.
# The pinned source go.sum files verify cached dependencies on an offline rebuild.
mkdir -p "$scratch/module-lists"
build_go_binary() (
  local name=$1 revision=$2 date=$3 prefix="github.com/minio/$1/cmd"
  mkdir "$scratch/src/$name"
  tar -xzf "$sources/$name.tar.gz" -C "$scratch/src/$name" --strip-components=1
  cd "$scratch/src/$name"
  cp LICENSE "$sources/$name-LICENSE"
  if [[ -f NOTICE ]]; then cp NOTICE "$sources/$name-NOTICE"; fi
  export GOOS=windows GOARCH=amd64 GOAMD64=v1
  go build -mod=readonly -buildvcs=false -trimpath -p 4 \
    -ldflags "-s -w -X $prefix.Version=$date -X $prefix.CommitID=$revision -X $prefix.ShortCommitID=${revision:0:12} -X $prefix.ReleaseTag=DEVELOPMENT.${date//:/-}" \
    -o "$payload/$name.exe" .
  go list -mod=readonly -deps -f '{{with .Module}}{{if .Replace}}{{.Replace.Path}}@{{.Replace.Version}}{{else}}{{if .Version}}{{.Path}}@{{.Version}}{{end}}{{end}}{{end}}' . \
    | sed '/^$/d' | LC_ALL=C sort -u > "$scratch/module-lists/$name"
)
build_go_binary minio "$minio_rev" 2026-02-12T20:18:48Z
build_go_binary mc "$mc_rev" 2025-11-06T16:25:29Z
if [[ $offline == 1 ]]; then
  cp "$script_dir/go-modules.tar.gz" "$sources/go-modules.tar.gz"
else
  # Collect exact, checksum-verified module ZIPs plus the metadata needed by Go
  # to resolve the module graph. A read-only file GOPROXY can serve this archive.
  for name in minio mc; do
    (cd "$scratch/src/$name" && xargs -n 50 go mod download -json < "$scratch/module-lists/$name") > "$scratch/module-lists/$name.json"
    (cd "$scratch/src/$name" && go list -mod=readonly -m -json all) > "$scratch/module-lists/$name-graph.json"
  done
  python3 - "$(go env GOMODCACHE)/cache/download" "$scratch/module-lists" "$sources/go-modules.tar.gz" <<'PY'
import gzip, json, pathlib, sys, tarfile
cache, lists, archive = map(pathlib.Path, sys.argv[1:])
files = set()
for name in ('minio', 'mc'):
    text = (lists / (name + '.json')).read_text().lstrip()
    while text:
        obj, end = json.JSONDecoder().raw_decode(text)
        text = text[end:].lstrip()
        if 'Error' in obj:
            raise SystemExit(obj['Error'])
        files.update(pathlib.Path(obj[key]) for key in ('Info', 'GoMod', 'Zip'))
# Additional go.mod files are needed by graph pruning and replace directives.
for name in ('minio', 'mc'):
    text = (lists / (name + '-graph.json')).read_text().lstrip()
    while text:
        obj, end = json.JSONDecoder().raw_decode(text)
        text = text[end:].lstrip()
        obj = obj.get('Replace', obj)
        if not obj.get('Main') and obj.get('GoMod'):
            p = pathlib.Path(obj['GoMod'])
            if p.is_relative_to(cache):
                files.add(p)
                info = p.with_suffix('.info')
                if info.is_file():
                    files.add(info)
with archive.open('wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', filename='', mtime=0, compresslevel=1) as gz, tarfile.open(fileobj=gz, mode='w|') as tar:
    for entry in sorted(files):
        member = tarfile.TarInfo(str(entry.relative_to(cache)))
        member.size = entry.stat().st_size
        with entry.open('rb') as data:
            tar.addfile(member, data)
PY
fi

mkdir "$scratch/src/ffmpeg"
tar -xf "$sources/ffmpeg-9.1.tar.xz" -C "$scratch/src/ffmpeg" --strip-components=1
(
  cd "$scratch/src/ffmpeg"
  cp COPYING.LGPLv2.1 "$sources/ffmpeg-LICENSE"
  # No network protocols, no external codecs or libraries. Retain only the
  # local-file demuxer, parsers and decoders used by the backend's MP4 probe.
  ./configure --target-os=mingw32 --arch=x86_64 --enable-cross-compile \
    --cross-prefix="$cross" --cc="${cross}clang" --disable-autodetect --disable-x86asm \
    --extra-ldflags=-Wl,--no-insert-timestamp --disable-debug --disable-doc --disable-network --disable-everything --disable-programs \
    --enable-ffprobe --enable-protocol=file --enable-demuxer=mov \
    --enable-parser=h264,aac --enable-decoder=h264,aac
  "$make_cmd" -j4 ffprobe.exe
  cp ffprobe.exe "$payload/ffprobe.exe"
)
cp "$0" "$sources/build.sh"
goroot=$(go env GOROOT)
cp "$goroot/LICENSE" "$sources/go-LICENSE"
# Include the Go runtime and standard library that are statically linked into both binaries.
if [[ $offline == 1 ]]; then
  cp "$script_dir/go-stdlib.tar.gz" "$sources/go-stdlib.tar.gz"
else
  tar -czf "$sources/go-stdlib.tar.gz" -C "$goroot" LICENSE PATENTS VERSION src
fi
cp "$llvm_root/LICENSE.TXT" "$sources/LLVM-LICENSE"
mkdir "$sources/mingw-runtime-licenses"
cp "$llvm_root"/x86_64-w64-mingw32/share/mingw32/COPYING* "$sources/mingw-runtime-licenses/"
python3 - "$payload" "$minio_rev" "$mc_rev" "$ffmpeg_ver" <<'PY'
import hashlib, json, pathlib, struct, subprocess, sys
root = pathlib.Path(sys.argv[1])
for exe in ('minio.exe', 'mc.exe', 'ffprobe.exe'):
    with (root / exe).open('rb') as f:
        header=f.read(64)
        if header[:2] != b'MZ':
            raise SystemExit(f'{exe}: invalid executable')
        f.seek(struct.unpack_from('<I', header, 60)[0])
        if f.read(6) != b'PE\0\0\x64\x86':
            raise SystemExit(f'{exe}: expected Windows x64')
meta = {'platform':'windows-amd64', 'edition':'community-test', 'go':'1.27.4', 'compiler':subprocess.check_output(['x86_64-w64-mingw32-clang', '--version'], text=True).splitlines()[0], 'components':{
    'minio':{'repo':'https://github.com/minio/minio','commit':sys.argv[2],'license':'AGPL-3.0-only'},
    'mc':{'repo':'https://github.com/minio/mc','commit':sys.argv[3],'license':'AGPL-3.0-only'},
    'ffprobe':{'source':'https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz','version':sys.argv[4],'license':'LGPL-2.1-or-later'}}}
(root / 'PROVENANCE.json').write_text(json.dumps(meta, indent=2) + '\n')
with (root / 'SHA256SUMS').open('x', encoding='ascii', newline='\n') as out:
    for f in sorted(root.rglob('*')):
        if f.is_file() and f.name != 'SHA256SUMS':
            h=hashlib.sha256()
            with f.open('rb') as data:
                for chunk in iter(lambda: data.read(1024*1024), b''):
                    h.update(chunk)
            print(h.hexdigest(), f.relative_to(root).as_posix(), sep='  ', file=out)
PY
(cd "$payload" && shasum -a 256 -c SHA256SUMS >/dev/null)
mv "$payload" "$output"
