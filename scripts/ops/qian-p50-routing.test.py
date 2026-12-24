"""Exercise Board routing with synthetic questions, a mock index and a mock provider."""
import json
import unittest
from pathlib import Path
from dataclasses import replace
from unittest.mock import Mock, patch

from qian_confidence import Decision, Resolver
from qian_models import ClassifierUnavailable, CoolingDown, Gateway, LocalTfidf, model_letters
from qian_semantics import BRIEF_ACTIONS, PURCHASE_LABELS, VIEW_LABELS, board_task
from qian_vectors import Match


ACTIVE = 'active_rows'
PENDING = 'pending_decisions'
INDIRECT = 'How many prep rows remain in force?'
EXPLICIT = '这单的有效备料行有几条？'
STRONG = Match(intent=ACTIVE, similarity=.94, support=.70, margin=.25, agreement=3, nearest=ACTIVE)
USAGE = {'prompt_tokens': 21, 'completion_tokens': 1}


def content(reply):
    return reply['choices'][0]['message']['content']


class OfflineBoard(unittest.TestCase):
    def test_current_plan_and_catalog_reads_are_distinct_from_writes(self):
        gate = Gateway(LocalTfidf())
        for question, expected in [
            ('本次现场刷新计划是什么状态？', 'live_changes'),
            ('How many lines does the current refresh proposal include?', 'live_changes'),
            ('物料清单中哪些部件没有零件库记录？', 'missing_components'),
            ('现在就执行本次现场刷新计划。', 'clarify'),
            ('帮我把 BOM 中没有物料库记录的部件建档。', 'clarify'),
            ('Which lines in the current refresh plan belong to another project?', 'clarify'),
        ]:
            with self.subTest(question=question):
                task = board_task(question)
                self.assertEqual(content(gate.local_suggestion(*task) or gate.complete(*task)), expected)

    def test_offline_routing_on_the_synthetic_packet(self):
        gate = Gateway(LocalTfidf())
        cases = json.loads(Path(__file__).with_name('fixtures').joinpath('qian-p50-blind.json').read_bytes())
        self.assertEqual(len(cases), 500)
        correct = 0
        for case in cases:
            task = board_task(case['question'])
            actual = content(gate.local_suggestion(*task) or gate.complete(*task))
            if case['expectedIntent'] == 'clarify':
                self.assertEqual(actual, 'clarify', case['id'])
            correct += actual == case['expectedIntent']
        self.assertGreaterEqual(correct / len(cases), .95)


