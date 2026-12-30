"""Check the docker save manifest and each layer, including files hidden by whiteouts."""
import json
import shutil
import sys
import tarfile
import tempfile
from pathlib import PurePosixPath


def verify(path, expected):
    with open(path, 'rb') as raw:
        raw.seek(0, 2)
        if raw.tell() < 1024:
            raise ValueError('truncated image archive')
        raw.seek(-1024, 2)
        if raw.read() != b'\0' * 1024:
            raise ValueError('truncated image archive')
    with tarfile.open(path, 'r:') as archive:
        manifest = json.load(archive.extractfile('manifest.json'))
        tags = [tag for entry in manifest for tag in entry['RepoTags']]
        if sorted(tags) != sorted(expected):
            raise ValueError('unexpected image list')
        layers = set()
        for entry in manifest:
            if not entry['Layers']:
                raise ValueError('missing layers')
            layers.update(entry['Layers'])
        for name in layers:
            with archive.extractfile(name) as blob, tempfile.TemporaryFile() as layer_file:
                shutil.copyfileobj(blob, layer_file)
                layer_file.seek(0)
                with tarfile.open(fileobj=layer_file, mode='r:*') as layer:
                    for member in layer:
                        leaf = PurePosixPath(member.name).name
                        if leaf == '.env' or (leaf.startswith('.env.') and not leaf.endswith('.example')):
                            sys.exit('stock-prep images: environment-file-in-layer')


if __name__ == '__main__':
    try:
        verify(sys.argv[1], sys.argv[2:])
    except (OSError, EOFError, KeyError, TypeError, ValueError, tarfile.TarError):
        sys.exit('stock-prep images: invalid-image-archive')
