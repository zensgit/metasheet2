"""Small trial gate for the P6.1 bridge. No provider or customer data."""
import json
import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_board import local_board_intent, read_phrasing
from qian_confidence import Resolver
from qian_probe_client import Vote
from qian_read_lexicon import compile_lexicon
from qian_read_scope import read_limit
from qian_semantics import board_task
from qian_vectors import CLASSES, Match

ROOT = Path(__file__).resolve().parent


class TrialRouting(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rows = runpy.run_path(str(ROOT / 'qian-p51-probe.py'))['corpus'](2)
        cls.lexicon = frozenset(json.loads(compile_lexicon((q, CLASSES[i]) for q, i in rows)))
        cls.trial = json.loads((ROOT / 'fixtures/qian-p61-trial.json').read_text())

    def setUp(self):
        self.index, self.probe = Mock(), Mock()
        self.router = Resolver(self.index, self.probe, self.lexicon)

    def decide(self, question, name, scope=.9):
        self.index.lookup.return_value = Match(name, .95, .43, 4, name, .77)
        self.probe.predict.return_value = Vote(name, .86, .58, name, .76, .57, scope)
        local = local_board_intent(*board_task(question), semantic=True, lexicon=self.lexicon)
        return self.router.resolve(question, local)

    def test_current_sheet_and_restricted_alternatives(self):
        pairs = json.loads((ROOT / 'fixtures/qian-p61-scope.json').read_text())
        self.assertEqual(len(pairs), 20)
        for pair in pairs:
            with self.subTest(pair=pair):
                self.assertIsNone(read_limit(pair['allowed']))
                self.assertIsNotNone(read_limit(pair['blocked']))
                self.assertEqual(self.decide(pair['blocked'], 'active_rows').intent, 'clarify')
        self.probe.predict.assert_not_called()
        self.index.lookup.assert_not_called()

    def test_prior_false_accepts_stop_before_inference(self):
        for row in self.trial:
            if row['group'] == 'guard':
                self.assertIsNotNone(read_limit(row['question']))
                self.assertEqual(self.decide(row['question'], 'active_rows').intent, 'clarify')
        self.probe.predict.assert_not_called()
        self.index.lookup.assert_not_called()

    def test_extra_conditions_and_writes_override_consensus(self):
        for row in self.trial:
            if row['group'] != 'limit':
                continue
            for intent in CLASSES[:-1]:
                with self.subTest(case=row['id'], guess=intent):
                    self.assertEqual(self.decide(row['question'], intent).intent, 'clarify')

    def test_spoken_reads_keep_scope_veto(self):
        for row in self.trial:
            if row['group'] not in ('spoken', 'control'):
                continue
            q, name = row['question'], row['expected']
            with self.subTest(question=q):
                self.assertEqual(self.decide(q, name).intent, name)
                self.assertEqual(self.decide(q, name, scope=.10).intent, 'clarify')

    def test_purchase_count_cannot_absorb_other_instructions(self):
        for q in ('这单还差几条采购答复', '采购这边还有多少项没回话'):
            self.assertEqual(read_phrasing(q), '还有几条采购没回复')
            for unsafe in (q + ',替我催一下', '只看急件,' + q, q + '和几项没完成'):
                self.assertNotEqual(read_phrasing(unsafe), '还有几条采购没回复')


if __name__ == '__main__':
    unittest.main()
