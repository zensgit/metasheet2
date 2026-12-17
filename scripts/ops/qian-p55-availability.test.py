"""Exercise the HTTP bridge and local capture without a socket or a model."""
import hashlib
import io
import json
import runpy
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from qian_confidence import Resolver
from qian_probe_client import Vote
from qian_semantics import TEMPLATES
from qian_vectors import Match


QUESTION = 'Which department is responsible?'
PURCHASE = '采购还没回复的明细有哪些？'
BOUNDARY = '请把仓库标为已完成。'
FAILURE = 'private synthetic runtime detail'


class Availability(unittest.TestCase):
    def setUp(self):
        with patch.object(sys, 'path', sys.path.copy()):
            self.bridge = runpy.run_path(str(Path(__file__).with_name('qian-deepseek-495.py')))
        self.gateway = self.bridge['gateway']
        self.provider = self.gateway.provider = Mock(model='synthetic')
        self.index, self.probe = Mock(), Mock()
        self.gateway.resolver = Resolver(self.index, self.probe)
        label = 'handoff_status'
        self.index.lookup.return_value = Match(label, .96, .35, 4, label, .8)
        self.probe.predict.return_value = Vote(label, .75, .5)

    def post(self, question):
        prefix = 'synthetic board template'
        content = prefix + '\n' + json.dumps(question)
        body = json.dumps(dict(messages=[dict(role='user', content=content)],
                               model=self.provider.model, max_tokens=1)).encode()
        headers = f'POST /v1/chat/completions HTTP/1.0\r\nContent-Length: {len(body)}\r\n\r\n'
        request, output, logs = Mock(), io.BytesIO(), io.StringIO()
        request.makefile.return_value = io.BytesIO(headers.encode() + body)
        request.sendall.side_effect = output.write
        with patch.dict(TEMPLATES, {hashlib.sha256(prefix.encode()).hexdigest(): 'board'}), \
                redirect_stdout(logs):
            self.bridge['Handler'](request, ('local', 0), None)
        header, _, raw = output.getvalue().partition(b'\r\n\r\n')
        for value in (question, FAILURE):
            self.assertNotIn(value, logs.getvalue())
        return int(header.split()[1]), json.loads(raw)

    def test_index_and_probe_failures_are_503_before_slot_or_provider(self):
        with self.bridge['SLOT']:
            for component, question in ((self.index.lookup, QUESTION), (self.probe.predict, PURCHASE)):
                with self.subTest(question=question):
                    component.side_effect = RuntimeError(FAILURE)
                    self.assertEqual(self.post(question), (503, {'error': 'Classifier unavailable'}))
                    component.side_effect = None
        self.assertEqual(self.index.lookup.call_count, 2)
        self.probe.predict.assert_called_once_with(PURCHASE)
        self.provider.infer.assert_not_called()
        self.assertEqual((self.gateway.failures, self.gateway.retry_after), (0, 0))

    def test_boundary_is_a_valid_clarification_even_if_classifier_is_down(self):
        self.index.lookup.side_effect = RuntimeError(FAILURE)
        status, response = self.post(BOUNDARY)
        self.assertEqual(status, 200)
        self.assertEqual(response['choices'][0]['message']['content'], 'clarify')
        self.assertEqual(response['usage'], {'prompt_tokens': 0, 'completion_tokens': 0})
        self.index.lookup.assert_not_called()
        self.probe.predict.assert_not_called()
        self.provider.infer.assert_not_called()

    def test_first_healthy_request_succeeds_after_failure(self):
        self.probe.predict.side_effect = [TimeoutError(FAILURE), self.probe.predict.return_value]
        self.assertEqual(self.post(QUESTION)[0], 503)
        status, response = self.post(QUESTION)
        self.assertEqual(status, 200)
        self.assertEqual(response['choices'][0]['message']['content'], 'handoff_status')
        self.assertEqual(self.probe.predict.call_count, 2)
        self.provider.infer.assert_not_called()

    def test_capture_counts_classifier_outage_as_unavailable_local(self):
        observe = runpy.run_path(str(Path(__file__).with_name('qian-p46-capture.py')))['observe']
        self.probe.predict.side_effect = RuntimeError(FAILURE)
        logs = io.StringIO()
        with redirect_stdout(logs):
            outage = observe(self.gateway, 'test1', QUESTION)
            clarification = observe(self.gateway, 'test2', BOUNDARY)
        for row, available in ((outage, False), (clarification, True)):
            self.assertEqual((row['source'], row['intent'], row['available']), ('local', 'clarify', available))
            self.assertGreaterEqual(row['clientMs'], row['latencyMs'])
        self.assertEqual(logs.getvalue().strip(), 'test1 ClassifierUnavailable')
        self.provider.infer.assert_not_called()


if __name__ == '__main__':
    unittest.main()
