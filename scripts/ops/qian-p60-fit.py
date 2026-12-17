"""Offline-only training of the read label and the independent whole-board check."""
import argparse
import hashlib
import json
import os
import runpy
from pathlib import Path

from qian_vectors import CLASSES

ROOT = Path(__file__).resolve().parent
PROBE = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))
SOURCES = tuple(f'p{x}-blind' for x in (53, 54, 55, 56, 57, 58, 59, 510)) + (
    'p58-scope', 'p59-scope', 'p510-scope',
)
CORPUS = 'e951ba97a36d48cf4db164de8d868bc1cd325408841c0c53efb29714bef5423d'
DIM = PROBE['SIZE']


def batches():
    contents = [(ROOT / 'fixtures' / f'qian-{name}.json').read_bytes() for name in SOURCES]
    if hashlib.sha256(b''.join(contents)).hexdigest() != CORPUS:
        raise ValueError('Training corpus mismatch')
    for name, block in zip(SOURCES, contents):
        pairs = json.loads(block)
        if name.endswith('-blind'):
            yield [(r['question'], CLASSES.index(r['expectedIntent'])) for r in pairs]
        else:
            yield [(q, CLASSES.index(label)) for q, label in pairs]


def fit(features, labels):
    import numpy as np
    if (features.shape != (len(labels), DIM) or features.dtype != np.float32
            or not np.allclose(np.linalg.norm(features, axis=1), 1, atol=1e-4)
            or set(labels) != set(range(len(CLASSES))) or CLASSES[-1] != 'clarify'):
        raise ValueError('Unexpected read training data')

    def ridge(x, y):
        gram = x.T @ x
        gram.flat[::DIM + 1] += .05
        return np.linalg.solve(gram, x.T @ y)

    x = features.astype(np.float64)
    y = np.asarray(labels)
    # A rejected question may still clearly state a business topic.
    # It supplies a negative scope example, never a negative intent.
    allowed = y != CLASSES.index('clarify')
    topic = ridge(x[allowed], np.eye(len(CLASSES) - 1)[y[allowed]])
    scope = ridge(x, allowed.astype(np.float64))
    return np.column_stack((topic, scope)).astype('<f4')


def extract(encoder, examples):
    import numpy as np
    tokens = [encoder.tokens(q) for q, _ in examples]
    order = sorted(range(len(tokens)), key=lambda i: len(tokens[i]))
    features = np.empty((len(tokens), DIM), dtype=np.float32)
    for start in range(0, len(order), 16):
        indices = order[start:start + 16]
        features[indices] = encoder.features([tokens[i] for i in indices])
    return features


def build(bundle, output):
    import numpy as np
    import mlx.core as mx
    mx.set_cache_limit(192 * 1024 * 1024)
    # Verify and reuse the frozen first 3,100 feature rows. No user history.
    if json.loads((bundle / 'probe.json').read_text()).get('version') != 2:
        raise ValueError('Expected the P5.3 reference bundle')
    probe = PROBE['Probe'](bundle)
    blocks = list(batches())
    features = [probe.x] + [extract(probe.encoder, rows) for rows in blocks[:8]]
    features.append(extract(probe.encoder, [r for rows in blocks[8:] for r in rows]))
    labels = [k for _, k in PROBE['corpus'](2)] + [k for rows in blocks for _, k in rows]
    weights = fit(np.concatenate(features), labels)
    with output.open('xb') as dest:
        np.save(dest, weights, allow_pickle=False)
    print(len(labels), hashlib.sha256(output.read_bytes()).hexdigest())


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    build(args.bundle, args.output)