class Routing(unittest.TestCase):
    def setUp(self):
        self.index = Mock(spec=['lookup'])
        self.index.lookup.return_value = STRONG
        self.resolver = Resolver(self.index)
        self.provider = Mock(model='synthetic', infer=Mock(return_value=('C', USAGE)))
        self.gateway = Gateway(self.provider, clock=lambda: 100, resolver=self.resolver)

    def test_boundaries_do_not_reach_the_index_or_provider(self):
        for q in ('请把仓库标为已完成。', '本周未回复的采购有几条？', 'How many active rows in other projects?',
                  '昨儿完成的仓库那块能不能帮我查下', '我们组采购还没完成的有哪些',
                  'Is the warehouse checkbox ticked for my department?',
                  'Compare the latest two snapshots for a single material.',
                  '给我看另外两份项目的BOM缺件情况', '只看售后组的归档批次数',
                  'Give me the active row count in our department.',
                  '请归档后把这份交给采购部', '请保存最新归档快照'):
            with self.subTest(q=q):
                self.assertEqual(self.resolver.resolve(q, 'clarify'), Decision('clarify', 'boundary'))
                self.assertEqual(content(self.gateway.local_suggestion(*board_task(q))), 'clarify')
        self.index.lookup.assert_not_called()
        self.provider.infer.assert_not_called()

    def test_conflicting_vector_cannot_substitute_its_own_read(self):
        self.index.lookup.return_value = replace(STRONG, intent=PENDING, nearest=PENDING)
        self.assertEqual(self.resolver.resolve(EXPLICIT, ACTIVE), Decision(ACTIVE, 'rules'))
        self.assertEqual(content(self.gateway.local_suggestion(*board_task(EXPLICIT))), ACTIVE)
        # Simulate an overly broad local hit, contradicted by strong evidence.
        with patch('qian_confidence.candidate_allowed', return_value=False):
            self.assertEqual(self.resolver.resolve(EXPLICIT, ACTIVE), Decision('clarify', 'conflict'))
            self.assertEqual(content(self.gateway.local_suggestion(*board_task(EXPLICIT))), 'clarify')
        self.provider.infer.assert_not_called()

    def test_all_strong_thresholds_are_inclusive_and_independent(self):
        self.assertEqual(self.resolver.resolve(INDIRECT, None), Decision(ACTIVE, 'semantic'))
        reply = self.gateway.local_suggestion(*board_task(INDIRECT))
        self.assertEqual(content(reply), ACTIVE)
        self.assertEqual(reply['usage'], {'prompt_tokens': 0, 'completion_tokens': 0})
        for change in (dict(similarity=.9399), dict(support=.6999), dict(margin=.2499),
                       dict(agreement=2), dict(nearest=PENDING), dict(intent=PENDING)):
            with self.subTest(change=change):
                self.index.lookup.return_value = replace(STRONG, **change)
                self.assertEqual(self.resolver.resolve(INDIRECT, None), Decision(None, 'model'))
                self.assertIsNone(self.gateway.local_suggestion(*board_task(INDIRECT)))
        self.provider.infer.assert_not_called()

    def test_strong_abstention_or_no_valid_evidence_stays_local(self):
        self.index.lookup.return_value = replace(STRONG, intent='clarify', nearest='clarify')
        self.assertEqual(self.resolver.resolve(INDIRECT, None), Decision('clarify', 'semantic'))
        self.assertEqual(content(self.gateway.local_suggestion(*board_task(INDIRECT))), 'clarify')
        for q, prediction in (
            ('备料有几行？', STRONG),
            (INDIRECT, replace(STRONG, similarity=.8999)),
            (INDIRECT, replace(STRONG, intent=PENDING, nearest=PENDING)),
            (INDIRECT, replace(STRONG, similarity=.90, intent=PENDING, nearest='warehouse_status')),
        ):
            with self.subTest(q=q, prediction=prediction):
                self.index.lookup.return_value = prediction
                self.assertEqual(self.resolver.resolve(q, None), Decision('clarify', 'insufficient'))
                self.assertEqual(content(self.gateway.local_suggestion(*board_task(q))), 'clarify')
        self.provider.infer.assert_not_called()

    def test_medium_match_requires_one_possible_read(self):
        self.index.lookup.return_value = replace(STRONG, similarity=.90)
        with patch('qian_confidence.candidate_allowed', side_effect=lambda _q, name: name in (ACTIVE, PENDING)):
            self.assertEqual(self.resolver.resolve(INDIRECT, None), Decision('clarify', 'insufficient'))
            self.assertEqual(content(self.gateway.local_suggestion(*board_task(INDIRECT))), 'clarify')
        self.provider.infer.assert_not_called()

    def test_model_vote_must_pass_both_the_menu_and_question_evidence(self):
        self.index.lookup.return_value = replace(STRONG, similarity=.90)
        task = board_task(INDIRECT)
        # D is in the model menu, yet the question asks about active rows.
        self.assertIn('D', model_letters(*task))
        for token, decoded, expected in (
            ('C', ACTIVE, ACTIVE), ('D', PENDING, 'clarify'),
            ('K', 'clarify', 'clarify'), ('Z', 'clarify', 'clarify'),
        ):
            with self.subTest(token=token):
                self.provider.infer.reset_mock()
                self.provider.infer.return_value = token, USAGE
                self.assertIsNone(self.gateway.local_suggestion(*task))
                self.provider.infer.assert_not_called()
                with patch.object(self.resolver, 'reviewed_vote', wraps=self.resolver.reviewed_vote) as review:
                    reply = self.gateway.complete(*task)
                    review.assert_called_once_with(INDIRECT, decoded)
                self.assertEqual((content(reply), reply['usage']), (expected, USAGE))
                self.provider.infer.assert_called_once_with(*task)
        self.assertEqual(self.index.lookup.call_count, 4)

    def test_purchase_ballot_is_reviewed_after_decoding(self):
        q = '答复这一列，这单外采有哪些是空白？'
        task = board_task(q)
        self.assertIs(task[0], PURCHASE_LABELS)
        name = 'unanswered_purchases'
        self.index.lookup.return_value = replace(STRONG, intent=name, nearest=name, similarity=.91)
        self.assertIsNone(self.gateway.local_suggestion(*task))
        self.provider.infer.return_value = 'A', USAGE
        with patch.object(self.resolver, 'reviewed_vote', wraps=self.resolver.reviewed_vote) as review:
            self.assertEqual(content(self.gateway.complete(*task)), name)
            review.assert_called_once_with(q, name)
        self.index.lookup.assert_called_once_with(q)
        self.provider.infer.assert_called_once_with(*task)

    def test_completed_event_and_new_instruction_are_distinct(self):
        self.index.lookup.return_value = replace(STRONG, support=.4)
        for question, intent in (
            ('最近保存的两份归档快照有什么变化？', 'archive_changes'),
            ('Which department is looking after this project?', 'handoff_status'),
            ('哪些采购项尚未得到回复？', 'unanswered_purchases'),
            ('本项目缺的零件记录有哪些，BOM 没拉下来。', 'missing_components'),
        ):
            with self.subTest(question=question):
                self.assertEqual(content(self.gateway.local_suggestion(*board_task(question))), intent)

    def test_in_progress_requires_a_vote_and_a_single_read(self):
        self.index.lookup.return_value = replace(STRONG, intent='unfinished_purchases',
                                                 nearest='unfinished_purchases', support=.55)
        task = board_task('List the lines for which procurement is still in progress.')
        self.assertIsNone(self.gateway.local_suggestion(*task))
        for vote, intent in [('A', 'clarify'), ('B', 'unfinished_purchases'), ('Z', 'clarify')]:
            self.provider.infer.return_value = vote, USAGE
            self.assertEqual(content(self.gateway.complete(*task)), intent)

    def test_index_failure_never_falls_through_to_a_model(self):
        for error in (ValueError, RuntimeError, ArithmeticError, OSError, Exception):
            with self.subTest(error=error):
                self.index.lookup.side_effect = error
                self.assertEqual(self.resolver.resolve(INDIRECT, None), Decision('clarify', 'index_error'))
                for q in (INDIRECT, EXPLICIT):
                    with self.assertRaises(ClassifierUnavailable):
                        self.gateway.local_suggestion(*board_task(q))
        self.provider.infer.assert_not_called()
        self.assertEqual(self.gateway.failures, 0)

    def test_invalid_model_output_cannot_be_used_as_a_read(self):
        self.index.lookup.return_value = replace(STRONG, similarity=.91)
        task = board_task(INDIRECT)
        self.assertIsNone(self.gateway.local_suggestion(*task))
        self.provider.infer.return_value = 'C and D', USAGE
        with self.assertRaises((KeyError, ValueError)):
            self.gateway.complete(*task)
        self.provider.infer.assert_called_once_with(*task)

    def test_provider_failure_does_not_promote_medium_prediction_or_retry(self):
        task = board_task(INDIRECT)
        self.index.lookup.return_value = replace(STRONG, similarity=.92)
        self.provider.infer.side_effect = RuntimeError('offline')
        for _ in range(3):
            self.assertIsNone(self.gateway.local_suggestion(*task))
            with self.assertRaisesRegex(RuntimeError, 'offline'):
                self.gateway.complete(*task)
        with self.assertRaises(CoolingDown):
            self.gateway.complete(*task)
        self.assertEqual(self.provider.infer.call_count, 3)
        self.index.lookup.return_value = STRONG
        self.assertEqual(content(self.gateway.local_suggestion(*task)), ACTIVE)
        self.assertEqual(self.gateway.retry_after, 130)

    def test_non_board_tasks_and_unconfigured_gateway_do_not_use_the_resolver(self):
        with patch.object(self.resolver, 'reviewed_vote') as review:
            for labels, token, expected in ((VIEW_LABELS, 'A', 'view_count'),
                                            (BRIEF_ACTIONS['soon'], '优', BRIEF_ACTIONS['soon'][0])):
                self.provider.infer.return_value = token, USAGE
                self.assertIsNone(self.gateway.local_suggestion(labels, 'sample'))
                self.assertEqual(content(self.gateway.complete(labels, 'sample')), expected)
            review.assert_not_called()
        legacy = Gateway(self.provider)
        self.assertIsNone(legacy.local_suggestion(*board_task(INDIRECT)))
        self.assertEqual(content(legacy.local_suggestion(*board_task(EXPLICIT))), ACTIVE)
        self.index.lookup.assert_not_called()


if __name__ == '__main__':
    unittest.main()
