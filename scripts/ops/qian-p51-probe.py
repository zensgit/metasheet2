"""P5.1 local feature extraction. Training fixtures are needed only by 'build'."""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from qian_vectors import CLASSES, checksum

FILES = {
    'config.json': '574349e5a343236546fda55e4744a76e181f534182d7dc60ff1bad7e7a502849',
    'tokenizer.json': 'aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4',
    'model.safetensors': '2a73c6c248601ab904e035548abd8e6abb65ea27dcb5f342fb0a8910eb44173f',
}
TRAIN = ('p41-standard', 'p42-audit', 'p42-blind', 'p42-limits', 'p43-blind', 'p43-contrast',
         'p43-holdout', 'p44-blind', 'p45-blind', 'p46-blind', 'p50-blind')
DIGEST = 'e60df80d03ea6ad1974f11568e81e561a55eb5e159fd51a2e61409fed6bb0fe1'
LAYER = 27
SIZE = 2560
CORPORA = {
    1: (TRAIN, DIGEST, 2100),
    2: (TRAIN + ('p51-blind', 'p52-blind'),
        '32fb54cd0dd8cfee3b4240bd48d440fd27c8f4147da3b9f5290326dc7c62dceb', 3100),
}


def reference(version):
    if type(version) is not int or version not in CORPORA:
        raise ValueError('Unknown reference corpus')
    return CORPORA[version]


def corpus(version=1):
    names, digest, count = reference(version)
    files = [(ROOT / 'fixtures' / ('qian-' + suffix + '.json')).read_bytes() for suffix in names]
    if hashlib.sha256(b''.join(files)).hexdigest() != digest:
        raise ValueError('Unexpected reference data')
    rows = [(r['question'], CLASSES.index(r['expectedIntent'])) for src in files for r in json.loads(src)]
    if len(set(q for q, _ in rows)) != count or len(rows) != count:
        raise ValueError('Bad example count')
    return rows


def verify_files(model):
    if model.is_symlink() or set(p.name for p in model.iterdir()) != set(FILES):
        raise ValueError('Unexpected model directory')
    for name, expected in FILES.items():
        path = model / name
        if path.is_symlink() or not path.is_file() or checksum(path) != expected:
            raise ValueError('Unexpected model file')


class Encoder:
    def __init__(self, model):
        verify_files(model)
        import mlx.core as mx
        from mlx_lm.utils import load_model
        from tokenizers import Tokenizer
        self.tokenizer = Tokenizer.from_file(str(model / 'tokenizer.json'))
        self.tokenizer.no_truncation()
        network, _ = load_model(model, trust_remote_code=False)
        self.embed = network.model.embed_tokens
        self.layers = network.model.layers[:LAYER]
        mx.clear_cache()

    def tokens(self, question):
        # Identical tokenizer, prompt, layer and pooling for fitting and inference.
        text = '备料看板单轮提问：' + json.dumps(question, ensure_ascii=False) + '\n实际意图和范围：'
        ids = self.tokenizer.encode(text, add_special_tokens=False).ids
        if not 0 < len(ids) <= 512:
            raise ValueError('Input limit')
        return ids

    def features(self, rows):
        import numpy as np
        import mlx.core as mx
        from mlx_lm.models.base import create_attention_mask
        # Right padding cannot affect an earlier position under causal attention.
        width = max(map(len, rows))
        positions = mx.array([len(row) - 1 for row in rows])
        hidden = self.embed(mx.array([row + [0] * (width - len(row)) for row in rows]))
        mask = create_attention_mask(hidden, None)
        for layer in self.layers:
            hidden = layer(hidden, mask, None)
        pooled = hidden[mx.arange(len(rows)), positions].astype(mx.float32)
        return np.asarray(pooled / mx.linalg.norm(pooled, axis=1, keepdims=True))


def metadata(data, version=1):
    _, digest, count = reference(version)
    return dict(version=version, classes=list(CLASSES), layer=LAYER, count=count, corpus=digest, index=checksum(data))


