"""Synthetic development probes, separate from the release evaluation."""
import json
import unittest
from unittest.mock import Mock, patch

import qian_models as models
from qian_semantics import BOARD_LABELS, board_task


def local(question):
    return models.local_board_intent(*board_task(question))


class SingleRead(unittest.TestCase):
    def test_stock_sufficiency_is_not_a_completion_mark(self):
        for q in ['库房的垫圈够下批用吗？', '仓储那批料够今天装机吗？', '仓库里这批货能装多少台？',
                  'Does the warehouse have enough motors for assembly?', '库管手头的螺母够组装吗？']:
            with self.subTest(question=q):
                self.assertEqual(local(q), 'clarify')

    def test_generic_material_field_and_confirmation_count(self):
        for intent, q in [
            ('pending_decisions', '还有几件事项没确认？'),
            ('pending_decisions', '未交班前核个数，多少事项还没有确认？'),
            ('bom_review_candidates', 'Which material prep rows do we review after a BOM change?'),
            ('clarify', 'Which metal prep rows do we review after a BOM change?'),
            ('live_changes', '这回现场刷新的项目变化有哪些？'),
            ('clarify', '查下项目星辰今天的现场变化。'),
            ('missing_components', '因库里未建档而影响 BOM 拉取的子件有哪些？'),
            ('clarify', '哪些 BOM 物料库里没货了？'),
        ]:
            with self.subTest(question=q):
                self.assertEqual(local(q), intent)

    def test_context_cannot_remove_a_second_task(self):
        pairs = [
            ('missing_components', 'BOM 中哪些零件在库里还没建资料？', '把 BOM 中库里没资料的零件建档。'),
            ('missing_components', '本次拉取哪些零件在物料库里还缺档案？', '刷新有什么变化，BOM 哪些零件缺档？'),
            ('missing_components', '物料清单引用的件有哪些还没在物料库建档？', '帮我在物料库建档。'),
            ('unfinished_purchases', "I'm taking over from the buyer. List the purchases still unfinished.",
             'List unfinished purchases for the testing station.'),
            ('active_rows', '备料表里作废的不算，明细总共几行？', '作废这几行，备料表还剩多少行？'),
            ('active_rows', 'For the project update, how many active prep rows?', 'Update the active rows for this project.'),
            ('unanswered_purchases', '我在核对采购回复情况，外购里哪几项连个回音都没？', '催一下没回音的外购件。'),
            ('unanswered_purchases', '哪些外购项一直没人回呢？', '备料表里面那些空白怎么回事？'),
            ('unanswered_purchases', '采购问过了，外购件里哪些仍没音讯？',
             '帮我给没音讯的外购件发消息。'),
            ('unanswered_purchases', '小千，哪些外购项没信儿？', '小千，哪些外购项没信儿？只要甲类。'),
            ('warehouse_status', 'Has the stockroom finished its part?', '把仓储这一列勾成完成。'),
            ('warehouse_status', '库管有没有把这些行都标成完成？', '能帮我把这些行都标成仓库完成吗？'),
            ('archive_batches', '看看项目目录里留存了几批备料快照？', '看看隔壁项目目录里留存了几批备料快照？'),
            ('handoff_status', '咱项目的 handoff 进度如何？', '替我把本项目的 handoff 改成已完成。'),
            ('bom_review_candidates', '项目组要核对 BOM 改版后的备料复核清单。', 'BOM 改版后支架下面哪些备料记录需复核？'),
            ('live_changes', '这趟刷新变了什么？', '这趟刷新变了什么？仅关心数量调大的。'),
            ('live_changes', '看板刚刷出来，跟之前有什么变化？', '备料跟以前比有什么变化？'),
            ('bom_review_candidates', '物料清单动过了，要再核对哪些？', '帮我改一下物料清单里的采购信息。'),
            ('bom_review_candidates', '调过版的物料清单需要复查哪些记录？', 'Show BOM review candidates over budget.'),
            ('pending_decisions', '待拍板的数量目前是几？', '哪几项采购超预算还没答复？'),
        ]
        for intent, q, extra in pairs:
            with self.subTest(question=q):
                self.assertEqual(local(q), intent)
            with self.subTest(question=extra):
                self.assertEqual(local(extra), 'clarify')

    def test_indirect_predicates(self):
        for intent, samples in {
            'pending_decisions': ['几件事没拍板？', '目前还得等人点头的事情总共多少件？',
                                  'How many decisions are waiting to be made?'],
            'archive_batches': ['快照一共存了几份？', '这项目归过几次档了？', '归档的批次数目报个数。'],
            'active_rows': ['去掉失效的，备料明细还剩多少行？', '在用的备料记录数有多少？',
                            'Count the prep lines still in effect.'],
            'bom_review_candidates': ['BOM 有调整，哪些行要再过一遍？', 'BOM 更新后回查哪些备料记录？'],
            'missing_components': ["Which BOM parts don't have a part record?", 'BOM 用的料号在零件主档里没对上的有哪些？'],
            'unanswered_purchases': ['统计一下采购反馈那一栏空着的外购行数。', '这批外购还没见采购给消息的都有啥？',
                                     'Show me which purchases lack a reply from the buyer.'],
            'unfinished_purchases': ['外购件的采购还有哪些没走完？', 'Which items still need purchasing to wrap up?'],
            'live_changes': ['这回同步下来跟之前相比改了啥？', 'What is different since the last refresh?'],
            'archive_changes': ['哪几行在最近两批存档之间有改动？', 'Compare the two latest saved versions.'],
            'handoff_status': ['这单备料现在该谁接？', '备料流程到哪一步了？', 'Who is handling the handover now?'],
            'warehouse_status': ['库房那一步都勾完没？', '仓储这步办妥了吗？', 'Is warehouse work done yet?',
                                 'How far along is the stockroom step?'],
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
            '仓储实存的 BOM 用料还差几件？', 'BOM 里哪些件不够生产两台？',
            'Which BOM parts are missing from physical stock?', 'Is there a supply shortfall in the warehouse?',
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
