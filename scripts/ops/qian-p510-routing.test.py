"""Purchase exceptions and missing master records on the current board."""
import json
import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_board import local_board_intent
from qian_confidence import Decision, Resolver
from qian_probe_client import Vote
from qian_read_lexicon import compile_lexicon
from qian_models import Gateway
from qian_read_scope import read_limit
from qian_semantics import BOARD_LABELS, board_task
from qian_vectors import CLASSES, Match


ROOT = Path(__file__).resolve().parent


class ExceptionReads(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        corpus = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))['corpus'](2)
        cls.lexicon = frozenset(json.loads(compile_lexicon((q, CLASSES[i]) for q, i in corpus)))
        cls.pairs = json.loads((ROOT / 'fixtures/qian-p510-scope.json').read_bytes())

    def setUp(self):
        self.index = Mock()
        self.probe = Mock()
        self.router = Resolver(self.index, self.probe, self.lexicon)

    def agree(self, label):
        self.index.lookup.return_value = Match(label, .96, .55, 4, label, .80)
        self.probe.predict.return_value = Vote(label, .85, .60)

    def decide(self, q):
        local = local_board_intent(*board_task(q), semantic=True, lexicon=self.lexicon)
        return self.router.resolve(q, local)

    def assert_vetoed(self, q):
        for label in CLASSES:
            if label != 'clarify':
                with self.subTest(question=q, guess=label):
                    self.agree(label)
                    self.assertEqual(self.decide(q).intent, 'clarify')

    def test_paired_queries_require_the_entire_board(self):
        provider = Mock(model='synthetic')
        gateway = Gateway(provider, resolver=self.router)
        self.assertEqual(len(self.pairs), 72)
        for (q, label), (restricted, blocked) in zip(self.pairs[::2], self.pairs[1::2]):
            with self.subTest(question=q):
                self.assertEqual(blocked, 'clarify')
                self.agree(label)
                token = next(key for key, name in BOARD_LABELS.items() if name == label)
                provider.infer.return_value = token, {}
                task = board_task(q)
                reply = gateway.local_suggestion(*task) or gateway.complete(*task)
                self.assertEqual(reply['choices'][0]['message']['content'], label)
                self.assert_vetoed(restricted)

    def test_preserve_subassembly_material_and_change_filters(self):
        for reason, q in (
            ('condition', '传动部分备料有效行多少条'),
            ('family', '物料清单改版后需要复核的塑料件有哪些？'),
            ('condition', '现场数据刚刷过，只调出状态有变化的行。'),
            ('condition', 'How many active rows are there in the transmission unit?'),
            ('family', 'Which plastic parts need review since the BOM revision?'),
            ('condition', 'What changed on the live sheet for rows whose status changed?'),
        ):
            with self.subTest(question=q):
                self.assertEqual(read_limit(q), reason)
                self.assert_vetoed(q)
                self.assertEqual(self.router.reviewed_vote(q, 'active_rows'), 'clarify')
        self.probe.predict.assert_not_called()
        self.index.lookup.assert_not_called()

    def test_meeting_subjects_and_lookup_failures(self):
        for q, label in (
            ('我要跟采购碰个头，现在等他们回复的行有多少？', 'unanswered_purchases'),
            ('采购的活现在还剩几项', 'unfinished_purchases'),
            ('这单有零件没建档导致取数出错吗', 'missing_components'),
            ('哪些零件没进主档，结果数据就没能拉下来？', 'missing_components'),
            ('How many items on the purchasing list aren’t done yet?', 'unfinished_purchases'),
            ('Which part numbers could not be fetched due to missing master data?', 'missing_components'),
        ):
            with self.subTest(question=q):
                self.agree(label)
                self.assertEqual(self.decide(q).intent, label)
                self.probe.predict.assert_called_with(q)

    def test_model_review_never_substitutes_the_other_purchase_list(self):
        q = '这单采购还没回的都是什么料？'
        label, other = 'unanswered_purchases', 'unfinished_purchases'
        provider = Mock(model='synthetic')
        gateway = Gateway(provider, resolver=self.router)
        self.probe.predict.return_value = Vote(label, .56, .26)
        self.index.lookup.return_value = Match('clarify', .95, .14, 1, label, .47)
        self.assertEqual(self.decide(q), Decision(None, 'model'))
        for token, expected in [('A', label), ('B', 'clarify'), ('Z', 'clarify')]:
            provider.infer.return_value = token, {}
            response = gateway.complete(*board_task(q))
            self.assertEqual(response['choices'][0]['message']['content'], expected)
        for veto in (Match('clarify', .95, .14, 1, other, .47),
                     Match('clarify', .95, .31, 4, label, .72),
                     Match(other, .96, .10, 4, other, .50),
                     Match('clarify', .95, .14, 1, 'live_changes', .47)):
            self.index.lookup.return_value = veto
            self.assertEqual(self.decide(q).intent, 'clarify')


if __name__ == '__main__':
    unittest.main()
