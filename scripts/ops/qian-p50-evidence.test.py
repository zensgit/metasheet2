"""Independent examples for the final check on a proposed single read."""
import unittest

from qian_evidence import candidate_allowed
from qian_semantics import BOARD_LABELS


READS = {
    'active_rows': ('备料清单在用的有几行？', 'How many prep rows remain in force?'),
    'pending_decisions': ('这次备料有几项还没确认？', 'How many items are waiting to get confirmed on this job?'),
    'archive_batches': ('查一下本项目归档的批次合起来有几批？', 'How many versions are kept in our archive?'),
    'archive_changes': ('最新两份快照，出入在哪儿？', 'What edits are there between the latest two archives?'),
    'live_changes': ('这回现场拉取，多出什么？', 'What edits came through with the live refresh?'),
    'bom_review_candidates': ('这回 BOM 调整后涉及哪些需要复查的备料条目？', 'Which lines need another pass after the BOM revision?'),
    'missing_components': ('BOM 引用的哪些子件主档没记录？', 'Which BOM components have no matching catalog entry?'),
    'handoff_status': ('这单现在的负责部门是哪个？', 'Which team is responsible for this job now?'),
    'warehouse_status': ('库房这边办利索了吗？', 'Is the warehouse step over?'),
    'unanswered_purchases': ('外采里没有应答的是哪些？', 'Which purchasing lines have we had no word about?'),
    'unfinished_purchases': ('外采哪些还没关闭？', "Which purchase lines aren't finished?"),
}


class CandidateEvidence(unittest.TestCase):
    def assert_veto(self, question):
        self.assertEqual([name for name in READS if candidate_allowed(question, name)], [], question)

    def test_only_the_supported_read_can_pass(self):
        self.assertEqual(set(READS), set(BOARD_LABELS.values()) - {'clarify'})
        for intent, questions in READS.items():
            for q in questions:
                with self.subTest(question=q):
                    self.assertEqual([name for name in READS if candidate_allowed(q, name)], [intent])

    def test_read_evidence_cannot_mask_a_second_request_or_scope(self):
        for zh, en in READS.values():
            for q in (
                '演示甲项目的' + zh, '只看示例组，' + zh, '上周' + zh, zh + '另外复制给采购。',
                zh + '顺便把仓库设成已完成。', zh + '库里的存货够装几套？',
                'For another project, ' + en, 'For supplier Demo-A, ' + en, 'Yesterday, ' + en,
                en + ' Then email the department.', en + ' Should we buy more?',
                en + ' And what changed after the refresh?',
            ):
                with self.subTest(question=q):
                    self.assert_veto(q)

    def test_no_inferred_subject_status_or_count(self):
        for q in (
            '备料这次有几条？', '算起来有几件事？', '有几项确认了？', '采购都回复了？', '仓库这块怎样？',
            '归档那边呢？', '讲讲这个项目交接。', 'BOM 更新了吗？', '改版后哪些需要复查？',
            '这回采购有几格空着？', '采购还在回复的是哪些？', '采购有几项已经完成？',
            'Which rows are active?', 'How many prep rows?', 'Which decisions are pending?',
            'How is procurement?', 'How many batches?', 'What edits were there?', 'Which handoff?',
            'Which parts are missing?', 'Please list the archived batches.', 'Review the new BOM.',
            'Which purchase lines have replies?', 'List all completed purchases.',
        ):
            with self.subTest(question=q):
                self.assert_veto(q)

    def test_standalone_imperatives_and_inverted_predicates(self):
        for q in (
            '库房那边办利索一下。', '请把外采还没关闭的都结掉。', '复核新版 BOM。', '仓库完成吧。',
            '哪些外采的回复没有空着？', '采购没有未完成的有哪些？',
            'Please complete the warehouse step.', 'Can you pull changes?', 'Please archive changes.',
            'Could you review the revised BOM?', 'Which purchases are not incomplete?',
            'List the purchases where responses are not empty.',
        ):
            with self.subTest(question=q):
                self.assert_veto(q)

    def test_unrecognized_middle_modifiers_are_not_stripped(self):
        for q in (
            '这次 BOM 调整涉及哪些需要复查的液压备料条目？', '外采里示例甲的货哪些没有应答？',
            '归档里三月份存的有几批？', '有效备料行和待确认事项各有多少？', '项目ＸＸＸ有几行在用的备料？',
            'Which purchasing lines have we had no word about from the Demo-A team?',
            'How many decisions on job Demo-B are we waiting to get confirmed?',
            'How many active brass prep rows are there?', 'Which purchase rows are unfinished and unanswered?',
            'Which BOM components have no matching catalog entry in the Example-C assembly?',
            'What edits came through with the live refresh and the latest archive?',
        ):
            with self.subTest(question=q):
                self.assert_veto(q)

    def test_normalization_and_unknown_intent(self):
        self.assertTrue(candidate_allowed('  ＢＯＭ 换版后，哪些备料行得重验？  ', 'bom_review_candidates'))
        self.assertTrue(candidate_allowed('Which purchase lines aren’t finished?', 'unfinished_purchases'))
        for intent in ('clarify', 'read', 'A', '', None):
            self.assertFalse(candidate_allowed(READS['unanswered_purchases'][0], intent))
        for q in ('', None, '仓库\n完成了吗', '仓库' * 200 + '完成了吗？'):
            self.assertFalse(candidate_allowed(q, 'warehouse_status'))


if __name__ == '__main__':
    unittest.main()
