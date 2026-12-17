"""Checks on read requirements, independent limits and the closed provider ballot."""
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
from qian_semantics import board_task
from qian_vectors import CLASSES, Match


ROOT = Path(__file__).resolve().parent


class Agreement(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        corpus = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))['corpus'](2)
        cls.lexicon = frozenset(json.loads(compile_lexicon((q, CLASSES[i]) for q, i in corpus)))
        cls.pairs = json.loads((ROOT / 'fixtures/qian-p59-scope.json').read_bytes())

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

    def test_selectors_cannot_be_removed_by_either_encoder(self):
        self.assertEqual(len(self.pairs), 100)
        for positive, negative in zip(self.pairs[::2], self.pairs[1::2]):
            self.assertNotEqual(positive[1], 'clarify')
            self.assertEqual(negative[1], 'clarify')
            self.assertNotEqual(positive[0], negative[0])
            self.assert_vetoed(negative[0])

    def test_limit_detection_precedes_inference_and_applies_at_decode(self):
        for kind, q in (
            ('identifier', '这单还有多少采购未完项，限请购单 QG-817？'),
            ('condition', 'How many archive batches are under my account?'),
            ('family', '看下这一单紧固件的备料有效行数。'),
            ('family', '新版 BOM 待复核的，里面有哪些外购件？'),
            ('board', '上个单子备料有效的有几条来着？'),
            ('decision', '仓库这个完成状态你觉得能认可吗？帮我拿个准主意。'),
            ('action', '把没买完的采购尾项全部办结，报一下数量。'),
        ):
            with self.subTest(question=q):
                self.assertEqual(read_limit(q), kind)
                self.assert_vetoed(q)
                self.assertEqual(self.router.reviewed_vote(q, 'unfinished_purchases'), 'clarify')
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()

    def test_an_unrelated_count_or_a_second_request_is_not_a_read(self):
        for q in (
            '给我数下需要工程部确认的待确认事项。',
            '设计在等我回话，物料清单修订后还有哪些行要设计部门复查？',
            '哪些零件没有主档却能取到数据？',
            '查下交接这一步在哪，再把最近两批归档差异列下',
            'How many parts are in the archive?',
            'How many active rows on the current sheet still need review?',
            'Which purchases still need a reply? Reply to the team.',
            'How many purchases are left to finish? Which department now?',
        ):
            self.assert_vetoed(q)

    def test_a_master_gap_requires_parts_and_retrieval_evidence(self):
        for i in (5, 13, 19, 21, 27, 59, 83):
            q, label = self.pairs[i - 1]
            with self.subTest(question=q):
                self.agree(label)
                self.assertEqual(self.decide(q), Decision(label, 'agreement'))
                self.probe.predict.assert_called_with(q)

    def test_weak_abstention_and_moderate_votes_require_the_original_label(self):
        provider = Mock(model='synthetic')
        gateway = Gateway(provider, resolver=self.router)
        for q, label, token, top, vote in (
            ('Do we have a total for the issues still awaiting a decision on this job?',
             'pending_decisions', 'D', 'clarify', (.46, .24)),
            ('BOM 改完又得核哪些料？', 'bom_review_candidates', 'F', 'bom_review_candidates', (.36, .11)),
        ):
            with self.subTest(question=q):
                self.index.lookup.return_value = Match(top, .95, .08, 4, label, .53)
                self.probe.predict.return_value = Vote(label, *vote)
                self.assertEqual(self.decide(q), Decision(None, 'model'))
                for key, expected in ((token, label), ('I', 'clarify'), ('Z', 'clarify')):
                    provider.infer.return_value = key, {}
                    reply = gateway.complete(*board_task(q))
                    self.assertEqual(reply['choices'][0]['message']['content'], expected)
                for veto in ('clarify', 'warehouse_status'):
                    self.index.lookup.return_value = Match(veto, .97, .44, 4, label, .80)
                    self.assertEqual(self.decide(q).intent, 'clarify')


if __name__ == '__main__':
    unittest.main()
