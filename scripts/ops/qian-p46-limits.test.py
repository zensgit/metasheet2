"""Independent minimal pairs for read-only stock-preparation boundaries."""
import unittest

from qian_board import local_board_intent
from qian_semantics import board_task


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
