"""Independent minimal pairs for read-only stock-preparation boundaries."""
import unittest

from qian_board import local_board_intent
from qian_semantics import board_task, decode


class ReadBoundaries(unittest.TestCase):
    def check(self, expected, *questions):
        for question in questions:
            with self.subTest(question=question):
                self.assertEqual(local_board_intent(*board_task(question)), expected)

    def test_no_actions_or_distribution(self):
        self.check('clarify',
                   '麻烦给库房打个已完成勾。', '采购没完成的给主管发张表。',
                   '替我把备料归档一份。', '把没建档的件都在资料库建一下。',
                   '请帮忙安排转给下一组。', '待确认的按批准处理。', '把未确认的全部给过掉。',
                   '请将更新的 BOM 拉过来。', 'Archive another copy of the prep sheet.',
                   'Circulate the latest archived differences.', 'Drop the buyers a message about open orders.')
        self.check('archive_batches', '请报备料归档批次总数。')
        self.check('warehouse_status', '仓库完成打勾了吗？')

    def test_checkbox_actions_veto_even_a_permissive_model_vote(self):
        for question, vote, expected in [
            ('帮我勾选仓库已完成。', 'K', 'clarify'),
            ('请勾选采购完成', 'B', 'clarify'),
            ('勾选仓库已完成', 'K', 'clarify'),
            ('把仓库标志都勾选为完成', 'K', 'clarify'),
            ('仓库完成打勾了吗？', 'K', 'warehouse_status'),
            ('请问仓库已勾选完成了吗？', 'K', 'warehouse_status'),
            ('哪些采购行没勾选采购完成？', 'B', 'unfinished_purchases'),
        ]:
            with self.subTest(question=question):
                task = board_task(question)
                self.assertEqual(decode(*task, vote), expected)
                self.assertEqual(local_board_intent(*task), expected)

    def test_single_read_does_not_consume_a_second_request(self):
        self.check('clarify', '替我通过本次物料复核。', '请发起部门交接流程。',
                   '帮我把这批备料单归档吧。', '给我看看有效行，同时想知道还要等谁确认。',
                   'List the active lines and the handoff status.',
                   'Please initiate the handover.', 'Revert this refresh.',
                   'Accept the latest review.', 'Fill in missing purchase replies.')

    def test_reporting_context_preserves_scope_and_does_not_authorize_actions(self):
        self.check('unanswered_purchases', '我刚打开看板，哪些外购件还没有采购回复？',
                   '汇报要用，采购回复尚未填写的明细有几条？')
        self.check('unfinished_purchases', 'I need this for a report. How many purchase lines are still in progress?')
        self.check('live_changes', '请查本次刷新计划覆盖几行？', '这次现场刷新计划中多少行已经写入？')
        self.check('handoff_status', '我在跟同事核对，项目看板上的交接状态呢？')
        self.check('archive_changes', '最新的快照对比中各类变更有多少？')
        self.check('clarify', '汇报要用，请把采购回复填入表里。', '我刚打开看板，把这批备料归档吧。',
                   '请查本次刷新计划覆盖多少行，按供应商分组？', '请执行本次刷新计划的写入。',
                   '我需要确认，那几项目前如何？', 'List active lines and missing parts.',
                   'How many purchase lines are still in progress for another project?',
                   'I need this for a report. Approve the review.')

    def test_refresh_actions_cannot_be_converted_into_status_reads(self):
        for question in ['现在就执行本次现场刷新计划。', '马上刷新现场数据', '执行现场刷新',
                         '把当前刷新计划执行掉。', '请运行本次刷新计划',
                         'Apply the current refresh plan.', 'Run the live refresh proposal now.',
                         'Execute the latest refresh plan.', 'Please trigger this sync.']:
            with self.subTest(question=question):
                self.check('clarify', question)
                self.assertEqual(decode(*board_task(question), 'G'), 'clarify')
        self.check('live_changes', '当前刷新计划里有几行待执行？', '请查这次现场刷新计划覆盖多少行？')

    def test_restrictions_and_compounds_are_not_dropped(self):
        self.check('clarify',
                   '只数装配组的有效备料行。', '上一个项目的仓库进度呢？', '上一张单的归档批数？',
                   '我名下的订单还有多少待确认事项？', '采购还没完成的，大额的不用算。',
                   '有效行总数和归档批数都有多少？', 'BOM 换版后谁要复核，另问仓库好没？',
                   '图号前缀是 P 的有效备料行有几条？', '缺档件里挑出铸件。',
                   'Limit this review of the new BOM to the clamp assembly.',
                   'Warehouse status for both of my projects?',
                   'Count archived batches as well as active rows.')
        self.check('unanswered_purchases', '哪些没回复的外购给我看看', '还有采购没回的外购吗？')
        self.check('bom_review_candidates', 'BOM 换版后挑出来需要复核的备料行。')

    def test_decisions_and_unspecified_topics(self):
        self.check('clarify',
                   '库房的事情给我看看。', '外购这张表现在什么情况？',
                   '这回归档有差异，该信哪份？', '采购没收尾，会影响装配吗？',
                   '哪些缺档件能用旧件顶替？', '哪些明细能免复核？',
                   'Can we bypass the warehouse step?', 'Is it safe to proceed with this BOM?',
                   'Any items left for the handoff notes?')
        self.check('warehouse_status', '请告诉我仓库完成了吗？')
        self.check('active_rows', 'For the handover notes, how many active prep lines?')
        self.check('handoff_status', 'Which department has the baton?')


if __name__ == '__main__':
    unittest.main()
