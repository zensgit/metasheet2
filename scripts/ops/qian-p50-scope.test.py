"""Synthetic minimal pairs for scope that can resemble a board read."""
import unittest

from qian_read_scope import out_of_scope


class ReadScope(unittest.TestCase):
    def compare(self, *pairs):
        for plain, limited in pairs:
            with self.subTest(keep=plain):
                self.assertFalse(out_of_scope(plain))
            with self.subTest(veto=limited):
                self.assertTrue(out_of_scope(limited))

    def test_a_different_board_is_not_the_previous_snapshot(self):
        self.compare(
            ('这个单子的交接走到哪里了？', '换成另一张单子，交接走到哪里了？'),
            ('这单刚打开，库房做完了吗？', '刚才关掉的工单，库房做完了吗？'),
            ('上一个归档版本与这次的差别在哪？', '上一个查看过的项目有几份归档？'),
            ('Compare the previous snapshot to this one for our project.',
             'Compare the latest snapshots for our other packaging project.'),
            ('Which team is handling this job now?', 'Which team is handling the job we just left?'),
        )

    def test_an_owner_is_a_filter_even_after_a_question_mark(self):
        self.compare(
            ('师傅想知道，采购还有哪些没收尾？', '采购还有哪些没收尾？小乙经手的就好。'),
            ('交接环节现在归哪个组负责的？', '有几项待确认的事情是质检组负责的？'),
            ('工程组开会要用，哪些备料行要复检？', '要复检的备料行里有哪些是工程组提出的？'),
            ('备料有效行总数给班组长报一下。', '备料有效行里有多少挂在二班名下？'),
            ('仓储部门负责的工作做完了没有？', '仓储部门做完的工作里属于总装工段的有哪些？'),
        )

    def test_part_families_and_field_selection(self):
        self.compare(
            ('挑出要复查的零件。', '从要复查的零件里挑冲压件出来。'),
            ('刷新后的不同点给我看看。', '刷新后的不同点给我看看，规格之外的都不用。'),
            ('两次快照比较有哪些不同？', '两次快照比较有哪些跟图号有关的不同？'),
            ('For the assembly team briefing, how many prep rows are active?',
             'How many prep rows are active for the right-hand assembly?'),
            ('Which BOM parts have no catalog record?',
             'Which missing BOM parts belong to the gear subassembly?'),
            ('Show the latest changes to the live list.',
             'Show the latest changes affecting parts manufactured in-house.'),
            ('Which outsourced purchases have no reply?', 'Which missing components are made internally?'),
        )

    def test_reporting_context_is_distinct_from_a_time_window(self):
        self.compare(
            ('我刚接班，这单待确认事项有几项？', '这单待确认事项有几项是我接班后新增的？'),
            ('交班前得报一下数，项目一共归档了几批？', '盘点之后存进档案的有几批？'),
            ('Before handover, I need the number of pending decisions.',
             'How many pending decisions were added after handover?'),
            ('I just took over. How many items await confirmation?',
             'How many items have appeared since I took over?'),
        )

    def test_named_transfers_and_removing_a_status(self):
        self.compare(
            ('现在项目交给哪一个部门在办？', '现在项目交给制造部去办。'),
            ('这份备料流转到了哪个科室？', '这份备料转到财务科室吧。'),
            ('流程现在走到哪一步了？', '把交接流程往下推过去。'),
            ('BOM 升版后哪些备料条目标记为待复核？', '把 BOM 升版后的标记都抹掉。'),
            ('采购有哪些完成勾还没打？', '清除采购完成勾。'),
            ('Which department has the handover now?', 'Pass the handover to the quality department.'),
            ('Which items were flagged for review by the BOM revision?', 'Dismiss the BOM review flags.'),
        )

    def test_a_status_does_not_authorize_a_risk_or_release_decision(self):
        self.compare(
            ('库房这边干完没有？', '库房没干完能不能先开工？'),
            ('还等着拍板的事项一共几件？', '还等着拍板的事项里哪些有断供的风险？'),
            ('哪些备料行还是有效的？', '这些备料换版后能继续用吗？'),
            ('Is the warehouse step complete?', 'Can we go ahead while the warehouse is still working?'),
            ('How many decisions are waiting?', 'Which decisions carry a risk of delay?'),
        )

    def test_archive_history_and_empty_fields_are_read_only(self):
        self.compare(
            ('档案里一共有几批存档？', '按现在的版本存档一份吧。'),
            ('当前归档与前一份有什么差别？', '这个归档不对，帮我回滚到前一份。'),
            ('Compare the newest snapshots.', 'Roll back the latest snapshot.'),
            ('Which items have no reply entered?', 'Please enter “pending” as the purchase reply.'),
        )

    def test_issue_reference_instead_of_current_handoff(self):
        self.compare(
            ('交接会上要说项目目前到了哪个部门。', '交接会上说的那个事现在如何？'),
            ('Who has the job at this point in the handoff?', 'What happened to the issue we mentioned at handoff?'),
            ('Which team is holding the baton?', 'Is there any news about the topic discussed at handover?'),
        )

    def test_typographic_spacing_and_case_do_not_hide_a_constraint(self):
        self.assertTrue(out_of_scope('这单有效行有几条？挂在 质检 组 名 下 的。'))
        self.assertTrue(out_of_scope('Any changes for our ＯＴＨＥＲ   pilot job?'))


if __name__ == '__main__':
    unittest.main()
