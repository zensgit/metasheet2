"""P5.3 protocol, vocabulary integrity and bilingual read boundaries."""
import hashlib
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from qian_confidence import Decision, Resolver
from qian_models import Gateway
from qian_probe_client import Vote
from qian_read_lexicon import compile_lexicon, fragments, read_lexicon
from qian_semantics import board_task
from qian_vectors import CLASSES, Match

PROBE = runpy.run_path(str(Path(__file__).with_name('qian-p51-probe.py')))
DIRECT = runpy.run_path(str(Path(__file__).with_name('qian-p50-direct.py')))


class Reference(unittest.TestCase):
    def test_old_and_new_corpora_are_disjoint_from_the_new_packet(self):
        previous = PROBE['corpus'](1)
        current = PROBE['corpus'](2)
        self.assertEqual(current[:2100], previous)
        self.assertEqual(len(current), 3100)
        self.assertFalse(any('p53' in source for source in PROBE['reference'](2)[0]))
        for version in (True, '2', 0, 3, None):
            with self.assertRaises(ValueError):
                PROBE['reference'](version)

    def test_context_terms_do_not_count_repetition_in_one_request(self):
        self.assertEqual(list(fragments('备料行 ＬＩＳＴ！')), ['备料', '料行', 'list'])
        rows = [('list list list', 'active_rows'), ('count', 'active_rows')]
        self.assertEqual(json.loads(compile_lexicon(rows)), [])
        rows += [('count', 'active_rows'), ('count', 'pending_decisions')]
        self.assertEqual(json.loads(compile_lexicon(rows)), ['count'])
        self.assertEqual(json.loads(compile_lexicon(rows + [('count', 'clarify')] * 3)), [])

    def test_mismatched_vocabulary_is_not_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / 'read-lexicon.json').write_bytes(b'["all"]')
            with self.assertRaises(ValueError):
                read_lexicon(folder)

    def test_no_batch_or_other_provider_can_claim_a_495_single_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / 'capture'
            for model, size in [('495', 10), ('qwen3', 1)]:
                with self.assertRaises(ValueError):
                    DIRECT['capture'](model, Mock(), dest, size=size, p53=True)
            self.assertFalse(dest.exists())

    def test_sealed_runner_sends_questions_only_and_checks_resume(self):
        engine = Mock()
        engine.infer.return_value = ('C', {'prompt_tokens': 42, 'completion_tokens': 1})
        capture = DIRECT['capture']
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / 'capture'
            rows = [('q53-001', 'Active row count?')]
            with patch.dict(capture.__globals__, inputs=lambda path, digest: rows):
                capture('495', engine, dest, size=1, p53=True)
                capture('495', engine, dest, size=1, p53=True, resume=True)
                prompt = DIRECT['prepare'](rows)
                self.assertNotIn(rows[0][0], prompt)
                engine.infer.assert_called_once_with(prompt, 1)
                packet = json.loads(dest.read_text())
                self.assertEqual(packet['packet'], DIRECT['P53_SHA256'])
                self.assertEqual(packet['promptSha256'], hashlib.sha256(prompt.encode()).hexdigest())
                rows[0] = ('q53-001', 'Different question')
                with self.assertRaises(ValueError):
                    capture('495', engine, dest, size=1, p53=True, resume=True)


class Recognition(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rows = PROBE['corpus'](2)
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            payload = compile_lexicon((q, CLASSES[k]) for q, k in rows)
            (folder / 'read-lexicon.json').write_bytes(payload)
            cls.lexicon = read_lexicon(folder)

    def setUp(self):
        self.index, self.probe, self.provider = Mock(), Mock(), Mock(model='test')
        self.router = Resolver(self.index, self.probe, self.lexicon)
        self.gateway = Gateway(self.provider, resolver=self.router)

    def agree(self, name):
        self.index.lookup.return_value = Match(name, .97, .42, 5, name, .8)
        self.probe.predict.return_value = Vote(name, .91, .68)

    def answer(self, question):
        reply = self.gateway.local_suggestion(*board_task(question))
        return reply['choices'][0]['message']['content']

    def test_generic_question_versus_a_named_part(self):
        for label, clear, restricted in (
            ('active_rows', '这单的备料明细里，现在有效的有几行？',
             '这单的备料明细里，现在有效的弹簧垫圈有几行？'),
            ('warehouse_status', 'Has the warehouse finished its part of this job?',
             'Has the warehouse finished its part of this job for the washers?'),
        ):
            with self.subTest(label=label):
                self.agree(label)
                self.assertEqual(self.answer(clear), label)
                self.assertEqual(self.answer(restricted), 'clarify')
        self.provider.infer.assert_not_called()

    def test_scope_does_not_become_an_argument(self):
        for question in (
            '这单还有多少件事等着小洛确认？', '现场刷新后，装配四组的数据前后差在哪儿？',
            '备料交接目前走到哪一步了？帮我定一下接下来交给谁。',
            'How many active prep rows have we got with a blank part number?',
            'What changed in the quantity column when we refreshed the live data?',
        ):
            with self.subTest(question=question):
                self.assertEqual(self.answer(question), 'clarify')
        self.index.lookup.assert_not_called()

    def test_two_boards_partial_diffs_and_follow_up_reads(self):
        for question in (
            '现场这次拉取，交期那一栏改了什么？',
            '现场刷新后外协件的明细有哪些改动？',
            '比较这张工单和刚刚关闭的那张工单的归档差别。',
            '刷新后和之前比，挑注塑件讲就好。',
            '那张工单和手上这张工单的快照有什么差异？',
            '归档快照相比之前变了啥，另外待确认有多少行？',
        ):
            with self.subTest(question=question):
                self.assertEqual(self.answer(question), 'clarify')
        self.index.lookup.assert_not_called()
        self.agree('unfinished_purchases')
        self.assertEqual(self.answer('齿轮那几项采购哪些还没完事？'), 'clarify')
        self.assertEqual(self.answer('采购没办完的垫片还有哪些？'), 'clarify')
        self.assertEqual(self.answer('这单采购哪些还没完事？'), 'unfinished_purchases')
        self.agree('live_changes')
        self.assertEqual(self.answer('现场刷新后，明细有什么变化？'), 'live_changes')
        self.agree('archive_changes')
        self.assertEqual(self.answer('这单最新两批归档有什么差异？'), 'archive_changes')

    def test_context_never_substitutes_for_an_independent_vote(self):
        for question, label in (
            ('Which components failed the catalog lookup during the data pull?', 'missing_components'),
            ('有些料问了采购还没动静，具体是哪几项？', 'unanswered_purchases'),
        ):
            self.agree(label)
            self.assertEqual(self.answer(question), label)
            self.index.lookup.return_value = Match('clarify', .97, .42, 5, label, .8)
            self.assertEqual(self.router.resolve(question, None), Decision('clarify', 'insufficient'))
        self.provider.infer.assert_not_called()


if __name__ == '__main__':
    unittest.main()
