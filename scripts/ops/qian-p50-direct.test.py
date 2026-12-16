"""Run the sealed protocol with synthetic inputs and a fake provider."""
import contextlib
import io
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from qian_vectors import load_index

direct = runpy.run_path(str(Path(__file__).with_name('qian-p50-direct.py')))
capture = direct['capture']
decode_batch = direct['decode_batch']
plan = direct['plan']
CASES = [('case-' + str(i), '问题 ' + str(i)) for i in range(21)]


class Comparison(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.output = Path(tmp.name) / 'results.ndjson'
        self.engine = Mock(checkpoint_digest='1' * 64)
        self.engine.infer.side_effect = lambda _prompt, n: ('A' * n, {'prompt_tokens': 50, 'completion_tokens': n})

    def run_fake(self, resume=False, size=10):
        with patch.dict(capture.__globals__, inputs=lambda: CASES), contextlib.redirect_stdout(io.StringIO()):
            capture('candidate-b', self.engine, self.output, resume, size=size)

    def test_prompts_are_paired_and_only_contain_questions(self):
        inputs = [list(plan(CASES, 10, model)) for model in ('baseline', 'candidate-a', 'candidate-b')]
        self.assertEqual([len(identity['ids']) for identity, _ in inputs[0]], [10, 10, 1])
        for a, b, c in zip(*inputs):
            self.assertEqual(len({item[0]['promptSha256'] for item in [a, b, c]}), 1)
            self.assertEqual(a[1], b[1])
            self.assertEqual(a[1], c[1])
            self.assertNotIn('case-', a[1])
            self.assertNotIn('expectedIntent', a[1])

    def test_grammar(self):
        self.assertEqual(decode_batch('AZ', 2), ['unanswered_purchases', 'clarify'])
        for out in ('A', 'Az', 'A Z', 'AL', 'Z\n', ['A', 'B']):
            with self.assertRaises(ValueError):
                decode_batch(out, 2)

    def test_resume_does_not_replay_completed_calls(self):
        self.run_fake()
        data = self.output.read_text().splitlines()
        self.output.write_text(data[0] + '\n')
        self.engine.reset_mock()
        self.run_fake(True)
        self.assertEqual(self.engine.infer.call_count, 2)
        self.assertEqual(self.output.read_text().splitlines()[0], data[0])
        with self.assertRaises(FileExistsError):
            self.run_fake()
        first = json.loads(data[0])
        first['promptSha256'] = 'f' * 64
        self.output.write_text(json.dumps(first) + '\n')
        with self.assertRaises(ValueError):
            self.run_fake(True)

    def test_invalid_batches_remain_unavailable(self):
        self.engine.infer.side_effect = ValueError('unexpected response')
        with self.assertRaises(SystemExit):
            self.run_fake()
        rows = [json.loads(line) for line in self.output.read_text().splitlines()]
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(not row['available'] and 'usage' not in row for row in rows))
        self.assertNotIn('unexpected response', self.output.read_text())

    def test_resume_binds_the_local_profile_without_emitting_it(self):
        def profile(alias, port):
            return direct['LocalBatch'](direct['LoopbackChat'](alias, port)).checkpoint_digest

        self.engine.checkpoint_digest = profile('simulated-a', 11111)
        self.run_fake(size=1)
        first = self.output.read_text().splitlines()[0] + '\n'
        self.assertNotIn('simulated-a', first)
        self.assertNotIn(self.engine.checkpoint_digest, first)
        self.output.write_text(first)
        self.engine.reset_mock()
        for changed in [profile('simulated-b', 11111), profile('simulated-a', 11112)]:
            self.engine.checkpoint_digest = changed
            with self.assertRaises(ValueError):
                self.run_fake(True, size=1)
            self.engine.infer.assert_not_called()
            self.assertEqual(self.output.read_text(), first)
        self.engine.checkpoint_digest = profile('simulated-a', 11111)
        self.run_fake(True, size=1)
        self.assertEqual(self.engine.infer.call_count, len(CASES))  # Warm-up and all but the first case.
        records = [json.loads(row) for row in self.output.read_text().splitlines()]
        self.assertEqual(len({r['binding'] for r in records}), 1)

    def test_bundle_binding_depends_on_contents_and_does_not_reveal_a_stable_id(self):
        with patch.dict(direct['local_engine'].__globals__, directory_digest=lambda folder: folder), \
                patch('qian_mlx.MlxLetters', side_effect=lambda _: Mock()):
            a = direct['local_engine']('a' * 64, 'a' * 64)
            b = direct['local_engine']('b' * 64, 'b' * 64)
        bind = direct['run_binding']
        recorded = bind(a, [])
        self.assertNotEqual(bind(a, []), recorded)
        self.assertEqual(bind(a, [{'binding': recorded}]), recorded)
        self.assertNotEqual(bind(b, [{'binding': recorded}]), recorded)

    def test_single_warms_up_once_only_after_validation_and_when_work_remains(self):
        self.run_fake(size=1)
        self.assertEqual(self.engine.infer.call_count, len(CASES) + 1)
        self.assertEqual(len(self.output.read_text().splitlines()), len(CASES))
        self.engine.reset_mock()
        self.run_fake(True, size=1)
        with self.assertRaises(FileExistsError):
            self.run_fake(size=1)
        with self.assertRaises(ValueError):
            self.run_fake(True, size=10)
        self.output.write_text('{}\n')
        with self.assertRaises(ValueError):
            self.run_fake(True, size=1)
        self.engine.infer.assert_not_called()

    def test_single_warmup_errors_are_sanitized_and_never_recorded(self):
        self.engine.infer.side_effect = RuntimeError('untrusted detail')
        with self.assertRaisesRegex(SystemExit, '^Warm-up failed$'):
            self.run_fake(size=1)
        self.assertEqual(self.output.read_text(), '')
        self.engine.infer.side_effect = lambda *_: ('not a vote', {})
        with self.assertRaisesRegex(SystemExit, '^Warm-up failed$'):
            self.run_fake(True, size=1)
        self.assertEqual(self.output.read_text(), '')
        self.assertEqual(self.engine.infer.call_count, 2)

    def test_usage_and_failed_batches_are_sanitized(self):
        self.engine.infer.side_effect = lambda _prompt, n: ('B' * n, {
            'prompt_tokens': 5, 'completion_tokens': n, 'extra': 'not-for-output',
        })
        with self.assertRaises(SystemExit):
            self.run_fake()
        self.assertNotIn('not-for-output', self.output.read_text())
        self.assertTrue(all(json.loads(line)['error'] == 'Unavailable'
                            for line in self.output.read_text().splitlines()))

    def test_resume_rejects_extra_fields_and_invalid_roles(self):
        self.run_fake()
        row = json.loads(self.output.read_text().splitlines()[0])
        row['unexpected'] = 'discard'
        self.output.write_text(json.dumps(row) + '\n')
        self.engine.reset_mock()
        with self.assertRaises(ValueError):
            self.run_fake(True)
        self.engine.infer.assert_not_called()
        with self.assertRaises(ValueError):
            list(plan(CASES, 10, 'unknown'))

    def test_paired_single_case_batches_and_grammar(self):
        local = direct['LoopbackChat']('test-vote', 11111)
        with patch.object(local, 'chat', return_value=('A', {})) as chat:
            direct['LocalBatch'](local).infer('example', 1)
            self.assertEqual(chat.call_args.args, ('example', 1, 'root ::= [ABCDEFGHIJKZ]'))
        requests = list(plan(CASES, 1, 'baseline'))
        self.assertEqual(len(requests), len(CASES))
        self.assertTrue(all(len(row['ids']) == 1 for row, _ in requests))

    def test_default_plan_does_not_load_or_call_models(self):
        with patch.dict(direct['main'].__globals__, inputs=lambda: CASES,
                        local_engine=Mock(side_effect=AssertionError('unexpected bundle')),
                        configured=Mock(side_effect=AssertionError('unexpected adapter'))), \
                patch('sys.argv', ['direct', '--model', 'baseline']):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                direct['main']()
            self.assertEqual(json.loads(out.getvalue())['batches'], 3)

    def test_index_requires_the_exact_manifest(self):
        root = self.output.parent
        (root / 'manifest.json').write_text('{}')
        (root / 'examples.npz').write_bytes(b'broken')
        with self.assertRaisesRegex(ValueError, 'Incompatible local index'):
            load_index(root)


if __name__ == '__main__':
    unittest.main()
