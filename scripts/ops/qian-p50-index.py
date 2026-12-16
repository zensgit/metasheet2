"""Build the local vector index only from the ten pinned historical suites."""
import argparse
import hashlib
import json
from pathlib import Path

from qian_vectors import CLASSES, TRAINING, Encoder, Index, checksum, fit

CORPUS = (
    'p41-standard', 'p42-audit', 'p42-blind', 'p42-limits', 'p43-blind', 'p43-contrast',
    'p43-holdout', 'p44-blind', 'p45-blind', 'p46-blind',
)


def historical():
    root = Path(__file__).parent / 'fixtures'
    files = [(root / ('qian-' + suffix + '.json')).read_bytes() for suffix in CORPUS]
    if hashlib.sha256(b''.join(files)).hexdigest() != TRAINING:
        raise ValueError('Unexpected training set')
    rows = [(r['question'], CLASSES.index(r['expectedIntent'])) for f in files for r in json.loads(f)]
    if len(rows) != 1600 or len(set(q for q, _ in rows)) != len(rows):
        raise ValueError('Invalid historical examples')
    return rows


def build(folder):
    rows = historical()
    encoder = Encoder(folder)
    np = encoder.np
    x = np.stack([encoder.embed(q) for q, _ in rows])
    y = np.asarray([target for _, target in rows], dtype=np.uint8)
    weights = fit(np, x, y)
    Index(encoder, x, y, weights)
    path = folder / 'examples.npz'
    with path.open('xb') as f:
        np.savez(f, x=x, y=y, weights=weights)
    with (folder / 'manifest.json').open('x') as f:
        json.dump(dict(version=2, count=len(rows), classes=list(CLASSES),
                       corpus=TRAINING, index=checksum(path)), f)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    build(parser.parse_args().folder)
