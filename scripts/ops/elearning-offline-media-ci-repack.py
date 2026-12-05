"""Reuse only verified compiled payloads when packaging a scoped Windows installer fix."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
from zipfile import ZipFile


# The two immutable artifacts published by GitHub Actions run 47552509192.
ORIGINAL = {
    'baseline': ('0f38d3e6b59dcbf20546caf4c0b211e68c2b5368',
                 'e3bb43727dc625d8a666b98234ae65f0ab4162f871c0724ded606052c866b65c'),
    'current': ('c9a8960a02bd490db448844f86fea2effae18f09',
                'a48d73d6f71f3d698a686760eebb7817cd1438ccaf9cb9b0a105abbd0d24a699'),
}
INSTALLER = 'scripts/ops/install-elearning-silo.ps1'
ALLOWED = {INSTALLER, 'scripts/ops/__tests__/elearning-media-installer.tests.ps1'}
SUBTREES = ('apps/web/dist/', 'packages/core-backend/dist/', 'media-runtime/windows-amd64/')


def digest(stream):
    sha = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        sha.update(block)
    return sha.hexdigest()


def root_of(package, commit):
    filename, = [name for name in package.namelist() if name.endswith('/BUILD_PROVENANCE.json')]
    if json.loads(package.read(filename))['gitCommit'] != commit:
        raise ValueError('Package provenance mismatch')
    return filename.rsplit('/', 1)[0] + '/'


def index_payload(package, root, checkout=None, media=None):
    files = {}
    for entry in package.infolist():
        if entry.is_dir() or not entry.filename.startswith(root):
            continue
        name = entry.filename[len(root):]
        if not name.startswith(SUBTREES):
            continue
        path = PurePosixPath(name)
        if '..' in path.parts or name in files or path.as_posix() != name:
            raise ValueError('Invalid or duplicate runtime file')
        with package.open(entry) as data:
            if checkout is None:
                files[name] = digest(data)
                continue
            if name.startswith(SUBTREES[2]):
                target = media / name[len(SUBTREES[2]):]
            else:
                target = checkout / name
            target.parent.mkdir(exist_ok=True, parents=True)
            with target.open('xb') as out:
                shutil.copyfileobj(data, out)
        with target.open('rb') as extracted:
            files[name] = digest(extracted)
    if not all(any(name.startswith(prefix) for name in files) for prefix in SUBTREES):
        raise ValueError('Missing application dist or media payload')
    return files


def main():
    action, slot, worktree, archive, inventory, media = sys.argv[1:]
    checkout = Path(worktree)
    archive = Path(archive)
    original, pinned_sha = ORIGINAL[slot]
    head = subprocess.check_output(['git', '-C', checkout, 'rev-parse', 'HEAD'], text=True).strip()
    if action == 'prepare':
        with archive.open('rb') as stream:
            if digest(stream) != pinned_sha or Path(str(archive) + '.sha256').read_text().split()[0] != pinned_sha:
                raise ValueError('Input kit differs from the known Actions release')
        subprocess.run(['git', '-C', checkout, 'merge-base', '--is-ancestor', original, head], check=True)
        diff = subprocess.check_output(['git', '-C', checkout, 'diff', '--no-renames', '--name-only', '-z',
                                        original, head]).decode().strip('\0')
        changed = set(diff.split('\0')) if diff else set()
        if changed - ALLOWED:
            raise ValueError('Full build required for changes outside the classroom installer and its unit test')
        with ZipFile(archive) as package:
            files = index_payload(package, root_of(package, original), checkout, Path(media))
        Path(inventory).write_text(json.dumps(files))
    elif action == 'verify':
        with ZipFile(archive) as package:
            root = root_of(package, head)
            files = index_payload(package, root)
            if files != json.loads(Path(inventory).read_text()):
                raise ValueError('Repacked application dist or media files differ from the original release')
            if package.read(root + INSTALLER) != (checkout / INSTALLER).read_bytes():
                raise ValueError('Archived installer differs from the pinned source')
    else:
        raise ValueError('Expected prepare or verify')


if __name__ == '__main__':
    main()
