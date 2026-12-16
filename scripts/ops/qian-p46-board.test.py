"""Independent development examples. No imports of the blind evaluation set."""
import json
import runpy
from pathlib import Path
import unittest
from unittest.mock import Mock

from qian_models import Gateway, compact_495_prompt, model_letters
from qian_semantics import board_task


def local(question):
    provider = Mock(model='fake')
    reply = Gateway(provider).local_suggestion(*board_task(question))
    provider.infer.assert_not_called()
    return reply and reply['choices'][0]['message']['content']


class Paraphrases(unittest.TestCase):
    def test_meaning_does_not_require_a_fixed_word_order(self):
        for intent, questions in {
            'active_rows': ['算一算备料清单里仍然算数的有几条？', 'How many prep entries remain valid?'],
            'pending_decisions': ['还差人点头的事有几桩？', 'How many decisions remain undecided?'],
            'archive_batches': ['到现在留底的快照加起来几份？', 'What is the tally of archived batches?'],
            'archive_changes': ['归档里这一版比上版动了哪几处？', 'Where do the two latest snapshots disagree?'],
            'live_changes': ['看板刚刷了一遍，和原先比哪里不一样？', 'What was modified by the last live pull?'],
            'missing_components': ['物料清单里的子件，主数据查无此号的有哪些？',
                                   'Which BOM components have no corresponding entry in the part library?'],
            'bom_review_candidates': ['BOM 新版出来了，哪些备料要再捋一遍？',
                                      'Which prep lines merit a fresh look after the BOM revision?'],
            'handoff_status': ['现在是哪个部门在接这个活？', 'Whose desk is the project on right now?'],
            'warehouse_status': ['库管这块搞完了没有？', 'Is the warehouse step all done?'],
            'unanswered_purchases': ['麻烦瞅下，哪些外购件一直没等到答信？',
                                     'Which purchased items have yet to hear back from procurement?'],
            'unfinished_purchases': ['外采那边还有哪些没收口？', 'Which purchases remain unclosed?'],
        }.items():
            for q in questions:
                with self.subTest(q=q):
                    self.assertEqual(local(q), intent)

    def test_additional_requirements_always_survive(self):
        for q in [
            '帮我重拉，看看有没有变化。', '请把仓库这块收口', '谁接这个电话？',
            'How many shipments are yet to be confirmed?', 'Show me the unclosed purchases from Atlas.',
            'Show me the unclosed purchases from the Atlas team.', '帮我把库房这块搞完吧。',
            '采购没收口的里面，供货商是星河的呢？', 'How many shipments are pending?',
            '请把库管这块直接改成做完了。', '主数据找不到的 BOM 零件自动补建。',
            '只看传动件，BOM 新版有哪些待复核？', '上个月留底的快照一共几份？',
            '别的项目还有多少没敲定？', '外采没收口的先处理最贵的。',
            '查询仓库的进度，顺手把采购都确认了。', '看一下库房搞完没有，还有哪个部门接手？',
            '请在仓库完成栏打上对号。', '仓储的存量还能撑几天？',
            'How many valid prep rows for job AR-42?', 'Is the warehouse finished? Mark it complete.',
            'List outstanding purchases by supplier.', 'How many decisions remain undecided in other jobs?',
            'Which changed after the last refresh and which BOM entries are missing?',
            'Which parts in the BOM are missing from physical inventory?',
            'Show the active rows for vendor T-8.', 'What changed between the last three snapshots?',
        ]:
            with self.subTest(q=q):
                self.assertEqual(local(q), 'clarify')

    def test_weak_evidence_never_authorizes_a_read(self):
        for q in ['这会儿呢？', '这个项目算起来呢？', '备料有几条？', '归档', '仓库？',
                  'What is the number?', 'Any news about the parts?', 'How many records?']:
            with self.subTest(q=q):
                self.assertIn(local(q), (None, 'clarify'))

    def test_single_subject_votes_retain_abstention_and_full_question(self):
        for q, letter in [('库管这块忙完了吗？', 'K'), ('归档这版比上版动了哪几处？', 'H'),
                          ('Which BOM references are absent?', 'I')]:
            task = board_task(q)
            self.assertEqual(model_letters(*task), letter + 'Z')
            self.assertTrue(compact_495_prompt(*task).endswith(json.dumps(q, ensure_ascii=False)))
            fake = Mock(model='fake', infer=Mock(return_value=('C', {})))
            reply = Gateway(fake).complete(*task)
            self.assertEqual(reply['choices'][0]['message']['content'], 'clarify')


