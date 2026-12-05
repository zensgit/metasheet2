"""Record corresponding source for the Go modules actually linked into PGSTY's executables."""
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import zipfile


def sha256(file):
    result = hashlib.sha256()
    for block in iter(lambda: file.read(1024 * 1024), b''):
        result.update(block)
    return result


def go_module_hash(archive):
    # Go x/mod/sumdb/dirhash.HashZip uses sorted filenames and their content hashes.
    digest = hashlib.sha256()
    with zipfile.ZipFile(archive) as files:
        for name in sorted(files.namelist()):
            with files.open(name) as data:
                digest.update(f'{sha256(data).hexdigest()}  {name}\n'.encode())
    return 'h1:' + base64.b64encode(digest.digest()).decode()


def go_escape(path):
    return ''.join('!' + ch.lower() if 'A' <= ch <= 'Z' else ch for ch in path)


def linked_modules(executable, commit):
    metadata = json.loads(subprocess.check_output(['go', 'version', '-m', '-json', executable]))
    settings = {s['Key']: s['Value'] for s in metadata['Settings']}
    if (settings.get('vcs.revision') != commit or settings.get('GOOS') != 'windows' or
            settings.get('GOARCH') != 'amd64' or metadata['GoVersion'] != 'go1.27.4'):
        raise ValueError('Unexpected PGSTY executable build provenance')
    return [mod.get('Replace', mod) for mod in metadata['Deps']]


def include_modules(payload, pins):
    required = {}
    for name, commit in pins.items():
        for module in linked_modules(payload / (name + '.exe'), commit):
            key = (module['Path'], module['Version'])
            if required.setdefault(key, module['Sum']) != module['Sum']:
                raise ValueError('Conflicting PGSTY module checksum')
    default_cache = Path(subprocess.check_output(['go', 'env', 'GOMODCACHE'], text=True).strip()) / 'cache/download'
    cache = Path(os.environ.get('ELEARNING_MEDIA_MODULE_CACHE', default_cache))
    with (payload / 'source/go-modules.tar.gz').open('wb') as out, \
            gzip.GzipFile(fileobj=out, mode='wb', filename='', mtime=0, compresslevel=1) as gz, \
            tarfile.open(fileobj=gz, mode='w|') as tar:
        for (module, version), digest in sorted(required.items()):
            relative = f'{go_escape(module)}/@v/{go_escape(version)}.zip'
            cached = cache / relative
            if not cached.is_file():
                result = subprocess.check_output(['go', 'mod', 'download', '-json', module + '@' + version])
                cached = Path(json.loads(result)['Zip'])
            if go_module_hash(cached) != digest:
                raise ValueError('Source differs from PGSTY build information: ' + module)
            info = tarfile.TarInfo(relative)
            info.size = cached.stat().st_size
            with cached.open('rb') as data:
                tar.addfile(info, data)
    return len(required)


def main():
    outdir, tag, silo_commit, silo_archive, cli_commit, cli_archive = sys.argv[1:]
    root = Path(outdir)
    count = include_modules(root, {'silo': silo_commit, 'mcli': cli_commit})
    meta = {'platform': 'windows-amd64', 'edition': 'pgsty-silo-test', 'components': {}}
    for name, repo, commit, archive in [
            ('silo', 'silo', silo_commit, silo_archive), ('mcli', 'mc', cli_commit, cli_archive)]:
        with (root / (name + '.exe')).open('rb') as executable:
            meta['components'][name] = {'repo': 'https://github.com/pgsty/' + repo, 'commit': commit,
                                        'release': tag, 'archiveSha256': archive,
                                        'executableSha256': sha256(executable).hexdigest(),
                                        'license': 'AGPL-3.0'}
    meta['components']['ffprobe'] = {'source': 'https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz',
                                     'version': '9.1', 'license': 'LGPL-2.1-or-later'}
    (root / 'PROVENANCE.json').write_text(json.dumps(meta, indent=2) + '\n')
    (root / 'source/SOURCES.md').write_text(f"""# Offline video runtime sources

The unmodified PGSTY SILO server and mcli client come from release `{tag}`. These are independent
processes. The adjacent source archives contain the repositories at the exact commits reported by both
executables. Upstream build instructions and release workflows are included in those archives.
LICENSE and NOTICE come from the official Windows archives. CREDITS comes from each release source tree.

* SILO server: https://github.com/pgsty/silo/tree/{silo_commit}
* mcli: https://github.com/pgsty/mc/tree/{cli_commit}
* Embedded Console web application: https://github.com/pgsty/silo-console/tree/0e7953ff59c4a1eb77c7d203b265e6783ff18d01
* FFprobe: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz

`go-modules.tar.gz` includes the source ZIPs for all {count} distinct Go module versions actually
linked into the executables. Paths use the Go module proxy layout. Content hashes are checked against
the executable build information. `go-stdlib.tar.gz` contains the Go 1.27.4 runtime and standard
library sources. `console.tar.gz` includes the original React frontend, yarn.lock and build scripts.
The standalone FFprobe uses LGPL code from FFmpeg 9.1 and the Windows UCRT target of LLVM-MinGW
20261202. The FFmpeg configure and build commands are in `build.sh`. The LLVM-MinGW copyright and
runtime notices are in `LLVM-LICENSE` and `mingw-runtime-licenses/`.

Verify the installed package against its SHA-256 sidecar. The upstream PGSTY release checksum lists,
SILO SPDX SBOM, signed checksum manifest and SLSA provenance are also included here for inspection.
""")
    with (root / 'SHA256SUMS').open('x', encoding='ascii') as output:
        for file in sorted(root.rglob('*')):
            if file.is_file() and file.name != 'SHA256SUMS':
                with file.open('rb') as data:
                    print(sha256(data).hexdigest(), file.relative_to(root).as_posix(), sep='  ', file=output)


if __name__ == '__main__':
    main()
