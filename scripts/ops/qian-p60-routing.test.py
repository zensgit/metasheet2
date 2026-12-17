"""Independent topic/scope evidence may only restore an unfiltered single read."""
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_board import TopicHint, local_board_intent
from qian_confidence import Decision, Resolver
from qian_probe_client import Vote, _vote
from qian_read_lexicon import compile_lexicon
from qian_read_scope import read_limit
from qian_semantics import board_task
from qian_vectors import CLASSES, Match

ROOT = Path(__file__).resolve().parent


class Reference(unittest.TestCase):
    def test_only_past_synthetic_data_is_in_the_fit(self):
        fit = runpy.run_path(str(ROOT / 'qian-p60-fit.py'))
        self.assertEqual([len(batch) for batch in fit['batches']()], [500] * 8 + [96, 100, 72])
        self.assertTrue(all(name.startswith('p5') for name in fit['SOURCES']))
        self.assertEqual(len(fit['PROBE']['corpus'](2)), 3100)

    def test_extended_frames_are_atomic_and_finite(self):
        frame = [91, 'pending_decisions', .60, .23, 'pending_decisions', .76, .55, .83]
        self.assertEqual(_vote(frame, 91), Vote(*frame[1:]))
        self.assertIsNone(_vote(frame[:4], 91).topic)
        for size in (5, 6, 7, 9):
            with self.assertRaises(ValueError):
                _vote((frame + [0])[:size], 91)
        for i, value in ((0, 90), (4, 'clarify'), (4, 'other'), (5, False), (6, -.1),
                         (5, float('nan')), (7, float('inf')), (7, '1')):
            bad = frame.copy()
            bad[i] = value
            with self.assertRaises(ValueError):
                _vote(bad, 91)

    def test_corrupt_read_weights_fail_before_loading(self):
        probe = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            self.assertIsNone(probe['read_heads'](folder / 'absent'))
            (folder / 'heads.npy').write_bytes(b'invalid')
            with self.assertRaisesRegex(ValueError, 'weights mismatch'):
                probe['read_heads'](folder)


class SplitRead(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rows = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))['corpus'](2)
        cls.lexicon = frozenset(json.loads(compile_lexicon((q, CLASSES[i]) for q, i in rows)))

    def setUp(self):
        self.index, self.probe = Mock(), Mock()
        self.router = Resolver(self.index, self.probe, self.lexicon)

    def support(self, label, scope=.92, topic=None):
        self.index.lookup.return_value = Match(label, .96, .50, 4, label, .80)
        self.probe.predict.return_value = Vote(label, .84, .60, topic or label, .85, .62, scope)

    def decide(self, q):
        local = local_board_intent(*board_task(q), semantic=True, lexicon=self.lexicon)
        return self.router.resolve(q, local)

    def test_scope_and_topic_must_both_pass(self):
        for q, label in (
            ('取数据的时候提示主档没这个零件，能找出是哪几件吗', 'missing_components'),
            ('还有几件事得有人点头才算定了？', 'pending_decisions'),
            ('Can you tell me how far this order has got through the handoff?', 'handoff_status'),
        ):
            with self.subTest(question=q):
                self.support(label)
                self.assertEqual(self.decide(q), Decision(label, 'split'))
                self.probe.predict.assert_called_with(q)
                self.support(label, scope=.55)
                self.assertEqual(self.decide(q).intent, 'clarify')
                self.support(label, topic='warehouse_status')
                self.assertEqual(self.decide(q).intent, 'clarify')
                self.support(label)
                self.index.lookup.return_value = Match('active_rows', .97, .68, 5, label, .91)
                self.assertEqual(self.decide(q).intent, 'clarify')
                self.support(label)
                self.probe.predict.return_value = Vote(label, .88, .64)
                self.assertEqual(self.decide(q).intent, 'clarify')
                self.assertEqual(self.router.resolve(q, 'clarify').intent, 'clarify')
        self.assertEqual(Resolver(self.index).resolve('?', TopicHint('active_rows')).intent, 'clarify')

    def test_comparison_context_is_distinct_from_a_window(self):
        self.assertIsNotNone(read_limit('How many times was this job archived since we started our shift?'))
        self.assertIsNotNone(read_limit('How many decisions were added since we took over?'))
        self.assertIsNotNone(read_limit('How many active lines are left since we started this job last month?'))

    def test_low_scope_overrides_a_known_read(self):
        self.support('active_rows', scope=.10)
        self.assertEqual(self.decide('当前备料有效行有多少条？'), Decision('clarify', 'scope'))

    def test_prior_false_accepts_stop_before_classification(self):
        for q in ('交班前我得看下机架上的零件有多少还没采购完成。', '整个公司现在待拍板的备料事项总计有多少啊',
                  'Which items are unfinished for the entire company?'):
            self.assertIsNotNone(read_limit(q))
            self.assertEqual(self.decide(q).intent, 'clarify')
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()

    def test_each_negative_survives_unanimous_classifiers(self):
        pairs = json.loads((ROOT / 'fixtures/qian-p60-scope.json').read_bytes())
        self.assertEqual(len(pairs), 88)
        self.assertEqual({y for _, y in pairs[::2]}, set(CLASSES) - {'clarify'})
        for (positive, expected), (q, label) in zip(pairs[::2], pairs[1::2]):
            self.assertEqual(label, 'clarify')
            self.assertNotEqual(q, positive)
            self.support(expected)
            result = self.decide(positive)
            if result.source == 'model':
                self.assertEqual(self.router.reviewed_vote(positive, expected), expected)
            else:
                self.assertEqual(result.intent, expected, positive)
            for guess in CLASSES[:-1]:
                with self.subTest(question=q, guess=guess):
                    self.support(guess)
                    self.assertEqual(self.decide(q).intent, 'clarify')


if __name__ == '__main__':
    unittest.main()
