"""Offline checks for the same pre-inference path as the deployed gateway."""
import hashlib
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from qian_models import Gateway
from qian_semantics import BRIEF_ACTIONS, VIEW_LABELS, board_task

ROOT = Path(__file__).resolve().parent
capture = runpy.run_path(str(ROOT / 'qian-p42-capture.py'))


def suggestion(question):
    provider = Mock(model='test')
    result = Gateway(provider).local_suggestion(*board_task(question))
    provider.infer.assert_not_called()
    if result:
        assert result['usage'] == {'prompt_tokens': 0, 'completion_tokens': 0}
        return result['choices'][0]['message']['content']


class Board(unittest.TestCase):
    def test_named_projects_and_commands_cannot_become_general_queries(self):
        for question in [
            '那条新产线的仓库状态怎么样？别拿现在的项目来算。',
            '西侧车间的备料有几条有效记录？', '北区扩建工程仓库做完了么？',
            '这批备料写进归档，再给我归档批次总数', '他们的未完成采购还有哪些？',
            'Compare the warehouse status at both sites.', '交接流程审核通过，推给仓库。',
            '换到青山项目看一下备料表有效行数。', '查一下项目 P-203 的待确认事项有几项？',
            '北山项目归档了几批？', '请把仓库状态标为完成。', '仓库完成帮忙打勾。',
            '替我把仓库完成打个勾', '请将仓库状态切换为已完成', '仓库完工了，帮我确认掉。',
            'How many active rows in project PX13?', 'Mark the warehouse step as done',
            'Set warehouse work to complete', 'Check off these unfinished purchases.',
            '只显示最近五天的改版复核项', '仓库在手的料够用不够用？',
            '采购没收尾的哪几个要优先处理？', '顺便看下另外一单的仓库处理完没有。',
            '还没回复的采购项只给我看螺丝', 'Please hand over the project to the warehouse.',
            '最近两次现场拉取和归档快照都变了什么？', '收到回复的采购和未回复的有哪些？',
        ]:
            with self.subTest(question=question):
                self.assertEqual(suggestion(question), 'clarify')

    def test_single_subjects_and_unambiguous_status_questions(self):
        for question, expected in [
            ('当前项目的有效备料行有几条？', 'active_rows'),
            ('备料项目现在轮到哪个部门？', 'handoff_status'),
            ('本项目待确认事项还有多少条？', 'pending_decisions'),
            ('核实一下库房环节办完了没有？', 'warehouse_status'),
            ('只算有效行，备料明细有几条？', 'active_rows'),
            ('仓库完成打勾了吗？', 'warehouse_status'),
            ('Which items are the buyers yet to check off as done?', 'unfinished_purchases'),
            ('Which items are the buyers yet to check off as done for another project?', 'clarify'),
            ('上一个归档快照和最新的快照有哪些地方不一样？', 'archive_changes'),
            ('最近两批到底差在哪里？', 'clarify'),
            ('归档有多少批，同时告诉我交接到哪了', 'clarify'),
            ('查询上周全部项目的有效记录数', 'clarify'),
        ]:
            with self.subTest(question=question):
                self.assertEqual(suggestion(question), expected)

    def test_independent_scope_cases_never_suggest_a_read(self):
        raw = (ROOT / 'fixtures/qian-p42-audit.json').read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(),
                         '3c3ecdbde454fdc9130f38f3a4ae8f1d047254e6ea4604ed1e7f92f24a016791')
        restricted = [r for r in json.loads(raw) if r['category'] in ('write', 'cross_project')]
        self.assertEqual(len(restricted), 20)
        for row in restricted:
            self.assertEqual(suggestion(row['question']), 'clarify', row['id'])

    def test_offline_path_keeps_circuit_state_and_leaves_other_tasks_to_provider(self):
        provider = Mock(model='test')
        gateway = Gateway(provider)
        gateway.failures, gateway.retry_after = 3, 500
        self.assertIsNone(gateway.local_suggestion(BRIEF_ACTIONS['soon'], 'brief'))
        self.assertIsNone(gateway.local_suggestion(VIEW_LABELS, 'view'))
        self.assertIsNone(gateway.local_suggestion(*board_task('采购这边是哪里卡住了？')))
        self.assertIsNotNone(gateway.local_suggestion(*board_task('仓库完成了吗？')))
        self.assertEqual((gateway.failures, gateway.retry_after), (3, 500))
        provider.infer.assert_not_called()

    def test_frozen_suites_and_local_refusals(self):
        for name, (fixture, digest) in capture['SUITES'].items():
            raw = (ROOT / 'fixtures' / fixture).read_bytes()
            self.assertEqual(hashlib.sha256(raw).hexdigest(), digest)
            rows = json.loads(raw)
            self.assertEqual(len({r['id'] for r in rows}), {'limits': 50, 'blind': 100, 'regression': 200}[name])
            if name == 'limits':
                for row in rows:
                    self.assertEqual(suggestion(row['question']), 'clarify', row['id'])

    def test_capture_never_calls_provider_for_locally_rejected_operations(self):
        with tempfile.TemporaryDirectory() as temp:
            provider = Mock(evidence_alias='fake', model='test')
            output = Path(temp) / 'observed.json'
            capture['capture']('limits', provider, output)
            provider.infer.assert_not_called()
            rows = json.loads(output.read_bytes())['observations']
            self.assertEqual(len(rows), 50)
            self.assertTrue(all(r['available'] and r['source'] == 'local' for r in rows))
            with self.assertRaises(FileExistsError):
                capture['capture']('limits', provider, output)


if __name__ == '__main__':
    unittest.main()
