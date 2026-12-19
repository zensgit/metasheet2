"""Whole-board reads with local doubles and generated training vocabulary."""
import io
import runpy
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

from qian_board import ReadCandidate, TopicHint, local_board_intent
from qian_confidence import Decision, Resolver
from qian_models import Gateway
from qian_probe_client import Vote, _vote
from qian_read_lexicon import compile_lexicon, read_lexicon
from qian_semantics import board_task, decode
from qian_vectors import Match


class BoardRead(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.lexicon = read_lexicon()

    def setUp(self):
        self.index, self.probe, self.provider = Mock(), Mock(), Mock(model='offline')
        self.router = Resolver(self.index, self.probe, self.lexicon)
        self.gateway = Gateway(self.provider, resolver=self.router)

    def agree(self, label):
        self.index.lookup.return_value = Match(label, .95, .44, 4, label, .8)
        self.probe.predict.return_value = Vote(label, .70, .45, label, .90, .80, .95)

    def answer(self, question):
        result = self.gateway.local_suggestion(*board_task(question))
        return result['choices'][0]['message']['content']

    def test_whole_reads_keep_their_original_meaning(self):
        for question, label in [
            ('请查一下这单采购尚未收尾的笔数是多少？', 'unfinished_purchases'),
            ('当前备料表中采购尚未回应的项数是多少？', 'unanswered_purchases'),
            ('我在写交接记录，仓库做完了吗？', 'warehouse_status'),
            ('最近两份快照有什么变化？', 'archive_changes'),
            ('当前现场刷新计划有几行待执行？', 'live_changes'),
            ('For our standup, how many decisions are pending?', 'pending_decisions'),
        ]:
            with self.subTest(question=question):
                self.agree(label)
                self.assertEqual(local_board_intent(*board_task(question)), label)
                self.assertEqual(self.answer(question), label)
                self.probe.predict.assert_called_with(question)

    def test_restrictions_survive_reports_and_unanimous_votes(self):
        for question, key in [
            ('整个工厂有多少行有效备料？', 'C'),
            ('上一张备料单有多少项未完成的采购？', 'B'),
            ('多少行有效备料，排除有替代料的行？', 'C'),
            ('采购未完成的有几项，顺便把它们标成完成。', 'B'),
            ('请把最新快照还原', 'E'),
            ('请先告诉我待确认的有几项，然后再刷新现场数据。', 'D'),
            ('How many decisions are pending and then refresh the board?', 'D'),
            ('How many prep rows are active on the board in the adjacent tab?', 'C'),
            ('For our standup, how many decisions are pending in the previous board?', 'D'),
            ('How many purchases are unfinished excluding approved records?', 'B'),
        ]:
            with self.subTest(question=question):
                task = board_task(question)
                label = task[0][key]
                self.agree(label)
                self.assertEqual(self.answer(question), 'clarify')
                self.assertEqual(decode(*task, key), 'clarify')
                self.assertEqual(self.router.reviewed_vote(question, label), 'clarify')
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()
        self.provider.infer.assert_not_called()

    def test_no_substitution_between_purchase_lists(self):
        question = '这张单子，采购还没回复的一共有多少条？'
        self.agree('unanswered_purchases')
        self.assertEqual(self.answer(question), 'unanswered_purchases')
        self.agree('unfinished_purchases')
        self.assertEqual(self.answer(question), 'clarify')
        self.assertEqual(self.router.reviewed_vote(question, 'unfinished_purchases'), 'clarify')

    def test_scope_veto_and_cross_checks_for_a_partial_read(self):
        question, label = '现在交接到哪个部门？', 'handoff_status'
        self.agree(label)
        hint = TopicHint(label)
        self.assertEqual(self.router.resolve(question, hint), Decision(label, 'split'))
        vote = self.probe.predict.return_value
        for field in ('support', 'margin', 'scope', 'strength', 'gap'):
            self.probe.predict.return_value = replace(vote, **{field: .01})
            self.assertEqual(self.router.resolve(question, hint).intent, 'clarify')
        self.probe.predict.return_value = replace(vote, scope=.05)
        self.assertEqual(self.answer(question), 'clarify')
        self.probe.predict.return_value = replace(vote, topic='warehouse_status')
        self.assertEqual(self.router.resolve(question, hint).intent, 'clarify')
        self.probe.predict.return_value = Vote(label, .95, .8)
        self.assertEqual(self.router.resolve(question, hint).intent, 'clarify')
        self.assertEqual(self.router.resolve(question, ReadCandidate(label)).intent, label)
        self.assertEqual(self.router.resolve(question, ReadCandidate('warehouse_status')).intent, 'clarify')

    def test_vocabulary_counts_distinct_questions_not_repeated_terms(self):
        examples = [('Item item item', 'active_rows'), ('first row', 'active_rows'),
                    ('second row', 'active_rows'), ('third row', 'active_rows')]
        self.assertEqual(compile_lexicon(examples), {'row'})
        vetoes = [('row ' + str(i), 'clarify') for i in range(3)]
        self.assertFalse(compile_lexicon(examples + vetoes))

    def test_extended_vote_requires_all_fields_and_finite_scores(self):
        base = [4, 'active_rows', .6, .4]
        for extra in [['clarify', .8, .2, .9], ['active_rows', .8, .2], ['active_rows', .8, -.2, .9],
                      ['active_rows', True, .2, .9], ['active_rows', .8, .2, float('nan')]]:
            with self.assertRaises(ValueError):
                _vote(base + extra, 4)

    def test_inference_failure_returns_service_unavailable_before_provider_call(self):
        handler = runpy.run_path(str(Path(__file__).with_name('qian-local-adapter.py')))['Handler']
        request = Mock(path='/v1/chat/completions', rfile=io.BytesIO(b'{}'), headers={'Content-Length': '2'})
        request.server.gateway = self.gateway
        self.index.lookup.side_effect = OSError('internal detail')
        with patch.dict(handler.do_POST.__globals__, validated_prompt=lambda *_: board_task('现在交接到哪个部门？')):
            handler.do_POST(request)
        request.respond.assert_called_once_with(503, {'error': 'Classifier unavailable'})
        self.provider.infer.assert_not_called()
        self.assertEqual(self.gateway.failures, 0)


if __name__ == '__main__':
    unittest.main()
