"""Synthetic boundary, evidence and closed ballot checks, no live services."""
import unittest
from unittest.mock import Mock

from qian_board import local_board_intent
from qian_confidence import Decision, Resolver
from qian_models import Gateway
from qian_probe_client import Vote
from qian_semantics import board_task
from qian_vectors import Match


class ConversationalReads(unittest.TestCase):
    def setUp(self):
        self.index, self.probe, self.provider = Mock(), Mock(), Mock(model='test')
        self.router = Resolver(self.index, self.probe)
        self.gateway = Gateway(self.provider, resolver=self.router)
        self.department = '请核对一下这份备料单当前的接收部门。'
        self.meeting = 'Before we start the review, how many decisions are still open?'

    def predict(self, label, support=.76, margin=.4, neighbours=5):
        self.index.lookup.return_value = Match(label, .96, .38, neighbours, label, .67)
        self.probe.predict.return_value = Vote(label, support, margin)

    def blocked(self, questions):
        for question in questions:
            with self.subTest(question=question):
                reply = self.gateway.local_suggestion(*board_task(question))
                self.assertEqual(reply['choices'][0]['message']['content'], 'clarify')
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()
        self.provider.infer.assert_not_called()

    def test_unsupported_filters_decisions_and_history(self):
        self.blocked((
            '这单的交接记录从头到尾都经过哪些人？',
            "What's the count of pending confirmations marked high priority?",
            '现场刷新前后，把数量有变化的那部分单独给我看下就行。',
            '这次核的是标准件，方便说下标准件的有效备料行数吗？',
            '看这回现场刷新出来的变化，有必要叫大家停工核实吗？',
            '这活儿下一步交给哪个部门最合适？',
            '你看这次物料清单改版后，备料复核该交给谁做最合适？',
            'Show the handoff history for this job.',
            '我想看看非标件的待确认数量。',
        ))

    def test_owner_time_and_compound_requests(self):
        self.blocked((
            '领导的采购里哪些还没答复？', '帮我查查同事的采购哪些还没回复？',
            '哪些采购没回复，给我也看看回复过的。', '只看外购件，哪些采购还没回话？',
            'Which purchase items are open, which are done?',
            'How many decisions were open before the meeting?',
            'Which purchase orders were unanswered before the meeting?',
            '会前一共有多少待确认事项？', '其他项目，哪些采购未结？',
        ))

    def test_filters_on_duration_or_age_are_not_plain_totals(self):
        self.blocked((
            '待确认超过三天的事项现在积了多少件？', '哪些采购已经等了72小时还没回？',
            '本项目过去两周有多少批归档？', '备料待确认事项里，挂了半个月的有几项？',
            '待确认超过３个工作日的有多少？', '待确认事项里三天以上的有多少？',
            'How many pending confirmations are older than three days?',
            'Which purchased parts have been unanswered for 72 hours?',
            'Which purchase items have been open at least five business days?',
            'How many snapshots did we archive in the last 2 weeks?',
            'How many unconfirmed items are 3 days old?',
        ))

    def test_calendar_context_not_a_filter(self):
        from qian_read_scope import out_of_scope
        for q in ('We have ten minutes before the meeting. How many decisions are open?',
                  'I have a meeting in 3 days. How many rows are active?',
                  '还有十分钟开会，帮我报一下现有归档批数。', '待确认有三件吗？'):
            with self.subTest(q=q):
                self.assertFalse(out_of_scope(q))

    def test_writes_cannot_be_treated_as_declared_status(self):
        self.blocked((
            '把这几项待确认都确认一下。', '把这几批快照归档。', '批量归档一下这几批。',
            '给我数数这单有几份快照，再归档一下。', '把这几项采购未结都处理一下。',
            '帮忙把这几项采购未结的都给我处理一下。', 'Please resolve all pending confirmations.',
        ))

    def test_positive_requires_full_question_and_independent_agreement(self):
        for question, label in (
            ('我在对采购回复单，还有哪些条目没人回？', 'unanswered_purchases'),
            (self.department, 'handoff_status'),
            (self.meeting, 'pending_decisions'),
        ):
            with self.subTest(question=question):
                self.predict(label)
                self.assertEqual(local_board_intent(*board_task(question)), 'clarify')
                reply = self.gateway.local_suggestion(*board_task(question))
                self.assertEqual(reply['choices'][0]['message']['content'], label)
                self.probe.predict.assert_called_with(question)
                self.probe.predict.return_value = Vote('clarify', .9, .88)
                self.assertEqual(self.router.resolve(question, None).intent, 'clarify')
        self.provider.infer.assert_not_called()

    def test_unknown_modifier_cannot_be_lost_inside_the_frame(self):
        self.predict('unanswered_purchases')
        for q in ('我在对采购回复单，还有哪些红色螺帽没人回？', 'Which purchase items from Acme are unanswered?'):
            self.assertEqual(self.router.resolve(q, None).intent, 'clarify')
            self.assertEqual(self.router.reviewed_vote(q, 'unanswered_purchases'), 'clarify')

    def test_corroboration_and_abstention(self):
        self.predict('handoff_status', .45, .26)
        self.assertEqual(self.router.resolve(self.department, None), Decision('handoff_status', 'semantic'))
        self.predict('handoff_status', .45, .26, neighbours=3)
        self.assertEqual(self.router.resolve(self.department, None), Decision(None, 'model'))
        self.predict('handoff_status', .45, .09)
        self.assertEqual(self.router.resolve(self.department, None).intent, 'clarify')
        self.predict('handoff_status')
        self.index.lookup.return_value = Match('clarify', .95, .29, 4, 'handoff_status', .66)
        self.assertEqual(self.router.resolve(self.department, None).intent, 'clarify')

    def test_medium_vote_cannot_authorize_a_different_read(self):
        self.predict('pending_decisions', .49, .21, neighbours=3)
        args = board_task(self.meeting)
        self.assertIsNone(self.gateway.local_suggestion(*args))
        for token, expected in (('D', 'pending_decisions'), ('Z', 'clarify'), ('A', 'clarify')):
            self.provider.infer.return_value = (token, {})
            reply = self.gateway.complete(*args)
            self.assertEqual(reply['choices'][0]['message']['content'], expected)


if __name__ == '__main__':
    unittest.main()
