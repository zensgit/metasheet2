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
    def test_tally_a_collection_does_not_authorize_a_click(self):
        for q in ['清点已经归档的批次。', '请帮忙点一下档案中保存的归档批次。', '盘点一下备料留档批次']:
            with self.subTest(q=q):
                self.assertEqual(suggest(q), 'archive_batches')
        for q in ['请点一下归档批次按钮。', '点击项目里的归档批次。', '帮我点一下归档。']:
            with self.subTest(q=q):
                self.assertEqual(suggest(q), 'clarify')

    def test_review_question_keeps_the_requested_row_scope(self):
        for label in ('', '轴承', '液压泵', 'A12 型号的', '阀门类'):
            with self.subTest(label=label):
                q = f'换了物料清单后，哪些{label}备料行要再次核对？'
                self.assertEqual(suggest(q), 'clarify' if label else 'bom_review_candidates')
        for label in ('', 'bearing ', 'type B '):
            with self.subTest(label=label):
                q = f'Which {label}prep lines need review after the BOM revision?'
                self.assertEqual(suggest(q), 'clarify' if label else 'bom_review_candidates')
        self.assertEqual(suggest('请把 BOM 换了，再复核备料行。'), 'clarify')
        self.assertEqual(suggest('请问刚换了 BOM，哪些需要回看核实的备料明细？'), 'bom_review_candidates')

    def test_scope_changes_with_the_predicate(self):
        pairs = [
            ('handoff_status', '当前交接到哪个部门了？', '麻烦交接到下一个部门。'),
            ('handoff_status', 'Which department holds the baton?', 'Assign the handoff to logistics.'),
            ('warehouse_status', '仓库的勾打完了吗？', '请去掉仓库的完成勾。'),
            ('warehouse_status', '仓库这步完成没？', '有效备料几行，仓库这步完成没？'),
            ('active_rows', '备料有效行现在有几条？', '另一台机器的项目现在有几条有效备料行？'),
            ('unanswered_purchases', '买进来的料还有哪些采购回复留空？', '限定冲压件，哪些采购回复留空？'),
            ('unanswered_purchases', '我在整理催办清单，采购还有哪些没回消息？', '帮我催办采购没回消息的物料。'),
            ('unanswered_purchases', 'Which purchases lack a reply?', 'Which purchases above $500 lack a reply?'),
            ('unanswered_purchases', 'Which purchases have we heard nothing back about?', 'Which purchases lack a reply by vendor?'),
            ('unfinished_purchases', 'Which parts are marked incomplete by our procurement team?',
             'Which purchases are marked incomplete by buyer Allen?'),
            ('unfinished_purchases', 'Which purchases are not yet complete?', 'Could we delay the unfinished purchases?'),
            ('archive_changes', '最近两批归档有啥区别？', '最近两批有什么区别？'),
            ('archive_batches', '归档里一共有几批记录？', '把当前的明细存入归档。'),
            ('bom_review_candidates', 'BOM 调整后哪些记录得重新过目？', 'BOM 调整后外购件要分批买吗？'),
            ('pending_decisions', 'How many confirmation requests remain open?',
             'How many confirmation requests are assigned to quality control?'),
            ('missing_components', 'BOM 中哪些件在资料库里缺记录？', 'BOM 中哪些件在货架上缺货？'),
            ('missing_components', '物料主档里没这个号的 BOM 零件有哪些？', '把缺的 BOM 零件加进物料主档。'),
            ('missing_components', 'List BOM references without a catalog entry.', 'Create a catalog entry for missing BOM parts.'),
            ('missing_components', 'Which BOM references does the item master fail to match?',
             'Which BOM references does the item master fail to match for line 3?'),
            ('missing_components', '零件库里无法识别的 BOM 子件是哪些？', 'BOM 子件在货架上够用吗？'),
            ('missing_components', 'BOM 引用的物料有哪些还未建立档案？', '请给缺失的 BOM 物料建立档案。'),
            ('missing_components', 'BOM 里的组件有多少在主数据物料库检索不到？', 'BOM 里的组件库存缺多少？'),
            ('pending_decisions', 'How many items are waiting on a confirmation?',
             'How many items are waiting on a confirmation from vendor ExampleGamma?'),
            ('bom_review_candidates', 'After a BOM amendment, which rows need another check?',
             'After a BOM amendment, which rows need another check by supplier?'),
            ('bom_review_candidates', 'What should I review after BOM updates?', 'Update the BOM review status to done.'),
            ('bom_review_candidates', 'Which items should I double-check after the BOM revision?',
             'Which BOM changes should I approve?'),
            ('archive_changes', 'Compare the latest snapshot with the one before it.',
             'Compare the latest snapshot with the one before March.'),
        ]
        for intent, read, extra in pairs:
            with self.subTest(read=read):
                self.assertEqual(suggest(read), intent)
            with self.subTest(extra=extra):
                self.assertEqual(suggest(extra), 'clarify')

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
            'Which orders still need a response for vendor ExampleBeta?',
            'Which rows need review after the BOM update, just for line 2?',
            'How many active records are there in project ExampleAlpha?',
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
