"""State questions require independent confirmation and preserve the read boundary."""
import unittest
from unittest.mock import Mock

from qian_board import local_board_intent, state_read
from qian_confidence import Decision, Resolver
from qian_context import focus_read
from qian_models import Gateway
from qian_probe_client import Vote
from qian_semantics import BOARD_LABELS, board_task
from qian_vectors import Match


class StateRead(unittest.TestCase):
    def setUp(self):
        self.index, self.probe = Mock(), Mock()
        self.provider = Mock(model='synthetic')
        self.lexicon = frozenset({'这次'})
        self.router = Resolver(self.index, self.probe, self.lexicon)
        self.gateway = Gateway(self.provider, resolver=self.router)

    def evidence(self, key, support=.85, margin=.55, similarity=.96, nearest=None):
        intent = BOARD_LABELS[key]
        self.index.lookup.return_value = Match(intent, similarity, .55, 4, nearest or intent, .8)
        self.probe.predict.return_value = Vote(intent, support, margin)
        return intent

    def decide(self, question):
        local = local_board_intent(*board_task(question), semantic=True, lexicon=self.lexicon)
        return self.router.resolve(question, local)

    def test_provider_may_confirm_only_the_original_state(self):
        for key, q in (
            ('I', '哪些零件没建主数据所以取数失败了？'),
            ('I', 'Which parts failed to load because their master records were missing?'),
            ('D', '待确认数麻烦看下'),
            ('J', '能看一下目前承接这单的部门吗？'),
            ('E', '档案里留了几批？'),
        ):
            with self.subTest(question=q):
                expected = self.evidence(key)
                self.assertEqual(self.decide(q), Decision(None, 'model'))
                for token in (key, 'Z', 'A'):
                    self.provider.infer.return_value = token, {}
                    reply = self.gateway.complete(*board_task(q))
                    self.assertEqual(reply['choices'][0]['message']['content'],
                                     expected if token == key else 'clarify')

    def test_confidence_alone_is_not_enough(self):
        q = '哪些零件没建主数据所以取数失败了？'
        for params in ({'support': .48}, {'margin': .14}, {'similarity': .91}, {'nearest': 'live_changes'}):
            self.evidence('I', **params)
            self.assertEqual(self.decide(q).intent, 'clarify')
        self.evidence('I')
        self.probe.predict.return_value = Vote('live_changes', .97, .81)
        self.assertEqual(self.decide(q).intent, 'clarify')
        self.assertIsNone(state_read(q, None))

    def test_no_extended_ballot_for_a_filter_action_or_second_read(self):
        label = self.evidence('I')
        for q in (
            '取数失败的是哪些零件？',
            '哪些零件不是没有主档？',
            '哪里还有没建档的零件？',
            'Which parts are missing data in their master records?',
            'Which components on the second prep line failed the catalog lookup because their master records are missing?',
            '哪些轴套没建主数据所以取数失败了？',
            '哪些零件没建主数据所以取数失败了？再查下采购。',
            '哪些零件没建主数据所以取数失败了，给它们建个档。',
            '另一个项目哪些零件没建主数据所以取数失败了？',
            'Which parts failed to load because their master records were missing for Delta?',
        ):
            with self.subTest(question=q):
                self.assertEqual(self.decide(q).intent, 'clarify')
                self.assertEqual(self.router.reviewed_vote(q, label), 'clarify')
        self.provider.infer.assert_not_called()

    def test_local_rules_do_not_bypass_scope_on_agreement(self):
        for key, q in (
            ('D', '报一下我负责的未决事项数。'),
            ('D', '未决事项数和备料总行数分别是多少？'),
            ('I', '帮忙重新取数看看哪些零件没有对应的主数据。'),
            ('I', '哪些零件因为取数失败没有找到主数据？'),
            ('I', '零件主档里没找到哪些轴承？'),
            ('I', 'Why are records missing from the part master?'),
            ('I', 'Which components are not missing from the part master?'),
            ('I', 'Register every part missing from the part master.'),
            ('J', '这单目前的接手部门里是哪位同事在办？'),
            ('C', '这批包装材料的有效备料行总行数是多少？'),
        ):
            with self.subTest(question=q):
                self.evidence(key)
                self.assertEqual(self.decide(q).intent, 'clarify')
        self.provider.infer.assert_not_called()

    def test_department_lookup_cannot_answer_a_request_for_a_person(self):
        self.evidence('J')
        self.assertEqual(self.decide('Who in the current owner department is responsible?').intent, 'clarify')

    def test_review_advice_is_distinct_from_the_candidate_list(self):
        self.evidence('F')
        for q in ('这批 BOM 改版值得再复核吗？', '有必要复核改版 BOM 上的行吗？',
                  'Should we double-check the revised BOM?', 'Is the new BOM worth another review?'):
            self.assertEqual(self.decide(q), Decision('clarify', 'boundary'))
        self.index.lookup.assert_not_called()
        self.assertEqual(self.decide('BOM 变更后待复核的有哪些？').intent, 'bom_review_candidates')

    def test_reporting_context_does_not_hide_scope(self):
        self.evidence('C')
        self.assertEqual(self.decide('我给项目负责人报个规模，当前有效备料总共几行？').intent, 'active_rows')
        self.assertEqual(self.decide('我给项目负责人报个规模，另一个项目有效备料总共几行？').intent, 'clarify')
        self.assertEqual(focus_read('I missed the shift meeting. Which department has this job?'),
                         'Which department has this job?')


if __name__ == '__main__':
    unittest.main()
