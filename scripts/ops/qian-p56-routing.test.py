"""Checks on paired report contexts and unsupported selection arguments."""
import json
import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_board import ReadCandidate, local_board_intent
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
        cls.pairs = json.loads((ROOT / 'fixtures/qian-p56-context.json').read_bytes())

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

    def test_reports_require_their_own_subject_and_predicate(self):
        for i in (1, 9, 11, 29, 33, 39, 45, 51, 69, 73, 85):
            q, label = self.pairs[i-1]
            with self.subTest(question=q):
                self.agree(label)
                self.assertEqual(self.decide(q), Decision(label, 'agreement'))
                self.probe.predict.assert_called_with(q)

    def test_vetoes_still_apply_when_both_models_are_certain(self):
        self.assertEqual(len(self.pairs), 112)
        for i in range(0, len(self.pairs), 2):
            positive, label = self.pairs[i]
            negative, expected = self.pairs[i+1]
            self.assertNotEqual(label, 'clarify')
            self.assertEqual(expected, 'clarify')
            self.assertNotEqual(positive, negative)
            for guess in CLASSES:
                if guess == 'clarify':
                    continue
                with self.subTest(question=negative, guess=guess):
                    self.agree(guess)
                    self.assertEqual(self.decide(negative).intent, 'clarify')

    def test_tentative_label_needs_two_votes_and_never_switches(self):
        q, label = self.pairs[0]
        self.agree(label)
        candidate = local_board_intent(*board_task(q), semantic=True, lexicon=self.lexicon)
        self.assertEqual(candidate, ReadCandidate(label))
        for resolver in (Resolver(self.index), Resolver(self.index, self.probe)):
            self.assertEqual(resolver.resolve(q, candidate), Decision('clarify', 'boundary'))
        self.index.lookup.assert_not_called()
        for other in ('clarify', 'unfinished_purchases'):
            self.agree(other)
            self.assertEqual(self.decide(q).intent, 'clarify')
        self.agree(label)
        self.probe.predict.return_value = Vote(label, .41, .01)
        self.assertEqual(self.decide(q).intent, 'clarify')
        self.agree(label)
        self.index.lookup.return_value = Match('clarify', .96, .44, 4, label, .74)
        self.assertEqual(self.decide(q).intent, 'clarify')
        self.index.lookup.return_value = Match('clarify', .96, .07, 4, label, .30)
        self.assertEqual(self.decide(q), Decision(label, 'agreement'))

    def test_read_does_not_discard_an_argument_or_trailing_instruction(self):
        for label, question in (
            ('unanswered_purchases', '采购没回复的电气件有几项？'),
            ('unanswered_purchases', '采购没回复的有几项？责任人是谁？'),
            ('unanswered_purchases', '采购没回复的有几项？发我邮箱。'),
            ('unanswered_purchases', 'Which purchase lines have no reply? Please chase them.'),
            ('handoff_status', '哪个部门现在在交接采购合同？'),
            ('missing_components', '哪些部件缺少主档字段？'),
            ('missing_components', 'Which parts are missing a drawing number in the master records?'),
            ('missing_components', 'Which parts are missing master records since noon?'),
        ):
            with self.subTest(question=question):
                self.agree(label)
                self.assertEqual(self.decide(question).intent, 'clarify')

    def test_component_family_does_not_mean_the_whole_project(self):
        for q in ('给我看看机加工件里采购还没办完的是哪些', '这单机加工件还有哪些采购没完成？',
                  'Which purchases of machined parts are still unfinished?'):
            self.agree('unfinished_purchases')
            self.assertEqual(self.decide(q), Decision('clarify', 'boundary'))
        self.index.lookup.assert_not_called()


if __name__ == '__main__':
    unittest.main()
