"""Checks on purchase totals, record gaps, reporting frames and confidence gates."""
import json
import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_board import local_board_intent
from qian_confidence import Decision, Resolver
from qian_probe_client import Vote
from qian_read_lexicon import compile_lexicon
from qian_read_scope import out_of_scope
from qian_semantics import board_task
from qian_vectors import CLASSES, Match


ROOT = Path(__file__).resolve().parent


class Agreement(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        corpus = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))['corpus'](2)
        cls.lexicon = frozenset(json.loads(compile_lexicon((q, CLASSES[i]) for q, i in corpus)))
        cls.pairs = json.loads((ROOT / 'fixtures/qian-p58-scope.json').read_bytes())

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
        self.assertEqual(len(self.pairs), 96)
        for positive, negative in zip(self.pairs[::2], self.pairs[1::2]):
            self.assertNotEqual(positive[1], 'clarify')
            self.assertEqual(negative[1], 'clarify')
            self.assertNotEqual(positive[0], negative[0])
            self.assert_vetoed(negative[0])

    def test_manual_review_is_not_a_person_and_urgency_can_be_a_filter(self):
        q = '帮忙看看因 BOM 换版需要人工复核的记录。'
        self.agree('bom_review_candidates')
        self.assertEqual(self.decide(q).intent, 'bom_review_candidates')
        self.assert_vetoed(q.replace('人工', '李工'))
        self.assert_vetoed('待确认的事里标了紧急的有几条？')
        self.assertFalse(out_of_scope('紧急问一下，待确认事项还有几条？'))

    def test_reject_counts_of_other_objects_and_events(self):
        for q in (
            '有效订单有几条？',
            '有效物料主档有多少条？',
            '取数成功但主档缺失的有几个零件？',
            '采购尾巴还剩几项没验收？',
            '采购尾巴还有几笔没有发货？',
            'How many inspections does purchasing have left to complete?',
            'How many hours does the buying team have left to finish?',
            '咱们仓库备好没，采购那边还剩几项没完？',
            'How many valid entries are there in the meeting log?',
            '有几次取数是因为零件主档缺失失败的？',
            '看下这单轴承的采购未答复数量',
            '采购未完成数量，顺便替我催一下。',
        ):
            self.assert_vetoed(q)

    def test_only_a_whole_board_total_can_be_rephrased(self):
        for q, label in (
            ('采购未答复数量查一下', 'unanswered_purchases'),
            ('看下备料里采购尚未完成的数量', 'unfinished_purchases'),
            ('采购这边没完结的数量查得到吗？', 'unfinished_purchases'),
            ('这趟抓数据，有几个零件查不到主档没取成？', 'missing_components'),
            ("I'm filling in the handover log. What's the archive batch count?", 'archive_batches'),
            ('给我这次取数报缺主档的零件列表。', 'missing_components'),
            ('麻烦数下备料这边待确认的事。', 'pending_decisions'),
        ):
            with self.subTest(question=q):
                self.agree(label)
                self.assertEqual(self.decide(q).intent, label)
                self.probe.predict.assert_called_with(q)

    def test_never_reduce_both_thresholds_or_override_a_veto(self):
        label = 'missing_components'
        q = '给我这次取数报缺主档的零件列表。'
        self.agree(label)
        self.probe.predict.return_value = Vote(label, .37, .18)
        self.assertEqual(self.decide(q), Decision(label, 'agreement'))
        for match in (
            Match(label, .94, .35, 2, label, .81),
            Match(label, .89, .35, 5, label, .81),
            Match('clarify', .96, .05, 4, label, .35),
            Match('live_changes', .96, .55, 5, label, .87),
        ):
            self.index.lookup.return_value = match
            self.assertEqual(self.decide(q).intent, 'clarify')
        self.agree(label)
        for vote in (Vote(label, .37, .09), Vote(label, .34, .30), Vote('live_changes', .99, .83)):
            self.probe.predict.return_value = vote
            self.assertEqual(self.decide(q).intent, 'clarify')


if __name__ == '__main__':
    unittest.main()
