"""P5.1 routing tests using synthetic questions and fake encoder outputs."""
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from qian_confidence import Decision, Resolver
from qian_models import ClassifierUnavailable, Gateway
from qian_probe_client import Vote
from qian_semantics import BOARD_LABELS, board_task
from qian_vectors import Match


class Routing(unittest.TestCase):
    def setUp(self):
        self.index = Mock()
        self.probe = Mock()
        self.provider = Mock(model='stub')
        self.router = Resolver(self.index, self.probe)
        self.gateway = Gateway(self.provider, resolver=self.router)
        self.question = 'Which department is responsible?'
        self.label = 'handoff_status'
        self.predict(self.label)

    def predict(self, label, support=.75, margin=.5):
        self.index.lookup.return_value = Match(label, .96, .35, 4, label, .8)
        self.probe.predict.return_value = Vote(label, support, margin)

    def test_hard_vetoes_precede_both_encoders(self):
        for q in ('请把备料快照存进去几批。', '帮我把快照存进去几批', '归档请存进去几批',
                  '按归档批次算，采购未完成的有多少行？', '按存档批次算，待确认的事项有几项？',
                  '本项目底下包装组有多少批归档？', '这个项目底下张三的采购哪些还没完成？',
                  '这个项目开始到现在张三负责的采购哪些还没完成？',
                  '我找建档的同事核下，最新现场里王工负责的哪些零件没建物料档案？',
                  '早班的仓库完成了吗？', 'Which purchases are not complete during this shift?',
                  '夜班新增的待确认有几条？', '帮我摘掉缺料标记', '把仓库完成的勾拿掉',
                  'Which decisions were added during the night shift?', '其他项目的备料一共有几行？'):
            with self.subTest(q=q):
                reply = self.gateway.local_suggestion(*board_task(q))
                self.assertEqual(reply['choices'][0]['message']['content'], 'clarify')
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()

    def test_shift_log_is_context(self):
        from qian_read_scope import out_of_scope
        self.assertFalse(out_of_scope('for the shift log, how many decisions are open?'))
        self.assertTrue(out_of_scope('how many decisions were added during the shift?'))

    def test_no_unknown_filter_even_when_both_encoders_agree(self):
        for q, label in (('Which department is handling red fasteners?', self.label),
                         ('How many undecided decisions for the east team?', 'pending_decisions'),
                         ('电机采购里哪些还得接着办的？', 'unfinished_purchases'),
                         ('电机定子是哪组经办？', self.label)):
            with self.subTest(q=q):
                self.predict(label)
                self.assertEqual(self.router.resolve(q, None), Decision('clarify', 'insufficient'))
                self.assertEqual(self.router.reviewed_vote(q, label), 'clarify')

    def test_independent_strong_agreement(self):
        args = board_task(self.question)
        self.assertIs(args[0], BOARD_LABELS)
        self.assertEqual(self.router.resolve(self.question, None), Decision(self.label, 'semantic'))
        reply = self.gateway.local_suggestion(*args)
        self.assertEqual(reply['choices'][0]['message']['content'], self.label)
        self.provider.infer.assert_not_called()

    def test_medium_support_only_votes_on_valid_menu(self):
        self.predict(self.label, .43, .14)
        args = board_task(self.question)
        self.assertIsNone(self.gateway.local_suggestion(*args))
        letter = next(k for k, v in BOARD_LABELS.items() if v == self.label)
        self.provider.infer.return_value = (letter, {})
        self.assertEqual(self.gateway.complete(*args)['choices'][0]['message']['content'], self.label)
        self.provider.infer.return_value = ('D', {})
        self.assertEqual(self.gateway.complete(*args)['choices'][0]['message']['content'], 'clarify')
        with patch('qian_confidence.model_letters', return_value='DZ'):
            self.assertEqual(self.router.resolve(self.question, None), Decision('clarify', 'insufficient'))

    def test_low_margin_and_disagreement_cannot_switch_read(self):
        self.predict(self.label, .84, .09)
        self.assertEqual(self.router.resolve(self.question, None).intent, 'clarify')
        self.predict('pending_decisions')
        self.assertEqual(self.router.resolve(self.question, self.label), Decision('clarify', 'conflict'))
        self.probe.predict.return_value = Vote(self.label, .91, .83)
        self.assertEqual(self.router.resolve(self.question, None).intent, 'clarify')

    def test_unavailable_probe_fails_closed(self):
        self.probe.predict.side_effect = RuntimeError()
        self.assertEqual(self.router.resolve(self.question, self.label), Decision('clarify', 'probe_error'))
        with self.assertRaises(ClassifierUnavailable):
            self.gateway.local_suggestion(*board_task(self.question))
        self.provider.infer.assert_not_called()
        self.assertEqual(self.gateway.failures, 0)

    def test_reference_examples_and_model_files_are_pinned(self):
        script = runpy.run_path(str(Path(__file__).with_name('qian-p51-probe.py')))
        self.assertEqual(len(script['corpus']()), 2100)
        self.assertFalse(any('p51' in name for name in script['TRAIN']))
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory)
            for name in script['FILES']:
                (model / name).write_bytes(b'bad')
            with self.assertRaisesRegex(ValueError, 'Unexpected model file'):
                script['verify_files'](model)


if __name__ == '__main__':
    unittest.main()
