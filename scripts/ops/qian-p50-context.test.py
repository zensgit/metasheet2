"""Offline tests for read-only reporting context. No index or provider needed."""
import unittest

from qian_context import focus_read


class FocusReadTests(unittest.TestCase):
    def test_reporting_prefix_leaves_an_independent_subject(self):
        for prefix, read in (
            ('我正在整理交接记录，', '现在有几件事等着确认？'),
            ('我在做项目简报, ', '有效备料明细的总数是多少?'),
            ('项目例会要报个数。', '目前已经归档多少批？'),
            ('我刚接班，', '仓库这一步收尾了吗？'),
            ('班长在问', '采购回音，还有哪几项没等到？'),
            ('师傅问的是', '备料行数，目前有效的是几行？'),
            ('工程例会上要讲', 'BOM 换版后哪些行需要复查？'),
            ('For our shift briefing, ', 'Which purchases still lack a reply?'),
            ('I’m briefing the team. ', 'What changed in the live refresh?'),
            ('AS I HAND OVER THIS PROJECT, ', 'Which department is in charge?'),
        ):
            with self.subTest(prefix=prefix):
                self.assertEqual(focus_read(prefix + read), read)

    def test_only_a_final_purpose_clause_can_be_removed(self):
        for question, expected in (
            ('备料明细还剩几行有效，交班用。', '备料明细还剩几行有效'),
            ('Has the warehouse finished? I need to update my supervisor.', 'Has the warehouse finished?'),
            ('How many decisions are open? I need the count for our weekly call.',
             'How many decisions are open?'),
            ('What is the active prep row count I should quote at handover?',
             'What is the active prep row count?'),
        ):
            with self.subTest(question=question):
                self.assertEqual(focus_read(question), expected)

    def test_never_drop_an_unknown_clause_or_a_possible_second_request(self):
        for question in (
            '我在做交接，哪几个？',
            'For my notes, how many are left?',
            '我在准备汇报，',
            '我在写项目周报，\n待确认的有几项？',
            '我在整理其他项目的交接记录，仓库这边做完了吗？',
            '交班后新增的待确认事项有几条？',
            '资料交接时要核对批数，目前备料行数是多少？',
            '早会上要报个数，哪些外购没办完？',
            '生产例会上要逐行过一遍本项目有效备料记录，合计几行？',
            '这个项目仓库做完了吗，交班用，顺便通知夜班。',
            '主管问小甲负责的采购，哪些未完成？',
            '帮我把采购状态改成已完成，交班用。',
            'For the shift after Monday, how many active prep rows are there?',
            'Which purchases were discussed at the handover meeting?',
            'Has the warehouse finished? Please update the shift supervisor.',
            'Which purchase prices I should quote at handover?',
            'I need a count for the team meeting. Which parts are missing?',
            'For the team briefing, ' + 'x' * 240 + ' how many purchases are open?',
        ):
            with self.subTest(question=question):
                self.assertEqual(focus_read(question), question)

    def test_scope_and_commands_inside_the_read_are_preserved_verbatim(self):
        # The caller checks the raw input for eligibility. Even if called on
        # a rejected query, this helper must keep every material restriction.
        for prefix, query in (
            ('我在做简报，', '只看甲组，采购未完成的有几笔？'),
            ('我刚接班，', '上周以来其他项目归档了几批？'),
            ('主管问', '采购有几个没回复的？替我再催一遍。'),
            ('我在写周报，', '仓库做完了吗，还有多少事项没确认？'),
            ('For the team briefing, ', 'which purchases belong to part DEMO-01?'),
            ('For the team briefing, ', 'which parts are missing? Order them now.'),
        ):
            with self.subTest(query=query):
                self.assertIn(query, focus_read(prefix + query))


if __name__ == '__main__':
    unittest.main()
