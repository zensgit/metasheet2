"""Tests written independently of the sealed P4.4 evaluation packet."""
import unittest
from unittest.mock import Mock

from qian_models import Gateway
from qian_semantics import board_task


def suggest(question):
    provider = Mock(model='fake')
    response = Gateway(provider).local_suggestion(*board_task(question))
    provider.infer.assert_not_called()
    if response:
        assert not any(response['usage'].values())
        return response['choices'][0]['message']['content']


class Concepts(unittest.TestCase):
    def test_unseen_combinations_of_subject_and_request(self):
        groups = {
            'unanswered_purchases': [
                '哪些外购行的采购反馈一栏还是空的？', '请列出尚未收到采购回音的料。',
                'Which purchased parts are waiting for a response?',
                'List orders with an empty reply field.',
            ],
            'unfinished_purchases': [
                '采购还有哪些条目没结清流程？', 'List procurement items yet to be finished.',
                'Which purchases are still open on the checklist?',
            ],
            'pending_decisions': [
                '还剩几桩事等着咱们确认？', 'How many confirmations are outstanding?',
                '给个数，备料待定的事项一共几条？',
            ],
            'active_rows': [
                '数一数，备料单仍然生效的有几笔？', 'Number of valid preparation entries?',
            ],
            'archive_batches': [
                '这单备料前前后后存过几次档？', '备料留档次数报一下。',
            ],
            'bom_review_candidates': [
                '用料表更新版本后，哪些需要重新过一遍？',
                'The bill of materials was revised. Which lines need a second look?',
            ],
            'live_changes': ['这次同步回来的备料数据，哪里跟上回不一致？', 'What changed in the latest sync?'],
            'archive_changes': ['最新两份快照，对不上的是哪些行？', 'What differs between the two archived copies?'],
            'missing_components': ['BOM 引用的子件里，在物料主档查无记录的是哪些？',
                                   'Which BOM components are not in the part library?'],
            'handoff_status': ['流程现在到哪个组了？', 'Who has the baton on this project?'],
            'warehouse_status': ['仓储这一步走完了没？', 'Has the warehouse wrapped up?'],
        }
        for intent, questions in groups.items():
            for q in questions:
                with self.subTest(q=q):
                    self.assertEqual(suggest(q), intent)

    def test_extra_constraints_cannot_be_discarded(self):
        for q in [
            'What changed between the last two batches?', '两次同步和快照的变化都要看',
            '帮我把仓储这一步办完。', '变更交接部门到采购', '请把第一行采购标记完成',
            '查未完结采购，再列归档批数。', '已完成采购的件有多少？',
            '仓库这边余下的材料能撑几天？', 'Tell me whether to place a new order.',
            'Show unanswered purchases by supplier.', 'Is warehouse stock sufficient?',
            'Which orders still need a response for vendor Novus?',
            'Which rows need review after the BOM update, just for line 2?',
            'How many active records are there in project Maple?',
            'Compare purchases from the current and previous projects.',
            'Update the archived batches and count them.', '把物料清单改版复核结论填进去',
            '还有多少有效备料行以及仓库进度如何？', '当前项目的行数和待确认事项数各多少？',
            '采购回复空白的只给我铝材。', '仓库环节完成了吗？另外有几笔采购没回信？',
            'Please sync changes to ERP.', '把变更同步到备料单', '帮我点一下归档按钮',
            '谁负责发货？', '哪道工序需要返工？', 'Which team missed the shipment?',
            '归档了多少次，差异又是什么？', '有几次归档，差异大吗？',
            '查一下上月仓库打勾的情况', '缺少的BOM零件是否要加购？',
        ]:
            with self.subTest(q=q):
                self.assertEqual(suggest(q), 'clarify')


if __name__ == '__main__':
    unittest.main()
