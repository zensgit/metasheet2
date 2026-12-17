"""P5.4 second opinions cannot turn arbitrary clarification into a read."""
import json
import unittest
from unittest.mock import Mock

from qian_confidence import Decision, Resolver
from qian_models import Gateway, compact_495_prompt, model_letters
from qian_probe_client import Vote
from qian_semantics import board_task
from qian_vectors import Match


class SecondOpinion(unittest.TestCase):
    def setUp(self):
        self.index = Mock()
        self.probe = Mock()
        self.engine = Mock(model='synthetic')
        self.router = Resolver(self.index, self.probe, frozenset({'这次'}))
        self.gateway = Gateway(self.engine, resolver=self.router)
        self.label = 'unanswered_purchases'
        self.q = '采购还没回复的明细有哪些？'
        self.probe.predict.return_value = Vote(self.label, .71, .38)
        self.index.lookup.return_value = Match('clarify', .94, .08, 2, self.label, .42)

    def test_compact_prompt_keeps_the_whole_question_and_an_abstention(self):
        for q in (self.q, '现场刷新时哪些零件没有主档？', '仓库这边结束了吗？'):
            task = board_task(q)
            prompt = compact_495_prompt(*task)
            self.assertTrue(prompt.endswith(json.dumps(q, ensure_ascii=False)))
            self.assertIn('只答字母', prompt)
            for key in model_letters(*task):
                self.assertIn(key, prompt)
            self.assertIn('Z', prompt)

    def test_a_weak_abstention_needs_a_real_vote_and_only_one_read_can_win(self):
        self.assertEqual(self.router.resolve(self.q, None), Decision(None, 'model'))
        for key, expected in [('Z', 'clarify'), ('B', 'clarify'), ('A', self.label)]:
            self.engine.infer.return_value = (key, {})
            answer = self.gateway.complete(*board_task(self.q))
            self.assertEqual(answer['choices'][0]['message']['content'], expected)

    def test_model_can_review_an_uncertain_neighbourhood_but_not_a_veto(self):
        for nearest, similarity, margin, support, expected in (
            ('clarify', .96, .03, .40, None),
            ('clarify', .96, .22, .42, 'clarify'),
            (self.label, .96, .50, .78, 'clarify'),
            (self.label, .88, .12, .42, 'clarify'),
            ('unfinished_purchases', .97, .01, .38, 'clarify'),
        ):
            self.index.lookup.return_value = Match('clarify', similarity, margin, 2, nearest, support)
            with self.subTest(nearest=nearest, margin=margin):
                self.assertEqual(self.router.resolve(self.q, None).intent, expected)
        self.index.lookup.return_value = Match('clarify', .94, .08, 2, self.label, .42)
        for vote in (Vote(self.label, .65, .06), Vote(self.label, .32, .2), Vote('clarify', .9, .72)):
            self.probe.predict.return_value = vote
            self.assertEqual(self.router.resolve(self.q, None).intent, 'clarify')

    def test_unknown_arguments_and_other_projects_cannot_open_a_vote(self):
        for q in (
            '只看轴套，采购还没回复的明细有哪些？',
            '另一个项目采购还没回复的明细有哪些？',
            '采购还没回复的明细有哪些，另列仓库进度？',
            '采购还没回复的明细有哪些？再催一遍。',
            'Which purchase items from Thistle have no reply?',
        ):
            with self.subTest(question=q):
                self.assertEqual(self.router.resolve(q, None).intent, 'clarify')
                self.assertEqual(self.router.reviewed_vote(q, self.label), 'clarify')

    def test_a_classification_failure_never_leads_to_a_provider_request(self):
        self.probe.predict.side_effect = RuntimeError()
        self.assertEqual(self.router.resolve(self.q, None), Decision('clarify', 'probe_error'))
        self.engine.infer.assert_not_called()

    def test_restrictions_inside_reporting_questions(self):
        for q in (
            '交班时帮我捋一下，仓库昨夜下班之前完成了吗？',
            '仓库小林手头的都做完了吧？',
            '交班前我核个数，有效明细一共几条？也要百分比。',
            'Before the huddle, give me the warehouse completion rate.',
        ):
            with self.subTest(question=q):
                result = self.gateway.local_suggestion(*board_task(q))
                self.assertEqual(result['choices'][0]['message']['content'], 'clarify')
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()

    def test_report_frames_cannot_erase_a_second_operation(self):
        for q in (
            '麻烦把这几批快照存进档案？',
            '帮我把已完成的几批快照存进档案。',
            '项目负责人在等结果，帮忙把未确认的都确认一下。',
            '夜班得接着跟，限定采购二组，还没答复的有哪几行？',
            '项目会上要讲进度，把备料单移交给装配部。',
            'Before I brief the team, please archive these pending rows.',
        ):
            with self.subTest(question=q):
                reply = self.gateway.local_suggestion(*board_task(q))
                self.assertEqual(reply['choices'][0]['message']['content'], 'clarify')
        self.engine.infer.assert_not_called()


if __name__ == '__main__':
    unittest.main()
