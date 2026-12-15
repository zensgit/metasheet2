"""P4.3 checks on synthetic training expressions, independent of held-out cases."""
import json
import unittest
from unittest.mock import Mock, patch

import qian_models as models
from qian_semantics import (
    BOARD_LABELS, BRIEF_ACTIONS, PURCHASE_LABELS, VIEW_LABELS,
    board_question, board_task, inference_prompt,
)


def suggest(question):
    provider = Mock(model='test')
    result = models.Gateway(provider).local_suggestion(*board_task(question))
    provider.infer.assert_not_called()
    if result is not None:
        assert result['usage'] == {'prompt_tokens': 0, 'completion_tokens': 0}
        return result['choices'][0]['message']['content']


class Paraphrases(unittest.TestCase):
    def test_read_status(self):
        for question, expected in [
            ('采购回复那一栏还是空白的外购件有哪些？', 'unanswered_purchases'),
            ('外采购料还没收到答复的有多少？', 'unanswered_purchases'),
            ('List the items our buyers haven’t responded to yet.', 'unanswered_purchases'),
            ('采购还有几项没收尾？', 'unfinished_purchases'),
            ('备料记录还有几条在生效？', 'active_rows'),
            ('已作废的不算，备料行有多少有效的？', 'active_rows'),
            ('本项目 active 的备料行有多少条？已经关掉的不要算。', 'active_rows'),
            ('当前项目没作废的备料明细有多少条？', 'active_rows'),
            ('还有几件事情等人拍板？', 'pending_decisions'),
            ('How many outstanding decisions on this job?', 'pending_decisions'),
            ('采购问下，本项目备料分几次归过档？', 'archive_batches'),
            ('采购这边已经交出，现在轮到哪个部门？', 'handoff_status'),
            ('两次现场拉回的数据有啥出入？', 'live_changes'),
            ('BOM 调版后有哪几行得重新核一遍？', 'bom_review_candidates'),
        ]:
            with self.subTest(question=question):
                self.assertEqual(suggest(question), expected)

    def test_qualifiers_remain_in_force(self):
        for question in [
            '作废没回复的采购行', '把有效行作废，再告诉我有效行数。',
            '已作废的不算，其他项目有效备料行有多少？', '筛选没作废的备料记录多少条',
            '采购还没回音的外购有哪些？帮我给他们发消息。',
            '没答复的外购行只给我看最贵的那条。',
            '采购没有答复和采购没有完成的分别有哪些？',
            '采购没回复的有多少？顺带报下归档批数。',
            '把采购回复那栏空白的补上。', '把采购回复空白的填一下。',
            '请把这批备料归个档。', '归档几次了？帮我撤掉上一份。',
            '从甲项目切到乙项目看一下待确认总数。', '采购未确认交期的有多少项？',
            'How many outstanding decisions are there across all projects?',
            'Show purchases with no reply for last week.',
            '备料单未作废的行有几条是外购的？', '本项目里没作废的备料行，钢材有多少条？',
            '采购问下，归档记录中没答复的有几条？', '仓库收完的货一共几箱？',
            '外购件没确认收货的有几条？', '新版 BOM 怎么重新核算用料？', '现场出入登记怎么做？',
            '请把没收到采购答复的外购行标红', '请删没收到答复的外购项',
            '星河供应商还有哪些外购项没收到采购答复？', '钢材类外购件有几条没收到采购答复？',
        ]:
            with self.subTest(question=question):
                self.assertEqual(suggest(question), 'clarify')

    @patch.object(models, 'transport_495')
    def test_compact_wire_vocabulary_only_for_495_purchases(self, transport):
        def get_wire(labels, prompt):
            request = transport.return_value
            request.reset_mock()
            request.side_effect = [
                {'model_alias': models.MODEL_FILE}, [{'is_processing': False}],
                {'prompt': 'rendered'}, {'tokens': [1]*97},
            ]
            with self.assertRaises(models.UnsupportedTask):
                models.DeepSeek495().infer(labels, prompt)
            self.assertEqual(request.call_count, 4)
            return request.call_args_list[2][0][1]['messages'][0]['content']

        for question, expected in [
            ('采购答复一栏有没有空白？只看“红色”', PURCHASE_LABELS),
            ('这次和前一次现场拉取是否一样？', BOARD_LABELS),
        ]:
            labels, prompt = board_task(question)
            self.assertIs(labels, expected)
            wire = get_wire(labels, prompt)
            if labels is PURCHASE_LABELS:
                self.assertLess(len(wire), len(prompt))
            else:
                self.assertEqual(wire, prompt)
            self.assertTrue(wire.endswith(json.dumps(question, ensure_ascii=False)))
            self.assertEqual(board_question(labels, prompt), question)
            for key in labels:
                self.assertIn(key, wire)
        for labels, prompt in [(BRIEF_ACTIONS['soon'], '采购建议首字：soon'), (VIEW_LABELS, 'view')]:
            self.assertEqual(get_wire(labels, prompt), inference_prompt(labels, prompt))


if __name__ == '__main__':
    unittest.main()
