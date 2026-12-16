"""Reproducibility, separation and integrity tests. No local model weights required."""
import importlib.util
import json
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import Mock, patch

import qian_p50_training as training
import qian_vectors as vectors
from qian_evidence import candidate_allowed
from qian_read_scope import out_of_scope


def builder():
    spec = importlib.util.spec_from_file_location('index_builder', Path(__file__).with_name('qian-p50-index.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SyntheticTraining(unittest.TestCase):
    def test_balanced_reproducible_and_independent_of_files(self):
        with patch.object(Path, 'open', side_effect=AssertionError('Unexpected external corpus')), \
                patch('builtins.open', side_effect=AssertionError('Unexpected external corpus')):
            rows = training.training_rows(vectors.CLASSES)
            self.assertEqual(rows, training.training_rows(vectors.CLASSES))
        self.assertEqual(len(rows), 576)
        self.assertEqual(Counter(label for _, label in rows), {i: 48 for i in range(12)})
        self.assertEqual(len({training.normalized(q) for q, _ in rows}), len(rows))
        for question, label in rows:
            intent = vectors.CLASSES[label]
            if intent != 'clarify':
                self.assertFalse(out_of_scope(question))
                self.assertTrue(candidate_allowed(question, intent), intent)

    def test_training_and_all_synthetic_evaluations_are_disjoint(self):
        used = {training.normalized(q) for q, _ in training.training_rows(vectors.CLASSES)}
        packets = sorted(Path(__file__).with_name('fixtures').glob('qian-p[0-9][0-9]-*.json'))
        self.assertEqual(len(packets), 8)
        for packet in packets:
            for row in json.loads(packet.read_bytes()):
                key = training.normalized(row['question'])
                self.assertNotIn(key, used, row['id'])
                used.add(key)
        self.assertEqual(len(used), 576 + 1710 + 500)

    def test_changed_duplicate_or_incomplete_training_is_rejected(self):
        rows = training.examples()
        changed = (('Synthetic replacement', rows[0][1]), *rows[1:])
        repeated = (rows[1], *rows[1:])
        for broken in (changed, repeated, rows[:-1]):
            with patch.object(training, 'examples', return_value=broken), self.assertRaises(ValueError):
                training.training_rows(vectors.CLASSES)
        with self.assertRaises(ValueError):
            training.training_rows(vectors.CLASSES[:-1])


class LocalIndex(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.encoder = self.folder / 'encoder.json'
        self.manifest = self.folder / 'manifest.json'
        self.archive = self.folder / 'examples.npz'
        self.model = self.folder / 'onnx' / 'model_int8.onnx'
        self.model.parent.mkdir()
        self.model.write_bytes(b'synthetic weights')
        self.tokens = self.folder / 'tokenizer.json'
        self.tokens.write_bytes(b'{}')
        self.assets = dict(model_sha256=vectors.checksum(self.model), tokenizer_sha256=vectors.checksum(self.tokens))
        self.encoder.write_text(json.dumps(self.assets))

    def test_asset_integrity_before_loading_optional_dependencies(self):
        self.assertEqual(vectors.encoder_assets(self.folder), self.assets)
        for path in (self.model, self.tokens):
            original = path.read_bytes()
            path.write_bytes(original + b'changed')
            with self.assertRaisesRegex(ValueError, 'Encoder asset mismatch'):
                vectors.Encoder(self.folder)
            path.write_bytes(original)
        for bad in ('{}', '{"a": 1, "a": 2}', json.dumps({**self.assets, 'unexpected': 123})):
            self.encoder.write_text(bad)
            with self.assertRaises(ValueError):
                vectors.encoder_assets(self.folder)

    def test_manifest_mismatch_precedes_model_initialization(self):
        self.archive.write_bytes(b'synthetic')
        metadata = vectors.index_manifest(self.assets, 576, self.archive)
        for change in (dict(count=575), dict(version=2), dict(corpus='invalid'), dict(encoder={}),
                       dict(classes=list(reversed(vectors.CLASSES))), dict(index='untrusted'), dict(extra=True)):
            self.manifest.write_text(json.dumps({**metadata, **change}))
            with patch.object(vectors, 'Encoder') as encoder, self.assertRaisesRegex(ValueError, 'Incompatible'):
                vectors.load_index(self.folder)
            encoder.assert_not_called()
        with self.assertRaises(FileExistsError):
            builder().build(self.folder)

    @unittest.skipUnless(importlib.util.find_spec('numpy'), 'Optional NumPy index algebra')
    def test_roundtrip_with_synthetic_embeddings(self):
        import numpy as np

        module = builder()
        rows = training.training_rows(vectors.CLASSES)
        labels = dict(rows)
        # Test the ridge solver and archive format, not semantic quality.
        basis = np.eye(len(vectors.CLASSES), vectors.SIZE, dtype=np.float32)
        encoder = Mock(np=np, assets=self.assets)
        encoder.embed.side_effect = lambda text: basis[labels[text]]
        with patch('socket.socket.connect', side_effect=AssertionError('Unexpected network request')), \
                patch.object(module, 'Encoder', return_value=encoder), patch.object(vectors, 'Encoder', return_value=encoder):
            module.build(self.folder)
            self.assertEqual([call.args[0] for call in encoder.embed.call_args_list], list(labels))
            index = vectors.load_index(self.folder)
            for text, label in rows[::training.SAMPLES_PER_CLASS]:
                match = index.lookup(text)
                self.assertEqual((match.intent, match.nearest, match.agreement),
                                 (vectors.CLASSES[label], vectors.CLASSES[label], 5))
            # A matching checksum alone cannot excuse swapped class labels.
            np.savez(self.archive, x=index.vectors, y=index.labels[::-1], weights=index.weights)
            self.manifest.write_text(json.dumps(vectors.index_manifest(self.assets, len(rows), self.archive)))
            with self.assertRaisesRegex(ValueError, 'Invalid training labels'):
                vectors.load_index(self.folder)


if __name__ == '__main__':
    unittest.main()