def build(bundle, version=1):
    import numpy as np
    rows = corpus(version)
    count = len(rows)
    encoder = Encoder(bundle / 'model')
    tokens = [encoder.tokens(q) for q, _ in rows]
    order = sorted(range(count), key=lambda i: len(tokens[i]))
    features = np.empty((count, SIZE), dtype=np.float32)
    for start in range(0, count, 16):
        indices = order[start:start + 16]
        features[indices] = encoder.features([tokens[i] for i in indices])
    x = features.astype(np.float64)
    kernel = np.exp(3 * (x @ x.T - 1))
    kernel.flat[::count + 1] += .01
    target = np.eye(len(CLASSES))[[k for _, k in rows]]
    weights = np.linalg.solve(kernel, target).astype(np.float32)
    validate(features, weights, version)
    data = bundle / 'probe.npz'
    with data.open('xb') as f:
        np.savez(f, features=features, weights=weights)
    with (bundle / 'probe.json').open('x') as f:
        json.dump(metadata(data, version), f)


def validate(features, weights, version=1):
    import numpy as np
    _, _, count = reference(version)
    if (features.shape != (count, SIZE) or weights.shape != (count, len(CLASSES))
            or features.dtype != np.float32 or weights.dtype != np.float32
            or not np.isfinite(weights).all()
            or not np.allclose(np.linalg.norm(features, axis=1), 1, atol=.0001)):
        raise ValueError('Invalid probe')


HEADS_SHA256 = '5d0493edf3f699eef14df7deaa494e0f672b09a67a446347b64de48bbb1749a5'


def read_heads(folder):
    import numpy as np
    if not folder.exists() and not folder.is_symlink():
        return None  # Pre-P6 deployments use only the original classifier.
    path = folder / 'heads.npy'
    if folder.is_symlink() or path.is_symlink() or checksum(path) != HEADS_SHA256:
        raise ValueError('Read weights mismatch')
    weights = np.load(path, allow_pickle=False)
    if (weights.dtype != np.float32 or weights.shape != (SIZE, len(CLASSES))
            or not np.isfinite(weights).all() or CLASSES[-1] != 'clarify'):
        raise ValueError('Invalid read weights')
    return weights


class Probe:
    def __init__(self, bundle):
        import numpy as np
        path = bundle / 'probe.npz'
        manifest = json.loads((bundle / 'probe.json').read_text())
        version = manifest.get('version') if isinstance(manifest, dict) else None
        if manifest != metadata(path, version):
            raise ValueError('Incompatible probe')
        with np.load(path, allow_pickle=False) as data:
            self.x, self.weights = data['features'], data['weights']
        validate(self.x, self.weights, version)
        self.heads = read_heads(bundle.with_name('qian-read-v1')) if version == 2 else None
        self.encoder = Encoder(bundle / 'model')

    def predict(self, question):
        import numpy as np
        vec = self.encoder.features([self.encoder.tokens(question)])[0]
        evidence = np.exp(3 * (self.x @ vec - 1)) @ self.weights
        if not np.isfinite(evidence).all():
            raise ValueError('Invalid prediction')
        one, two = np.argsort(-evidence, kind='stable')[:2]
        primary = CLASSES[one], float(evidence[one]), float(evidence[one] - evidence[two])
        if self.heads is None:
            return primary
        # Reuse the same normalized question vector. The last column
        # tests whether a whole-board read can satisfy this question.
        scores = vec @ self.heads
        if not np.isfinite(scores).all():
            raise ValueError('Invalid read scores')
        first, second = np.argsort(-scores[:-1], kind='stable')[:2]
        return (*primary, CLASSES[first], float(scores[first]),
                float(scores[first] - scores[second]), float(scores[-1]))


def serve(bundle):
    probe = Probe(bundle)
    probe.predict('备料看板')  # Compile kernels before declaring readiness.
    print('{"ready":true}', flush=True)
    for line in sys.stdin:
        seq, question = json.loads(line)
        if type(seq) is not int or not isinstance(question, str) or not 0 < len(question) <= 1000:
            raise ValueError('Invalid input')
        print(json.dumps([seq, *probe.predict(question)], allow_nan=False), flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('build', 'build53', 'serve'))
    parser.add_argument('bundle', type=Path)
    args = parser.parse_args()
    if args.command in ('build', 'build53'):
        build(args.bundle, 2 if args.command == 'build53' else 1)
    else:
        serve(args.bundle)
