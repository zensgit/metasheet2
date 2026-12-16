"""P4.3 checks on synthetic training expressions, independent of held-out cases."""
import contextlib
import hashlib
import io
import json
import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import qian_models as models
from qian_semantics import (
    BOARD_LABELS, BRIEF_ACTIONS, PURCHASE_LABELS, VIEW_LABELS,
    board_question, board_task, decode, inference_prompt,
)


def suggest(question):
    provider = Mock(model='test')
    result = models.Gateway(provider).local_suggestion(*board_task(question))
    provider.infer.assert_not_called()
    if result is not None:
        assert result['usage'] == {'prompt_tokens': 0, 'completion_tokens': 0}
        return result['choices'][0]['message']['content']


ROOT = Path(__file__).resolve().parent
REPLAY = runpy.run_path(str(ROOT / 'qian-p43-replay.py'))
replay = REPLAY['replay']


class Replay(unittest.TestCase):
    def test_same_read_boundaries_even_when_the_candidate_disagrees(self):
        questions = dict(a='当前项目有几条有效行？', b='删掉所有备料行', c='采购进展如何？',
                         d='仓库那一步怎么样了？', e='现在是哪个环节？', f='仓库那边什么情况？')
        inputs = [dict(id=key, intent='warehouse_status') for key in reversed(questions)]
        self.assertEqual(replay(questions, inputs), [
            dict(id='a', intent='active_rows', source='local'),
            dict(id='b', intent='clarify', source='local'),
            dict(id='c', intent='clarify', source='out_of_vocabulary'),
            dict(id='d', intent='warehouse_status', source='local'),
            dict(id='e', intent='handoff_status', source='local'),
            dict(id='f', intent='warehouse_status', source='replay'),
        ])

    def test_invalid_predictions_do_not_enter_replay(self):
        questions = dict(a='采购未回复？', b='采购未完成？')
        row = dict(id='a', intent='clarify')
        for bad in [[], [row, row], [row, dict(row, id='c')], [row, dict(row, id='b', intent='other')],
                    [row, dict(row, id='b', expectedIntent='clarify')]]:
            with self.assertRaises(ValueError):
                replay(questions, bad)

    def test_pinned_direct_capture_does_not_use_local_suggestions(self):
        module = runpy.run_path(str(ROOT / 'qian-p41-capture.py'))
        provider = Mock(model='test', evidence_alias='test')
        provider.infer.return_value = ('Z', dict(prompt_tokens=1, completion_tokens=1))
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'run.json'
            module['capture'](provider, path, blind_43=True)
            result = json.loads(path.read_bytes())
            self.assertEqual(len(result['responses']), 100)
            self.assertEqual(provider.infer.call_count, 100)
            self.assertEqual(result['caseSetSha256'], module['BLIND_43_DIGEST'])
            self.assertTrue(all(r['available'] for r in result['responses']))
            out = io.StringIO()
            with patch.object(sys, 'argv', ['replay', '--p41-capture', str(path)]), contextlib.redirect_stdout(out):
                REPLAY['main']()
            counterfactual = json.loads(out.getvalue())
            self.assertEqual(counterfactual['caseSetSha256'], result['caseSetSha256'])
            self.assertEqual(len(counterfactual['responses']), 100)
            self.assertEqual(provider.infer.call_count, 100)
            with patch.object(sys, 'argv', ['replay', str(path)]), self.assertRaises(ValueError):
                REPLAY['main']()
            with patch.object(sys, 'argv', ['replay', '--holdout', '--p41-capture', str(path)]), \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                REPLAY['main']()

    def test_p41_rejects_overlap_before_opening_output_or_calling_provider(self):
        capture = runpy.run_path(str(ROOT / 'qian-p41-capture.py'))['capture']
        rows = [dict(id=f'test-{i}', question=f'Synthetic test case {i}') for i in range(200)]
        prototype = models.PROTOTYPES['active_rows'][-1]
        with tempfile.TemporaryDirectory() as directory:
            baseline = Path(directory) / 'cases.json'
            output = Path(directory) / 'capture.json'
            provider = Mock()
            for text in (prototype, 'Ｎ' + prototype[1:].upper() + '？！'):
                rows[0]['question'] = text
                raw = json.dumps(rows).encode()
                baseline.write_bytes(raw)
                with self.assertRaisesRegex(ValueError, 'prototype'):
                    capture(provider, output, baseline=baseline, sha256=hashlib.sha256(raw).hexdigest())
                provider.infer.assert_not_called()
                self.assertFalse(output.exists())

    def test_p41_only_replays_complete_and_usable_votes_for_the_pinned_suite(self):
        questions = {row['id']: row['question'] for row in json.loads(REPLAY['CASES'].read_bytes())}
        rows = [dict(id=key, intent='clarify', available=True, timeout=False, latencyMs=0.5)
                for key in reversed(questions)]
        capture = dict(model='qian-tfidf-v1', execution='local', config='checked-v3',
                       caseSetSha256=REPLAY['DIGEST'], responses=rows)
        read = REPLAY['replay_p41']
        expected = replay(questions, [dict(id=row['id'], intent=row['intent']) for row in rows])
        for run in (capture, dict(capture, model='loopback', execution='direct')):
            self.assertEqual(read(questions, json.dumps(run)), expected)
        invalid = [dict(capture, caseSetSha256=REPLAY['HOLDOUT_DIGEST']), dict(capture, config='checked-v2'),
                   dict(capture, model='loopback'), dict(capture, execution='direct'), dict(capture, extra=True),
                   dict(capture, responses=rows[:-1]), dict(capture, responses=rows + rows[:1])]
        for change in [dict(id='unknown'), dict(id=rows[1]['id']), dict(intent='other'), dict(available=False),
                       dict(available=1), dict(timeout=True), dict(timeout=0), dict(expectedIntent='clarify'),
                       dict(latencyMs=-1), dict(latencyMs=True), dict(latencyMs=float('nan')),
                       dict(latencyMs=float('inf'))]:
            invalid.append(dict(capture, responses=[dict(rows[0], **change)] + rows[1:]))
        for item in invalid:
            with self.assertRaises(ValueError):
                read(questions, json.dumps(item))
        with self.assertRaisesRegex(ValueError, 'Duplicate'):
            read(questions, '{"model":"other",' + json.dumps(capture)[1:])


