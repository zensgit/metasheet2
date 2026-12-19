"""Offline HTTP tests for the model center's local-only board selection."""
import hashlib
import io
import json
import runpy
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import qian_models as models
from qian_confidence import Decision, Resolver
from qian_probe_client import Vote
from qian_semantics import TEMPLATES
from qian_vectors import Match

QUESTION = '作废行不算，咱还有多少行备料明细'
BOARD = 'synthetic board template'
VIEW = 'synthetic view template'


class ModelSelection(unittest.TestCase):
    def setUp(self):
        with patch.object(sys, 'path', sys.path.copy()):
            self.bridge = runpy.run_path(str(Path(__file__).with_name('qian-local-adapter.py')))
        self.gateway = models.Gateway(models.LoopbackChat(models.CHAT_MODEL, 11111))
        self.index, self.probe = Mock(), Mock()
        self.gateway.resolver = Resolver(self.index, self.probe)
        self.vote('active_rows')

    def vote(self, label):
        self.index.lookup.return_value = Match(label, .96, .35, 4, label, .8)
        self.probe.predict.return_value = Vote(label, .75, .5)

    def post(self, question=QUESTION, prefix=BOARD, model='qian-local-v1', **extra):
        content = prefix + '\n' + json.dumps(question)
        payload = dict(messages=[dict(role='user', content=content)], model=model, max_tokens=768, **extra)
        data = json.dumps(payload).encode()
        headers = f'POST /v1/chat/completions HTTP/1.0\r\nContent-Length: {len(data)}\r\n\r\n'
        request, output, logs = Mock(), io.BytesIO(), io.StringIO()
        request.makefile.return_value = io.BytesIO(headers.encode() + data)
        request.sendall.side_effect = output.write
        templates = {hashlib.sha256(BOARD.encode()).hexdigest(): 'board',
                     hashlib.sha256(VIEW.encode()).hexdigest(): 'view'}
        with patch.dict(TEMPLATES, templates), redirect_stdout(logs), \
                patch.object(models.http.client, 'HTTPConnection') as transport, \
                patch.object(self.gateway, 'complete') as complete, \
                patch.dict(self.bridge['Handler'].do_POST.__globals__, SLOT=Mock()) as runtime:
            self.bridge['Handler'](request, ('local', 0), SimpleNamespace(gateway=self.gateway))
            runtime['SLOT'].acquire.assert_not_called()
            complete.assert_not_called()
            transport.assert_not_called()
        header, _, raw = output.getvalue().partition(b'\r\n\r\n')
        self.assertNotIn(str(question), logs.getvalue())
        return int(header.split()[1]), json.loads(raw)

    def assert_local(self, result, intent):
        status, body = result
        self.assertEqual(status, 200)
        self.assertEqual(body['model'], 'qian-local-v1')
        self.assertEqual(body['choices'][0]['message']['content'], intent)
        self.assertEqual(body['usage'], dict(prompt_tokens=0, completion_tokens=0))

    def test_only_board_and_purchase_intents_use_the_local_classifier(self):
        self.assert_local(self.post(), 'active_rows')
        self.vote('unanswered_purchases')
        self.assert_local(self.post('采购还没回复的明细有哪些？'), 'unanswered_purchases')
        self.assertEqual(self.index.lookup.call_count, 2)
        self.assertEqual(self.probe.predict.call_count, 2)

    def test_no_model_vote_on_abstention_and_no_mutation(self):
        self.assert_local(self.post('请把仓库标为已完成。'), 'clarify')
        with patch.object(self.gateway.resolver, 'resolve', return_value=Decision(None, 'model')):
            self.assert_local(self.post(), 'clarify')
        self.assertEqual((self.gateway.failures, self.gateway.retry_after), (0, 0))

    def test_classifier_outage_is_not_a_clarification(self):
        self.index.lookup.side_effect = RuntimeError()
        self.assertEqual(self.post(), (503, {'error': 'Classifier unavailable'}))

    def test_alias_requires_chat_bridge_and_installed_resolver(self):
        with patch.object(self.gateway, 'resolver', None):
            self.assertEqual(self.post()[0], 400)
        with patch.object(self.gateway, 'provider', Mock(model='other')):
            self.assertEqual(self.post()[0], 400)
        with self.assertRaises(ValueError):
            models.LoopbackChat('qian-local-v1', 12345)
        self.index.lookup.assert_not_called()

    def test_non_board_and_unrecognized_requests_are_rejected_before_classification(self):
        with patch.object(self.gateway, 'local_suggestion') as local:
            for prefix, value in [('Qian general chat v1.', dict(question='What is BOM?', history=[])),
                                  ('Qian procurement brief v1. Return one permitted action sentence for this category.', 'soon'),
                                  (VIEW, 'How many rows?'), ('custom', 'hello'), (BOARD, dict(question=QUESTION))]:
                with self.subTest(prefix=prefix):
                    self.assertEqual(self.post(value, prefix)[0], 400)
            self.assertEqual(self.post(model='qian-local-v2')[0], 400)
            self.assertEqual(self.post(context={})[0], 400)
            local.assert_not_called()

    def test_default_bridge_retains_its_model_name(self):
        self.assert_local(self.post(), 'active_rows')
        status, body = self.post(model=models.CHAT_MODEL)
        self.assertEqual((status, body['model']), (200, models.CHAT_MODEL))
        self.assertEqual(self.gateway.provider.model, models.CHAT_MODEL)


if __name__ == '__main__':
    unittest.main()
