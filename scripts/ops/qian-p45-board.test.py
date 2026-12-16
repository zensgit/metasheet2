"""Synthetic development probes, separate from the release evaluation."""
import json
import unittest
from unittest.mock import Mock, patch

import qian_models as models
from qian_semantics import BOARD_LABELS, board_task


def local(question):
    return models.local_board_intent(*board_task(question))


class SingleRead(unittest.TestCase):
    def test_indirect_predicates(self):
        for intent, samples in {
            'pending_decisions': ['几件事没拍板？', '目前还得等人点头的事情总共多少件？',
                                  'How many decisions are waiting to be made?'],
            'archive_batches': ['快照一共存了几份？', '这项目归过几次档了？', '归档的批次数目报个数。'],
            'active_rows': ['去掉失效的，备料明细还剩多少行？', 'Count the prep lines still in effect.'],
            'bom_review_candidates': ['BOM 有调整，哪些行要再过一遍？', 'BOM 更新后回查哪些备料记录？'],
            'missing_components': ["Which BOM parts don't have a part record?", 'BOM 用的料号在零件主档里没对上的有哪些？'],
            'unanswered_purchases': ['统计一下采购反馈那一栏空着的外购行数。', '这批外购还没见采购给消息的都有啥？',
                                     'Show me which purchases lack a reply from the buyer.'],
            'unfinished_purchases': ['外购件的采购还有哪些没走完？', 'Which items still need purchasing to wrap up?'],
            'live_changes': ['这回同步下来跟之前相比改了啥？', 'What is different since the last refresh?'],
            'archive_changes': ['哪几行在最近两批存档之间有改动？', 'Compare the two latest saved versions.'],
            'handoff_status': ['这单备料现在该谁接？', '备料流程到哪一步了？', 'Who is handling the handover now?'],
            'warehouse_status': ['库房那一步都勾完没？', '仓储这步办妥了吗？', 'Is warehouse work done yet?'],
        }.items():
            for q in samples:
                with self.subTest(question=q):
                    self.assertEqual(local(q), intent)

    def test_qualifiers_survive_indirect_language(self):
        for q in [
            '帮我勾完没处理的仓库项', '采购没回复的给我填待反馈', '把采购回复都填无',
            'Which purchase rows lack a reply from the supplier?', '请在仓库的空项上勾齐',
            '采购回复空白的有多少条，未完成的呢？', '换个项目看仓库勾完没。', '采购未完成的金额合计几块钱？',
            '这次没回信的外购按金额排个名。', '按图号统计有效备料行。', '把库房这步勾完。', '归档完发给我。',
            '把本项目没拍板的都通过。', '只统计线束的有效行数', '这次刷新，物料够生产两套吗？',
            'How much is still outstanding in unfinished purchases?', 'Show unfinished orders as of Monday.',
            'How many warehouse jobs are done in the other project?', 'Do we have enough parts to finish the BOM?',
            'How many active rows are awaiting confirmation?', 'Show me the changes since the previous batch.',
            'Show the warehouse status then tick all remaining rows.', 'Count active lines for part M-10.',
        ]:
            with self.subTest(question=q):
                self.assertEqual(local(q), 'clarify')


class Ballot(unittest.TestCase):
    @patch.object(models, 'transport_495')
    def test_grammar_and_prompt_use_the_same_domain(self, transport):
        for question, permitted in [
            ('物料结构 BOM 刚修过，哪些子件要过目？', 'FIZ'),
            ('BOM 哪些件在零件库中找不着？', 'IZ'),
            ('BOM 改版后要复核什么？', 'FZ'),
            ('比较这两次快照的变化。', 'HZ'),
            ('目前总共归档几批？', 'EZ'),
            ('仓库环节怎么样了？', 'KZ'),
            ('我手边归档快照里怎么回事？', 'EHZ'),
            ('How many confirmations are on hold?', 'DZ'),
            ('现场拉取以后呢？', 'GZ'),
        ]:
            with self.subTest(question=question):
                labels, original = board_task(question)
                self.assertIs(labels, BOARD_LABELS)
                request = transport.return_value
                request.reset_mock()
                request.side_effect = [
                    {'model_alias': models.MODEL_FILE}, [{'is_processing': False}],
                    {'prompt': 'x'}, {'tokens': [1]*40},
                    {'model': models.MODEL_FILE, 'choices': [{'finish_reason': 'stop', 'message': {'content': 'Z'}}],
                     'usage': {'prompt_tokens': 40, 'completion_tokens': 1}},
                ]
                letter, _ = models.DeepSeek495().infer(labels, original)
                self.assertEqual(letter, 'Z')
                payload = request.call_args_list[-1].args[1]
                self.assertEqual(payload['grammar'], 'root ::= [' + permitted + ']')
                wire = payload['messages'][0]['content']
                self.assertLess(len(wire), len(original))
                self.assertTrue(wire.endswith(json.dumps(question, ensure_ascii=False)))
                self.assertEqual(''.join(c for c in wire.split(':', 1)[0] if c in BOARD_LABELS), permitted)

    def test_alternate_provider_cannot_jump_between_subjects(self):
        provider = Mock(model='another', infer=Mock(return_value=('D', {})))
        gate = models.Gateway(provider)
        result = gate.complete(*board_task('仓库那步怎么样？'))
        self.assertEqual(result['choices'][0]['message']['content'], 'clarify')
        self.assertEqual(gate.failures, 0)

    def test_unknown_and_mixed_domains_keep_full_prompt(self):
        for q in ['出什么事了？', '仓库状态和项目归档情况？']:
            labels, prompt = board_task(q)
            self.assertEqual(models.compact_495_prompt(labels, prompt), prompt)

    def test_live_pull_might_ask_for_missing_references(self):
        for q in ['现场拉取后哪些零件缺档？', 'What parts from the live pull still need a catalog entry?']:
            with self.subTest(q=q):
                letters = models.model_letters(*board_task(q))
                self.assertTrue({'I', 'Z'} <= set(letters))


if __name__ == '__main__':
    unittest.main()
