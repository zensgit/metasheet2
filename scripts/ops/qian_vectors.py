"""Offline E5 sentence index using operator-verified assets and synthetic vectors."""
import hashlib
import json
import re
from dataclasses import dataclass

from qian_semantics import BOARD_LABELS
from qian_p50_training import TRAINING, training_rows

CLASSES = tuple(BOARD_LABELS.values())
VERSION = 3
SIZE = 384
KERNEL_SCALE = 5.0
REGULARIZATION = 0.01


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as file:
        for data in iter(lambda: file.read(1 << 20), b''):
            digest.update(data)
    return digest.hexdigest()


def _read_metadata(path):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError('Duplicate metadata field')
        return obj

    return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique)


def encoder_assets(folder):
    """Verify both local files against the operator's trusted encoder.json."""
    expected = _read_metadata(folder / 'encoder.json')
    names = {'model_sha256': 'onnx/model_int8.onnx', 'tokenizer_sha256': 'tokenizer.json'}
    if (not isinstance(expected, dict) or expected.keys() != names.keys()
            or any(not isinstance(v, str) or not re.fullmatch('[0-9a-f]{64}', v) for v in expected.values())):
        raise ValueError('Invalid encoder metadata')
    for key, name in names.items():
        path = folder / name
        if (not path.is_file() or path.resolve() != folder.resolve() / name
                or checksum(path) != expected[key]):
            raise ValueError('Encoder asset mismatch')
    return expected


class Encoder:
    def __init__(self, folder):
        weights = folder / 'onnx/model_int8.onnx'
        tokenizer = folder / 'tokenizer.json'
        self.assets = encoder_assets(folder)
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer
        self.np = np
        self.tokenizer = Tokenizer.from_file(str(tokenizer))
        self.tokenizer.no_truncation()
        self.tokenizer.no_padding()
        config = ort.SessionOptions()
        config.intra_op_num_threads = 2
        config.inter_op_num_threads = 1
        self.network = ort.InferenceSession(str(weights), config, providers=['CPUExecutionProvider'])

    def embed(self, text):
        np = self.np
        # Symmetric search. Use the same prefix and unpadded single input
        # for the reference vectors and queries, including int8 quantization.
        tokens = self.tokenizer.encode('query: ' + text)
        if len(tokens.ids) > 512:
            raise ValueError('Question too long for the index')
        values = {'input_ids': tokens.ids, 'attention_mask': tokens.attention_mask,
                  'token_type_ids': tokens.type_ids}
        output, = self.network.run(['last_hidden_state'], {
            k: np.asarray([v], dtype=np.int64) for k, v in values.items()
        })
        if output.shape != (1, len(tokens.ids), SIZE):
            raise ValueError('Unexpected embedding shape')
        mean = output[0].astype(np.float32).mean(axis=0)
        norm = np.linalg.norm(mean)
        if not np.isfinite(norm) or norm <= 0:
            raise ValueError('Invalid embedding')
        return mean / norm


@dataclass(frozen=True)
class Match:
    intent: str
    similarity: float
    margin: float
    agreement: int
    nearest: str
    support: float


def fit(np, vectors, labels):
    """RBF kernel ridge regression on the unit sphere. No network fine-tuning."""
    x = vectors.astype(np.float64)
    kernel = np.exp(KERNEL_SCALE * (np.dot(x, x.T) - 1))
    kernel.flat[::len(x) + 1] += REGULARIZATION
    targets = np.eye(len(CLASSES))[labels]
    return np.linalg.solve(kernel, targets).astype(np.float32)


class Index:
    """All rows are unit vectors from generated examples, never user history."""

    def __init__(self, encoder, vectors, labels, weights):
        np = encoder.np
        if (labels.ndim != 1 or vectors.shape != (len(labels), SIZE) or len(labels) < 5
                or vectors.dtype != np.float32 or labels.dtype != np.uint8
                or weights.shape != (len(labels), len(CLASSES)) or weights.dtype != np.float32
                or not np.isfinite(weights).all()
                or not np.isfinite(vectors).all() or not np.allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-4)
                or set(labels) != set(range(len(CLASSES)))):
            raise ValueError('Invalid index')
        self.encoder, self.vectors, self.labels, self.weights = encoder, vectors, labels, weights

    def lookup(self, text):
        np = self.encoder.np
        scores = np.dot(self.vectors, self.encoder.embed(text))
        # Scores are relative evidence, not calibrated probabilities.
        evidence = np.dot(np.exp(KERNEL_SCALE * (scores - 1)), self.weights)
        if not np.isfinite(scores).all() or not np.isfinite(evidence).all():
            raise ValueError('Invalid scores')
        order = np.argsort(-scores, kind='stable')
        top, second = np.argsort(-evidence, kind='stable')[:2]
        return Match(CLASSES[top], float(scores[order[0]]), float(evidence[top] - evidence[second]),
                     int((self.labels[order[:5]] == top).sum()), CLASSES[self.labels[order[0]]],
                     float(evidence[top]))


def index_manifest(assets, count, index_path):
    return dict(version=VERSION, count=count, classes=list(CLASSES), encoder=assets,
                corpus=TRAINING, index=checksum(index_path))


def load_index(folder):
    manifest = _read_metadata(folder / 'manifest.json')
    index_path = folder / 'examples.npz'
    rows = training_rows(CLASSES)
    if (not isinstance(manifest, dict) or manifest.get('version') != VERSION
            or manifest != index_manifest(_read_metadata(folder / 'encoder.json'), len(rows), index_path)):
        raise ValueError('Incompatible local index')
    encoder = Encoder(folder)
    if encoder.assets != manifest['encoder']:
        raise ValueError('Encoder asset mismatch')
    with encoder.np.load(index_path, allow_pickle=False) as saved:
        if len(saved.files) != 3 or set(saved.files) != {'x', 'y', 'weights'}:
            raise ValueError('Invalid index entries')
        labels = saved['y']
        if not encoder.np.array_equal(labels, [target for _, target in rows]):
            raise ValueError('Invalid training labels')
        return Index(encoder, saved['x'], labels, saved['weights'])
