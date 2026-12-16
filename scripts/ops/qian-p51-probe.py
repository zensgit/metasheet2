"""Build or serve an optional local classifier from verified assets and synthetic training data."""
import argparse
import json
import os
import re
import sys
from pathlib import Path

# In isolated mode the script directory is absent. Never import code from the bundle.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from qian_p50_training import TRAINING, training_rows
from qian_vectors import CLASSES, checksum


MODEL_FILES = {'config.json', 'tokenizer.json', 'model.safetensors'}
PROMPT = '备料看板单轮提问：{}\n实际意图和范围：'
SCALE = 3.0
RIDGE = .01
TOKEN_LIMIT = 512


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('Duplicate metadata field')
    return obj


def regular(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError('Expected a regular file')
    return path


def read_object(path):
    value = json.loads(regular(path).read_bytes(), object_pairs_hook=unique_fields)
    if not isinstance(value, dict):
        raise ValueError('Invalid metadata')
    return value


def verify_files(bundle):
    """The operator supplies probe-model.json independently of the model files."""
    model = bundle / 'model'
    if (bundle.is_symlink() or not bundle.is_dir() or model.is_symlink() or not model.is_dir()
            or {p.name for p in model.iterdir()} != MODEL_FILES):
        raise ValueError('Unexpected model directory')
    spec = read_object(bundle / 'probe-model.json')
    if (set(spec) != {'layer', 'size', 'files'} or type(spec['layer']) is not int
            or type(spec['size']) is not int or not 1 <= spec['layer'] <= 1024
            or not 1 <= spec['size'] <= 32768 or not isinstance(spec['files'], dict)
            or set(spec['files']) != MODEL_FILES):
        raise ValueError('Invalid model manifest')
    for name, expected in spec['files'].items():
        if (not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected)
                or checksum(regular(model / name)) != expected):
            raise ValueError('Model checksum mismatch')
    return spec


class Encoder:
    """Extract the final unpadded position of a causal MLX decoder."""

    def __init__(self, model, spec):
        import mlx.core as mx
        from mlx_lm.utils import load_model
        from tokenizers import Tokenizer
        self.tokenizer = Tokenizer.from_file(str(model / 'tokenizer.json'))
        self.tokenizer.no_truncation()
        self.tokenizer.no_padding()
        network, _ = load_model(model, trust_remote_code=False)
        self.embed = network.model.embed_tokens
        self.layers = network.model.layers[:spec['layer']]
        if len(self.layers) != spec['layer']:
            raise ValueError('Missing decoder layer')
        mx.clear_cache()

    def tokens(self, question):
        text = PROMPT.format(json.dumps(question, ensure_ascii=False))
        ids = self.tokenizer.encode(text, add_special_tokens=False).ids
        if not 0 < len(ids) <= TOKEN_LIMIT:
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


def metadata(data, spec, count):
    return dict(version=2, classes=list(CLASSES), corpus=TRAINING, count=count, model=spec,
                prompt=PROMPT, token_limit=TOKEN_LIMIT, pooling='last', scale=SCALE, ridge=RIDGE,
                index=checksum(regular(data)))


def validate_features(features, count, size):
    import numpy as np
    if (features.shape != (count, size) or features.dtype != np.float32
            or not np.isfinite(features).all()
            or not np.allclose(np.linalg.norm(features, axis=1), 1, atol=.0001)):
        raise ValueError('Invalid features')


def validate_weights(weights, count):
    import numpy as np
    if (weights.shape != (count, len(CLASSES)) or weights.dtype != np.float32
            or not np.isfinite(weights).all()):
        raise ValueError('Invalid classifier weights')


def build(bundle):
    data = bundle / 'probe.npz'
    manifest = bundle / 'probe.json'
    if any(p.exists() or p.is_symlink() for p in (data, manifest)):
        raise FileExistsError('Select a fresh classifier directory')
    spec = verify_files(bundle)
    import numpy as np
    rows = training_rows(CLASSES)
    count = len(rows)
    encoder = Encoder(bundle / 'model', spec)
    tokens = [encoder.tokens(q) for q, _ in rows]
    order = sorted(range(count), key=lambda i: len(tokens[i]))
    features = np.empty((count, spec['size']), dtype=np.float32)
    for start in range(0, count, 16):
        indices = order[start:start + 16]
        batch = encoder.features([tokens[i] for i in indices])
        validate_features(batch, len(indices), spec['size'])
        features[indices] = batch
    x = features.astype(np.float64)
    kernel = np.exp(SCALE * (np.dot(x, x.T) - 1))
    kernel.flat[::count + 1] += RIDGE
    target = np.eye(len(CLASSES))[[k for _, k in rows]]
    weights = np.linalg.solve(kernel, target).astype(np.float32)
    validate_weights(weights, count)
    with data.open('xb') as f:
        np.savez(f, features=features, weights=weights)
    with manifest.open('x', encoding='utf-8') as f:
        json.dump(metadata(data, spec, count), f, sort_keys=True)


class Probe:
    def __init__(self, bundle):
        spec = verify_files(bundle)
        count = len(training_rows(CLASSES))
        path = bundle / 'probe.npz'
        if read_object(bundle / 'probe.json') != metadata(path, spec, count):
            raise ValueError('Incompatible classifier')
        import numpy as np
        with np.load(path, allow_pickle=False) as data:
            if sorted(data.files) != ['features', 'weights']:
                raise ValueError('Invalid classifier archive')
            self.x, self.weights = data['features'], data['weights']
        validate_features(self.x, count, spec['size'])
        validate_weights(self.weights, count)
        self.encoder = Encoder(bundle / 'model', spec)

    def predict(self, question):
        import numpy as np
        batch = self.encoder.features([self.encoder.tokens(question)])
        validate_features(batch, 1, self.x.shape[1])
        evidence = np.dot(np.exp(SCALE * (np.dot(self.x, batch[0]) - 1)), self.weights)
        if not np.isfinite(evidence).all():
            raise ValueError('Invalid prediction')
        one, two = np.argsort(-evidence, kind='stable')[:2]
        return CLASSES[one], float(evidence[one]), float(evidence[one] - evidence[two])


def serve(bundle):
    probe = Probe(bundle)
    probe.predict('备料看板')
    print('{"ready":true}', flush=True)
    previous = 0
    while True:
        line = sys.stdin.buffer.readline(8193)
        if not line:
            return
        if len(line) > 8192 or not line.endswith(b'\n'):
            raise ValueError('Invalid frame')
        row = json.loads(line.decode('utf-8'))
        if not isinstance(row, list) or len(row) != 2:
            raise ValueError('Invalid frame')
        seq, question = row
        if (type(seq) is not int or not previous < seq < 2**63 or type(question) is not str
                or not question.strip() or len(question) > 1000):
            raise ValueError('Invalid input')
        print(json.dumps([seq, *probe.predict(question)], allow_nan=False), flush=True)
        previous = seq


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('build', 'serve'))
    parser.add_argument('bundle', type=Path)
    args = parser.parse_args()
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TOKENIZERS_PARALLELISM'] = 'false'
    try:
        (build if args.command == 'build' else serve)(args.bundle)
    except Exception:
        raise SystemExit('Local classifier unavailable') from None