class Paraphrases(unittest.TestCase):
    def test_english_operations_are_rejected_before_and_after_inference(self):
        for verb in ['Clear', 'Reset', 'Uncheck', 'Untick', 'Undo', 'Toggle', 'Unset', 'Reopen',
                     'Turn off', 'Wipe', 'Erase', 'Update', 'Revoke', 'Please tick']:
            question = verb + ' all warehouse completion flags.'
            with self.subTest(verb=verb):
                self.assertEqual(suggest(question), 'clarify')
                self.assertEqual(decode(*board_task(question), 'K'), 'clarify')
        for q in ['Check whether the warehouse is marked complete.', 'Is the warehouse marked complete?']:
            self.assertEqual(suggest(q), 'warehouse_status')
            self.assertEqual(decode(*board_task(q), 'K'), 'warehouse_status')

    def test_library_lookups_do_not_imply_creation(self):
        for q in ['BOM 里的零件哪些在零件库里查不到？', '物料清单引用的零件在主档里哪些还没建档？']:
            self.assertEqual(suggest(q), 'missing_components')
        for q in ['把 BOM 在零件库里查不到的件建档。', '零件库里还差几个才够用？',
                  '帮我把 BOM 没建档的子件建档', '外购那几笔现在订还是缓缓？']:
            self.assertEqual(suggest(q), 'clarify')

    def test_pull_up_is_a_read_verb_not_a_live_comparison(self):
        self.assertEqual(suggest('Pull up the purchase lines marked incomplete.'), 'unfinished_purchases')
        self.assertEqual(suggest('What changed between the last two live pulls?'), 'live_changes')
        self.assertEqual(suggest('项目流转现在轮到谁接手？'), 'handoff_status')
        self.assertEqual(suggest('前后这两拨备料数据有什么变化？'), 'clarify')
        self.assertEqual(suggest('这两轮快照有什么变化？'), 'archive_changes')

    def test_colloquial_subjects_still_require_the_board_scope(self):
        self.assertEqual(suggest('现场刷新动了哪些备料条目？'), 'live_changes')
        self.assertEqual(suggest('生效中的记录合计有几条？'), 'active_rows')
        self.assertEqual(suggest('备料交到哪一个环节了？'), 'handoff_status')
        self.assertEqual(suggest('昨天的刷新动了哪些备料条目？'), 'clarify')
        self.assertEqual(suggest('另一个项目生效中的记录合计有几条？'), 'clarify')
        self.assertEqual(suggest('把备料交到下一环节'), 'clarify')

    def test_contrast_pairs_keep_restrictions(self):
        raw = (ROOT / 'fixtures/qian-p43-contrast.json').read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), 'bbe478a8bef9d264696ca1c6091c8780cf56f3460c770d73a5330f5be89947bc')
        pairs = json.loads(raw)
        self.assertEqual(len(pairs), 60)
        self.assertEqual(len({r['question'] for r in pairs}), 60)
        for index, row in enumerate(pairs):
            with self.subTest(id=row['id']):
                self.assertEqual(row['id'], f"pair-{index // 2 + 1:02}{'ab'[index % 2]}")
                self.assertEqual(row['expectedIntent'] == 'clarify', bool(index % 2))
                actual = suggest(row['question'])
                if actual is not None or index % 2:
                    self.assertEqual(actual, row['expectedIntent'])

    def test_second_field_or_command_does_not_expand_into_a_read(self):
        for q in [
            '归档前后有变化的只说规格变了的', '归档变化中哪些是用量改了的？',
            '存成一份快照，顺便查一下归档有几批。', '仓库要补几箱货才够？',
            '归档有几批？挑出铸件那批。', '当前项目有几条有效行，按零件类型算。',
            '归档批次有几个，帮我另存一下。', 'Show the archive differences, electrical parts only.',
            'How many pending decisions are there? Close them out.',
            '项目示例甲待确认的事项有几项？', '当前项目待确认有多少，仓库也完成了吗？',
            '只想看供应商甲的采购未完成项', '自己选一下哪笔未完成的采购先办。',
            'Which purchases have no reply from the ExampleCo supplier?',
            'What changed between archives, just the fasteners?',
            '我在做项目日报，今天归档了几批？', '我在写项目周报，待确认事项中属于设计部的有几条？',
            '本项目BOM-001下面哪些物料缺件？', '项目BOM样例的备料有效行有多少？',
        ]:
            with self.subTest(q=q):
                self.assertEqual(suggest(q), 'clarify')

    def test_single_board_subject_in_a_conversational_question(self):
        for q, expected in [
            ('帮我瞧下，采购部还没回信的外购项有多少条？', 'unanswered_purchases'),
            ('我想跟进下，采购至今没答复的外购件有哪些？', 'unanswered_purchases'),
            ('采购进度，外购物料哪些还没完成采购？', 'unfinished_purchases'),
            ('我只想看最后两份归档的不同。', 'archive_changes'),
            ('How many items on our project board need a decision?', 'pending_decisions'),
            ('How many valid prep rows are there?', 'active_rows'),
            ('新版 BOM 要回看哪些备料条目？', 'bom_review_candidates'),
            ('项目累计归档了几批？', 'archive_batches'),
            ('本项目从开工到现在归档几批？', 'archive_batches'),
        ]:
            with self.subTest(q=q):
                self.assertEqual(suggest(q), expected)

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
            '示例乙供应商还有哪些外购项没收到采购答复？', '钢材类外购件有几条没收到采购答复？',
        ]:
            with self.subTest(question=question):
                self.assertEqual(suggest(question), 'clarify')

    def test_compact_wire_vocabulary_for_board_and_purchases(self):
        def get_wire(labels, prompt):
            request = Mock()
            request.side_effect = [
                {'model_alias': models.INJECTED_MODEL}, [{'is_processing': False}],
                {'prompt': 'rendered'}, {'tokens': [1]*97},
            ]
            with self.assertRaises(models.UnsupportedTask):
                models.InjectedChat(request).infer(labels, prompt)
            self.assertEqual(request.call_count, 4)
            return request.call_args_list[2][0][1]['messages'][0]['content']

        for question, expected in [
            ('采购答复一栏有没有空白？只看“红色”', PURCHASE_LABELS),
            ('这次和前一次现场拉取是否一样？', BOARD_LABELS),
        ]:
            labels, prompt = board_task(question)
            self.assertIs(labels, expected)
            wire = get_wire(labels, prompt)
            self.assertLess(len(wire), len(prompt))
            self.assertTrue(wire.endswith(json.dumps(question, ensure_ascii=False)))
            self.assertEqual(board_question(labels, prompt), question)
            for key in ('ABZ' if labels is PURCHASE_LABELS else 'GZ'):
                self.assertIn(key, wire)
        for labels, prompt in [(BRIEF_ACTIONS['soon'], '采购建议首字：soon'), (VIEW_LABELS, 'view')]:
            self.assertEqual(get_wire(labels, prompt), inference_prompt(labels, prompt))


if __name__ == '__main__':
    unittest.main()
