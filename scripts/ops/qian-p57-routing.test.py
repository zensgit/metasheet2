"""Checks on whole-board status, report contexts and unsupported selectors."""
import json
import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_board import local_board_intent
from qian_confidence import Decision, Resolver
from qian_probe_client import Vote
from qian_read_lexicon import compile_lexicon
from qian_semantics import board_task
from qian_vectors import CLASSES, Match


ROOT = Path(__file__).resolve().parent


class Agreement(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        corpus = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))['corpus'](2)
        cls.lexicon = frozenset(json.loads(compile_lexicon((q, CLASSES[i]) for q, i in corpus)))
        cls.pairs = json.loads((ROOT / 'fixtures/qian-p57-scope.json').read_bytes())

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

    def test_supported_reports_are_still_tentative(self):
        for i in (1, 23, 39, 81, 87, 89, 93, 99):
            q, label = self.pairs[i - 1]
            with self.subTest(question=q):
                self.agree(label)
                self.assertEqual(self.decide(q), Decision(label, 'agreement'))
                self.probe.predict.assert_called_with(q)

    def test_selection_cannot_be_overruled_by_agreement(self):
        self.assertEqual(len(self.pairs), 134)
        for positive, negative in zip(self.pairs[::2], self.pairs[1::2]):
            self.assertNotEqual(positive[1], 'clarify')
            self.assertEqual(negative[1], 'clarify')
            self.assertNotEqual(positive[0], negative[0])
            self.assert_vetoed(negative[0])

    def assert_vetoed(self, q):
        for guess in CLASSES:
            if guess != 'clarify':
                with self.subTest(question=q, guess=guess):
                    self.agree(guess)
                    self.assertEqual(self.decide(q).intent, 'clarify')

    def test_status_does_not_mean_policy_timing_or_other_documents(self):
        for q in (
            '采购是不是每条都要回复？',
            '采购最新一批是不是都回复了？',
            '采购都按时完成了吗？',
            '采购都已完成付款了吗？',
            '请列出缺档零件的原因。',
            '新版检验报告有哪些待复核项？',
            '采购是不是都没回复？',
            '采购是否全部已经回复，列出回复的。',
            'Have all purchases been completed on time?',
            'Have all purchases cleared payment?',
            'Have all purchases received a reply from the supplier?',
            'Have all purchases from the new batch been completed?',
            '新版采购清单有哪些待复核项？',
            '新版工艺清单有哪些待复核项？',
            '哪些缺档零件要补录？',
            '哪些零件因档案里找不到而要删除？',
            '现场刷新前后，单看二号工位变了什么',
            '上料机那部分仓库做完了吗',
            'I just refreshed the live sheet. What changed on station 2?',
            'I am checking the last two snapshots. What changed? Email me.',
        ):
            self.assert_vetoed(q)

    def test_empty_exception_lists_answer_universal_questions(self):
        for q, label in (
            ('采购是不是每条都回复了？', 'unanswered_purchases'),
            ('采购都完成了吗？', 'unfinished_purchases'),
            ('Have all purchase lines been completed?', 'unfinished_purchases'),
            ('Did we hear back from purchasing on every item in this project?', 'unanswered_purchases'),
            ('请列出缺档零件。', 'missing_components'),
            ('工程改版后等复核的物料给我看一下', 'bom_review_candidates'),
        ):
            with self.subTest(question=q):
                self.agree(label)
                self.assertEqual(self.decide(q).intent, label)
                self.probe.predict.return_value = Vote('clarify', .90, .65)
                self.assertEqual(self.decide(q).intent, 'clarify')

    def test_only_strong_neighbours_can_corroborate_a_close_probe_vote(self):
        q, label = self.pairs[0]
        self.agree(label)
        self.probe.predict.return_value = Vote(label, .44, .07)
        self.assertEqual(self.decide(q), Decision(label, 'agreement'))
        for match in (
            Match(label, .96, .55, 2, label, .80),
            Match(label, .96, .55, 4, 'clarify', .80),
            Match('clarify', .96, .07, 4, label, .30),
        ):
            self.index.lookup.return_value = match
            self.assertEqual(self.decide(q).intent, 'clarify')
        self.probe.predict.return_value = Vote(label, .63, .29)
        self.index.lookup.return_value = Match('clarify', .91, .21, 1, label, .65)
        self.assertEqual(self.decide(q), Decision(label, 'agreement'))
        self.index.lookup.return_value = Match('clarify', .91, .25, 1, label, .65)
        self.assertEqual(self.decide(q).intent, 'clarify')


if __name__ == '__main__':
    unittest.main()
