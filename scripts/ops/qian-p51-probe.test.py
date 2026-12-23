"""Synthetic bundle and classifier checks. Never import a real model or open a network connection."""
import contextlib
import hashlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).with_name('qian-p51-probe.py')
spec = importlib.util.spec_from_file_location('qian_probe', SCRIPT)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class BundleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name) / 'synthetic'
        self.model = self.bundle / 'model'
        self.model.mkdir(parents=True)
        self.spec = dict(layer=1, size=len(probe.CLASSES), files={})
        for name in probe.MODEL_FILES:
            data = ('synthetic ' + name).encode()
            (self.model / name).write_bytes(data)
            self.spec['files'][name] = hashlib.sha256(data).hexdigest()
        self.manifest = self.bundle / 'probe-model.json'
        self.manifest.write_text(json.dumps(self.spec))
        self.archive = self.bundle / 'probe.npz'
        self.metadata = self.bundle / 'probe.json'

    def test_requires_a_complete_independent_manifest(self):
        self.assertEqual(probe.verify_files(self.bundle), self.spec)
        for bad in ({}, [], dict(self.spec, layer=True), dict(self.spec, size=0), dict(self.spec, extra=0),
                    dict(self.spec, files={}), dict(self.spec, files=dict.fromkeys(probe.MODEL_FILES, 'x'))):
            self.manifest.write_text(json.dumps(bad))
            with self.assertRaises(ValueError):
                probe.verify_files(self.bundle)
        self.manifest.write_text('{"size":2,' + json.dumps(self.spec)[1:])
        with self.assertRaisesRegex(ValueError, 'Duplicate'):
            probe.verify_files(self.bundle)

    def test_model_drift_and_extra_files_are_rejected_before_model_load(self):
        extra = self.model / 'unexpected'
        extra.write_bytes(b'extra')
        with patch.object(probe, 'Encoder') as encoder:
            with self.assertRaises(ValueError):
                probe.build(self.bundle)
            extra.unlink()
            (self.model / 'tokenizer.json').write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'checksum'):
                probe.build(self.bundle)
            encoder.assert_not_called()

    def test_rejects_links_and_existing_outputs(self):
        for path in (self.bundle, self.model, self.model / 'config.json', self.manifest):
            original = path.with_name(path.name + '.real') if path == self.bundle else self.bundle.parent / 'target'
            path.rename(original)
            path.symlink_to(original)
            with self.assertRaises(ValueError):
                probe.verify_files(self.bundle)
            path.unlink()
            original.rename(path)
        for path in (self.archive, self.metadata):
            path.symlink_to(self.bundle / 'absent')
            with self.assertRaises(FileExistsError):
                probe.build(self.bundle)
            with self.assertRaises(ValueError):
                probe.regular(path)
            path.unlink()
        self.metadata.write_bytes(b'exists')
        with self.assertRaises(FileExistsError):
            probe.build(self.bundle)
        self.assertFalse(self.archive.exists())

    def test_bad_bundle_fails_in_isolation_without_echoing_paths(self):
        result = subprocess.run([sys.executable, '-I', '-B', '-u', str(SCRIPT), 'serve', str(self.bundle)],
                                capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b'')
        self.assertEqual(result.stderr.strip(), b'Local classifier unavailable')

    def test_handshake_and_frames_include_only_the_vote(self):
        with patch.object(probe, 'Probe') as factory:
            factory.return_value.predict.return_value = ('active_rows', .91, .62)
            for raw, ok in [(b'[4,"synthetic"]\n', True), (b'[1,"x"]', False),
                            (b'[true,"x"]\n', False), (b'[0,"x"]\n', False), (b'[1," "]\n', False),
                            (b'{"seq":1,"x":1}\n', False), (b'[1,"x",{}]\n', False),
                            (b'[1,"x"]\n[1,"x"]\n', False), (b'[' + b' ' * 8192 + b']\n', False)]:
                out = io.StringIO()
                with self.subTest(ok=ok, size=len(raw)), contextlib.redirect_stdout(out), \
                        patch.object(probe.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(raw))):
                    if ok:
                        probe.serve(self.bundle)
                        self.assertEqual([json.loads(line) for line in out.getvalue().splitlines()],
                                         [{'ready': True}, [4, 'active_rows', .91, .62]])
                    else:
                        with self.assertRaises(ValueError):
                            probe.serve(self.bundle)

    @unittest.skipUnless(importlib.util.find_spec('numpy'), 'Optional NumPy backend simulation')
    def test_causal_pooling_uses_real_token_positions_and_verified_depth(self):
        import numpy as np
        core = SimpleNamespace(array=np.array, arange=np.arange, float32=np.float32, linalg=np.linalg,
                               clear_cache=Mock())
        layer = Mock(side_effect=lambda h, mask, cache: h)
        unused = Mock(side_effect=AssertionError('Wrong layer'))
        basis = np.eye(self.spec['size'], dtype=np.float32)
        network = SimpleNamespace(model=SimpleNamespace(embed_tokens=lambda ids: basis[ids],
                                                        layers=[layer, unused]))
        load = Mock(return_value=(network, {}))
        tokenizer = Mock()
        tokenizer.encode.return_value.ids = [1, 3]
        modules = {
            'mlx': SimpleNamespace(core=core), 'mlx.core': core,
            'mlx_lm.utils': SimpleNamespace(load_model=load),
            'mlx_lm.models.base': SimpleNamespace(create_attention_mask=lambda hidden, cache: None),
            'tokenizers': SimpleNamespace(Tokenizer=SimpleNamespace(from_file=lambda path: tokenizer)),
        }
        with patch.dict(sys.modules, modules):
            encoder = probe.Encoder(self.model, self.spec)
            load.assert_called_once_with(self.model, trust_remote_code=False)
            self.assertEqual(encoder.tokens('synthetic'), [1, 3])
            result = encoder.features([[1, 3], [2]])
            np.testing.assert_equal(result, basis[[3, 2]])
            layer.assert_called_once()
            unused.assert_not_called()
            tokenizer.encode.return_value.ids = [1] * 513
            with self.assertRaisesRegex(ValueError, 'Input limit'):
                encoder.tokens('long')
            with self.assertRaisesRegex(ValueError, 'Missing decoder layer'):
                probe.Encoder(self.model, dict(self.spec, layer=3))

    @unittest.skipUnless(importlib.util.find_spec('numpy'), 'Optional NumPy index algebra')
    def test_synthetic_training_predictions_and_index_binding(self):
        import numpy as np
        rows = probe.training_rows(probe.CLASSES)
        self.assertEqual(len(rows), 576)
        labels = dict(rows)
        basis = np.eye(len(probe.CLASSES), dtype=np.float32)
        fake = Mock()
        fake.tokens.side_effect = lambda q: [labels[q]] * (1 + len(q) % 7)
        fake.features.side_effect = lambda batch: np.stack([basis[v[0]] for v in batch])
        with patch('socket.socket.connect', side_effect=AssertionError('Unexpected network')), \
                patch.object(probe, 'Encoder', return_value=fake):
            probe.build(self.bundle)
            self.assertEqual([call.args[0] for call in fake.tokens.call_args_list], list(labels))
            classifier = probe.Probe(self.bundle)
            for q, label in rows[::48]:
                intent, support, margin = classifier.predict(q)
                self.assertEqual(intent, probe.CLASSES[label])
                self.assertGreater(min(support, margin), .95)
            with self.assertRaises(FileExistsError):
                probe.build(self.bundle)

        meta = json.loads(self.metadata.read_text())
        with patch.object(probe, 'Encoder') as encoder:
            for field in ('corpus', 'classes', 'index', 'model', 'prompt', 'count', 'pooling', 'version'):
                self.metadata.write_text(json.dumps(dict(meta, **{field: None})))
                with self.assertRaisesRegex(ValueError, 'Incompatible'):
                    probe.Probe(self.bundle)
            self.metadata.write_text(json.dumps(meta))
            data = b'other synthetic weights'
            (self.model / 'model.safetensors').write_bytes(data)
            self.spec['files']['model.safetensors'] = hashlib.sha256(data).hexdigest()
            self.manifest.write_text(json.dumps(self.spec))
            with self.assertRaisesRegex(ValueError, 'Incompatible'):
                probe.Probe(self.bundle)
            encoder.assert_not_called()

    @unittest.skipUnless(importlib.util.find_spec('numpy'), 'Optional NumPy index algebra')
    def test_topic_and_scope_share_the_checked_features_and_archive(self):
        import numpy as np
        from qian_probe_client import _vote
        labels = dict(probe.training_rows(probe.CLASSES))
        basis = np.eye(len(probe.CLASSES), dtype=np.float32)
        encoder = Mock()
        encoder.tokens.side_effect = lambda q: [labels[q]]
        encoder.features.side_effect = lambda batch: basis[[row[0] for row in batch]]
        with patch.object(probe, 'Encoder', return_value=encoder):
            probe.build(self.bundle, with_scope=True)
            self.assertEqual(encoder.tokens.call_count, len(labels))
            classifier = probe.Probe(self.bundle)
            for q, label in list(labels.items())[::48]:
                vote = _vote([1, *classifier.predict(q)], 1)
                self.assertEqual(vote.intent, probe.CLASSES[label])
                if vote.intent == 'clarify':
                    self.assertLess(vote.scope, .05)
                else:
                    self.assertEqual(vote.topic, vote.intent)
                    self.assertGreater(min(vote.strength, vote.gap, vote.scope), .95)

        with patch.object(probe, 'Encoder') as load:
            for bad in [basis[:, :-1], basis.astype(np.float64), basis * np.nan]:
                np.savez(self.archive, weights=classifier.weights, features=classifier.x, reads=bad)
                meta = probe.metadata(self.archive, self.spec, len(labels), with_scope=True)
                self.metadata.write_text(json.dumps(meta))
                with self.assertRaisesRegex(ValueError, 'Invalid classifier weights'):
                    probe.Probe(self.bundle)
            load.assert_not_called()

    @unittest.skipUnless(importlib.util.find_spec('numpy'), 'Optional NumPy index algebra')
    def test_invalid_feature_or_weight_arrays_are_rejected(self):
        import numpy as np
        for a in [np.eye(2), np.eye(3, dtype=np.float32), np.full((2, 2), np.nan, dtype=np.float32),
                  np.zeros((2, 2), dtype=np.float32)]:
            with self.assertRaises(ValueError):
                probe.validate_features(a, 2, 2)
        with self.assertRaises(ValueError):
            probe.validate_weights(np.full((1, len(probe.CLASSES)), np.inf, dtype=np.float32), 1)


if __name__ == '__main__':
    unittest.main()
