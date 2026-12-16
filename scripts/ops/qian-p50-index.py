"""Build a fresh local E5 index from deterministic synthetic board examples.

The folder must contain onnx/model_int8.onnx, tokenizer.json and a trusted
encoder.json with model_sha256 and tokenizer_sha256. Supply the checksums from
a trusted source independent of the files being verified. Use an environment
with numpy, onnxruntime and tokenizers already installed. No download step.
"""
import argparse
import json
from pathlib import Path

from qian_p50_training import training_rows
from qian_vectors import CLASSES, Encoder, Index, fit, index_manifest


def build(folder):
    path = folder / 'examples.npz'
    manifest = folder / 'manifest.json'
    if path.exists() or manifest.exists():
        raise FileExistsError('Select a fresh index folder')
    rows = training_rows(CLASSES)
    encoder = Encoder(folder)
    np = encoder.np
    x = np.stack([encoder.embed(q) for q, _ in rows])
    y = np.asarray([target for _, target in rows], dtype=np.uint8)
    weights = fit(np, x, y)
    Index(encoder, x, y, weights)

    with path.open('xb') as f:
        np.savez(f, x=x, y=y, weights=weights)
    metadata = index_manifest(encoder.assets, len(rows), path)
    with manifest.open('x', encoding='utf-8') as f:
        json.dump(metadata, f, sort_keys=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    build(parser.parse_args().folder)