class ReportScope(unittest.TestCase):
    def test_anaphora_and_two_requests_must_not_choose_one_read(self):
        for q in [
            '备料上面提过的那个数是多少？', 'What was that figure again for the prep lines?',
            '备料这单几件事等着确认，仓库干完没？', '还有几件事要确认；库管忙完没有？',
            'Mark them complete for purchasing.', 'List the parts waiting for purchasing to mark them done and email me.',
            '催办名单里的外购件还没回复，帮我催反馈。', '帮我建零件档，把 BOM 再拉一次。',
            'How many items on their project decision ledger remain unconfirmed?',
        ]:
            with self.subTest(q=q):
                self.assertEqual(local(q), 'clarify')

    def test_distinguish_reporting_language_from_an_instruction(self):
        for intent, q in [
            ('archive_batches', '从本项目开始备料至今，归档总数是多少？'),
            ('pending_decisions', 'What count should I report for decisions still pending?'),
            ('pending_decisions', 'How many items on our project decision ledger are still unconfirmed?'),
            ('unanswered_purchases', '我正在整理催办清单，想看一下外购件哪些没回音。'),
            ('unfinished_purchases', 'List the lines still waiting for procurement to mark them done.'),
            ('missing_components', '拉取物料清单时没建子件档案的是哪些？'),
        ]:
            with self.subTest(q=q):
                self.assertEqual(local(q), intent)

    def test_read_lead_ins_do_not_authorize_other_projects_or_writes(self):
        for intent, read, restricted in [
            ('archive_batches', '帮我翻看项目档案，备料存了多少批档？',
             '帮我翻看华东项目档案，备料存了多少批档？'),
            ('archive_batches', '这份项目档案中归过几回档？',
             '把备料再存档一份。'),
            ('archive_changes', '最新存档和上一份相比有什么调整？',
             '把最新存档和上一份的差异推送给采购。'),
            ('live_changes', 'Which live project data changed after the pull?',
             'Which other projects have changes in their live project data?'),
            ('handoff_status', '轮着哪个科室接活啦？', '直接转交给采购部门。'),
            ('handoff_status', 'Which team is holding the baton for the project?',
             'Update the handover notes and name the team holding the baton.'),
            ('warehouse_status', '库房那栏打上钩了吗？', '帮我把库房那栏打上勾。'),
            ('warehouse_status', 'Did the warehouse sign off on completion?',
             'Sign off on completion for the warehouse.'),
            ('pending_decisions', '决定还没拿到确认的事情有几件？',
             '上周需要确认的事情有几件？'),
        ]:
            for q, expected in [(read, intent), (restricted, 'clarify')]:
                with self.subTest(q=q):
                    self.assertEqual(local(q), expected)


class CandidateScope(unittest.TestCase):
    def test_generic_rows_cannot_imply_an_active_count(self):
        for q in ['备料明细呢？', 'The prep rows?', '我想问下备料的事。']:
            with self.subTest(q=q):
                self.assertEqual(local(q), 'clarify')

    def test_count_and_pull_candidates_keep_clarification(self):
        for q, expected in [('手上的备料明细多少行？', 'CDZ'), ('BOM 拉取失败的零件呢？', 'FGIZ'),
                            ('What happened on the live BOM pull?', 'FGIZ')]:
            with self.subTest(q=q):
                task = board_task(q)
                self.assertEqual(model_letters(*task), expected)
                prompt = compact_495_prompt(*task)
                self.assertTrue(prompt.endswith(json.dumps(q, ensure_ascii=False)))
                self.assertLess(len(prompt), len(task[1]))
                fake = Mock(model='fake', infer=Mock(return_value=('K', {})))
                self.assertEqual(Gateway(fake).complete(*task)['choices'][0]['message']['content'], 'clarify')


class Capture(unittest.TestCase):
    def test_observations_do_not_include_the_prompt_or_expected_result(self):
        module = runpy.run_path(str(Path(__file__).with_name('qian-p46-capture.py')))
        observe = module['observe']
        provider = Mock(model='fake', infer=Mock(side_effect=RuntimeError('offline')))
        gateway = Gateway(provider)
        row = observe(gateway, 'dev1', '备料明细有效的行数是几？')
        self.assertEqual(set(row), {'id', 'source', 'intent', 'available', 'latencyMs', 'clientMs'})
        self.assertEqual((row['intent'], row['available'], row['source']), ('active_rows', True, 'local'))
        provider.infer.assert_not_called()
        row = observe(gateway, 'dev2', '采购进展如何？')
        self.assertEqual((row['intent'], row['available'], row['source']), ('clarify', False, 'model'))
        provider.infer.assert_called_once()
        self.assertGreaterEqual(row['clientMs'], row['latencyMs'])


if __name__ == '__main__':
    unittest.main()
