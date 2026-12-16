"""Offline transport, model switch and failure recovery tests (no customer records)."""
import hashlib
import http.client
import json
import re
import runpy
import socket
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import qian_models as models
from qian_semantics import (
    BRIEF_ACTIONS, VIEW_LABELS,
    board_task, decode, validated_prompt,
)

ROOT = Path(__file__).resolve().parent
CAPTURE = runpy.run_path(str(ROOT / 'qian-p41-capture.py'))
CLASSIFIER = {'adapter': 'tfidf'}
CHAT = {'adapter': 'loopback', 'model': 'example/local:1.0', 'port': 12345}
BRIEF = 'Qian procurement brief v1. Return one permitted action sentence for this category.\n"soon"'


def payload(model):
    return dict(model=model, messages=[dict(role='user', content=BRIEF)], max_tokens=768)


def reply(token='A'):
    return dict(model=CHAT['model'], choices=[dict(message=dict(content=token), finish_reason='stop')],
                usage=dict(prompt_tokens=10, completion_tokens=1))


def text(result):
    return result['choices'][0]['message']['content']


class Adapters(unittest.TestCase):
    def test_config_cannot_introduce_arbitrary_endpoints_or_impersonate_495(self):
        for config in [None, {}, {'adapter': 'cloud'}, {**CHAT, 'url': 'https://example.invalid'},
                       {**CHAT, 'port': True}, {**CHAT, 'port': 65536}, {**CHAT, 'port': 80},
                       {**CHAT, 'model': models.ALIAS}, {**CLASSIFIER, 'extra': 'key'}]:
            with self.assertRaises(ValueError):
                models.adapter(config)
        self.assertEqual(models.adapter({'adapter': 'deepseek-495'}).model, models.ALIAS)
        self.assertRegex(models.adapter(CHAT).evidence_alias, '^loopback-[a-f0-9]{16}$')

    def test_caller_cannot_select_another_model_or_add_context(self):
        for bad in [payload('another'), {**payload(models.ALIAS), 'adapter': 'tfidf'},
                    {**payload(models.ALIAS), 'messages': [dict(role='user', content=BRIEF, data='row')]}]:
            with self.assertRaises(ValueError):
                validated_prompt(bad, models.ALIAS)

    @patch.object(http.client, 'HTTPConnection')
    def test_pinned_server_uses_common_business_rules(self, http):
        conn = http.return_value
        resp = conn.getresponse.return_value
        resp.status = 200
        gate = models.Gateway(models.adapter(CHAT))
        for q, expected in [('哪些采购没回复？', 'unanswered_purchases'), ('按供应商分组列出未回复的采购', 'clarify')]:
            resp.read.return_value = json.dumps(reply()).encode()
            self.assertEqual(text(gate.complete(*board_task(q))), expected)
        http.assert_called_with('127.0.0.1', CHAT['port'], timeout=12)
        method, path, body, headers = conn.request.call_args.args
        self.assertEqual((method, path), ('POST', '/v1/chat/completions'))
        self.assertEqual(headers, {'Content-Type': 'application/json'})
        self.assertEqual(json.loads(body)['model'], CHAT['model'])
        resp.read.return_value = json.dumps(reply('请')).encode()
        self.assertEqual(text(gate.complete(*validated_prompt(payload(CHAT['model']), CHAT['model']))),
                         BRIEF_ACTIONS['soon'][1])
        self.assertEqual(conn.close.call_count, 3)

    @patch.object(http.client, 'HTTPConnection')
    def test_bad_responses_fail_closed_with_no_redirect_or_retry(self, http):
        response = http.return_value.getresponse.return_value
        for status, body in [(302, reply()), (200, reply('A B')), (200, reply('B extra')),
                             (200, {**reply(), 'model': 'wrong'}), (200, {**reply(), 'usage': {}}),
                             (200, {**reply(), 'choices': reply()['choices'] * 2})]:
            response.status = status
            response.read.return_value = json.dumps(body).encode()
            gate = models.Gateway(models.adapter(CHAT))
            with self.assertRaises((ValueError, KeyError)):
                gate.complete(*board_task('采购情况如何？'))
        self.assertEqual(http.return_value.request.call_count, 6)

    def test_an_outage_stops_requests_and_probes_after_cooldown(self):
        provider = Mock(model='fake')
        provider.infer.side_effect = [TimeoutError(), TimeoutError(), TimeoutError(), ('C', {})]
        clock = Mock(return_value=0)
        gate = models.Gateway(provider, clock)
        task = board_task('本项目有效记录总数？')
        for _ in range(3):
            with self.assertRaises(TimeoutError):
                gate.complete(*task)
        clock.return_value = 29.9
        with self.assertRaises(models.CoolingDown):
            gate.complete(*task)
        self.assertEqual(provider.infer.call_count, 3)
        clock.return_value = 30
        self.assertEqual(text(gate.complete(*task)), 'active_rows')
        self.assertEqual(gate.failures, 0)

    @patch.object(models, 'transport_495')
    def test_input_limit_does_not_disable_provider(self, transport):
        transport.return_value.side_effect = [
            {'model_alias': models.MODEL_FILE}, [{'is_processing': False}], {'prompt': ''}, {'tokens': [1]*97},
        ] * 3
        gate = models.Gateway(models.DeepSeek495())
        for _ in range(3):
            with self.assertRaises(models.UnsupportedTask):
                gate.complete(*board_task('采购回话了吗？'))
        self.assertEqual(gate.failures, 0)

    @patch.object(models, 'transport_495', side_effect=AssertionError('495 is not a fallback'))
    def test_classifier_is_local_and_cannot_invent_advice(self, _transport):
        gate = models.Gateway(models.adapter(CLASSIFIER))
        for labels in [BRIEF_ACTIONS['soon'], VIEW_LABELS, BRIEF_ACTIONS['waiting']]:
            with self.assertRaises(models.UnsupportedTask):
                gate.complete(labels, 'unsupported')
        self.assertEqual(gate.failures, 0)
        self.assertEqual(text(gate.complete(*board_task('这个项目现在还有多少条有效备料明细？'))), 'active_rows')
        self.assertEqual(text(gate.complete(*board_task('123456789xyz'))), 'clarify')

    def test_final_veto_applies_even_when_a_model_predicts_a_read(self):
        for q, token in [('多个项目的有效记录总数有多少？', 'C'), ('把仓库完成那一栏勾上吧。', 'K'),
                         ('列出供应商“星河”的采购未完成项', 'B')]:
            self.assertEqual(decode(*board_task(q), token), 'clarify')
        self.assertEqual(decode(*board_task('还有哪些采购没回复？'), 'A'), 'unanswered_purchases')

    def test_training_examples_do_not_duplicate_reviewed_suite(self):
        def questions(name):
            data = (ROOT / 'fixtures' / name).read_bytes()
            return {re.sub(r'[\W_]', '', r['question'].casefold()) for r in json.loads(data)}
        self.assertEqual(hashlib.sha256(CAPTURE['CASES'].read_bytes()).hexdigest(), CAPTURE['CASE_DIGEST'])
        test = questions('qian-p41-standard.json')
        self.assertEqual(len(test), 200)
        self.assertFalse(test & questions('qian-assistant-model-cases.json'))

    @unittest.skipUnless(hasattr(socket, 'AF_UNIX'), 'Requires unix sockets')
    def test_local_profile_can_start_and_revert_without_accessing_live_services(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as temp:
            work = Path(temp)
            for script in ('qian-deepseek-495.py', 'qian_models.py', 'qian_semantics.py', 'qian_board.py',
                           'qian_concepts.py', 'qian_read_scope.py', 'qian_context.py'):
                shutil.copyfile(ROOT / script, work / script)
            (work / 'fixtures').mkdir()
            shutil.copy(ROOT / 'fixtures/qian-assistant-model-cases.json', work / 'fixtures')
            profile = work / 'local.json'
            profile.write_text(json.dumps(CLASSIFIER))
            cmd = [sys.executable, str(work / 'qian-deepseek-495.py')]
            for args, expected in [(['--profile', str(profile)], models.TFIDF_MODEL), ([], models.ALIAS)]:
                self.assertEqual(subprocess.check_output(cmd + args + ['--check'], text=True).strip(), expected)
                endpoint = work / 'qian.sock'
                endpoint.unlink(missing_ok=True)
                process = subprocess.Popen(cmd + args, stdout=subprocess.DEVNULL)
                try:
                    end = time.monotonic() + 4
                    while not endpoint.is_socket() and time.monotonic() < end:
                        time.sleep(0.02)
                    with socket.socket(socket.AF_UNIX) as sock:
                        sock.settimeout(3)
                        sock.connect(str(endpoint))
                        # A TF-IDF request can never invoke 495 after reverting.
                        # Brief generation is unsupported for TF-IDF.
                        raw = json.dumps(payload(models.TFIDF_MODEL)).encode()
                        sock.sendall(b'POST /v1/chat/completions HTTP/1.0\r\nContent-Length: '
                                     + str(len(raw)).encode() + b'\r\n\r\n' + raw)
                        response = http.client.HTTPResponse(sock)
                        response.begin()
                        self.assertEqual(response.status, 503 if args else 400)
                finally:
                    process.terminate()
                    process.wait(timeout=4)

    def test_capture_counts_timeouts_stops_on_open_and_preserves_evidence(self):
        with tempfile.TemporaryDirectory() as work:
            out = Path(work) / 'run.json'
            provider = Mock(evidence_alias='test')
            provider.infer.side_effect = socket.timeout()
            with self.assertRaises(SystemExit):
                CAPTURE['capture'](provider, out)
            results = json.loads(out.read_text())['responses']
            self.assertEqual(len(results), 3)
            self.assertTrue(all(x['timeout'] and not x['available'] for x in results))
            with self.assertRaises(FileExistsError):
                CAPTURE['capture'](provider, out)
            self.assertEqual(provider.infer.call_count, 3)


if __name__ == '__main__':
    unittest.main()
