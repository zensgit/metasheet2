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
        self.engine = Mock()
        self.engine.infer.side_effect = lambda _prompt, n: ('A' * n, {'prompt_tokens': 50, 'completion_tokens': n})

    def run_fake(self, resume=False):
        with patch.dict(capture.__globals__, inputs=lambda: CASES), contextlib.redirect_stdout(io.StringIO()):
            capture('qwen3', self.engine, self.output, resume)

    def test_prompts_are_paired_and_only_contain_questions(self):
        inputs = [list(plan(CASES, 10, model)) for model in ('495', 'qwen25', 'qwen3')]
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

    def test_index_requires_the_exact_manifest(self):
        root = self.output.parent
        (root / 'manifest.json').write_text('{}')
        (root / 'examples.npz').write_bytes(b'broken')
        with self.assertRaisesRegex(ValueError, 'Incompatible local index'):
            load_index(root)


if __name__ == '__main__':
    unittest.main()
