"""Local E5 sentence index. No networking, pickles, questions or mutable session state."""
import hashlib
import json
import sys
from dataclasses import dataclass

from qian_semantics import BOARD_LABELS

CLASSES = tuple(BOARD_LABELS.values())
TRAINING = '9da4a2912eb261a1c3883f7e9b7d5fefe1126967a9d05d596e26289df99b13f3'
MODEL = '4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c'
TOKENIZER = '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39'
SIZE = 384
KERNEL_SCALE = 5.0
REGULARIZATION = 0.01


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as file:
        for data in iter(lambda: file.read(1 << 20), b''):
            digest.update(data)
    return digest.hexdigest()


class Encoder:
    def __init__(self, folder):
        weights = folder / 'onnx/model_int8.onnx'
        tokenizer = folder / 'tokenizer.json'
        if checksum(weights) != MODEL or checksum(tokenizer) != TOKENIZER:
            raise ValueError('Encoder asset mismatch')
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer
        self.np = np
        self.tokenizer = Tokenizer.from_file(str(tokenizer))
        self.tokenizer.no_truncation()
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
        mean = output[0].mean(axis=0)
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
    kernel = np.exp(KERNEL_SCALE * (x @ x.T - 1))
    kernel.flat[::len(x) + 1] += REGULARIZATION
    targets = np.eye(len(CLASSES))[labels]
    return np.linalg.solve(kernel, targets).astype(np.float32)


class Index:
    """All rows are unit vectors from past synthetic examples, never user history."""

    def __init__(self, encoder, vectors, labels, weights):
        np = encoder.np
        if (vectors.shape != (len(labels), SIZE) or labels.ndim != 1 or len(labels) < 5
                or vectors.dtype != np.float32 or labels.dtype != np.uint8
                or weights.shape != (len(labels), len(CLASSES)) or weights.dtype != np.float32
                or not np.isfinite(weights).all()
                or not np.isfinite(vectors).all() or not np.allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-4)
                or set(labels) != set(range(len(CLASSES)))):
            raise ValueError('Invalid index')
        self.encoder, self.vectors, self.labels, self.weights = encoder, vectors, labels, weights

    def lookup(self, text):
        np = self.encoder.np
        scores = self.vectors @ self.encoder.embed(text)
        # Scores are relative evidence, not calibrated probabilities.
        evidence = np.exp(KERNEL_SCALE * (scores - 1)) @ self.weights
        if not np.isfinite(scores).all() or not np.isfinite(evidence).all():
            raise ValueError('Invalid scores')
        order = np.argsort(-scores, kind='stable')
        top, second = np.argsort(-evidence, kind='stable')[:2]
        return Match(CLASSES[top], float(scores[order[0]]), float(evidence[top] - evidence[second]),
                     int((self.labels[order[:5]] == top).sum()), CLASSES[self.labels[order[0]]],
                     float(evidence[top]))


def load_index(folder):
    manifest = json.loads((folder / 'manifest.json').read_text())
    index_path = folder / 'examples.npz'
    expected = dict(version=2, count=1600, classes=list(CLASSES), corpus=TRAINING, index=checksum(index_path))
    if manifest != expected:
        raise ValueError('Incompatible local index')
    runtime = folder / 'runtime'
    if runtime.is_dir():
        sys.path.insert(0, str(runtime))
    try:
        encoder = Encoder(folder)
    finally:
        if runtime.is_dir():
            sys.path.pop(0)
    with encoder.np.load(index_path, allow_pickle=False) as saved:
        if saved['y'].shape != (1600,):
            raise ValueError('Incomplete index')
        return Index(encoder, saved['x'], saved['y'], saved['weights'])
