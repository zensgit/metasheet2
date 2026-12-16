"""Offline transport, model switch and failure recovery tests (no customer records)."""
import hashlib
import http.client
import json
import contextlib
import io
import runpy
import socket
import sys
import tempfile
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
CHAT = {'adapter': 'loopback', 'model': 'test-vote', 'port': 11111}
BRIEF = 'Qian procurement brief v1. Return one permitted action sentence for this category.\n"soon"'


def payload(model):
    return dict(model=model, messages=[dict(role='user', content=BRIEF)], max_tokens=768)


def reply(token='A'):
    return dict(model=CHAT['model'], choices=[dict(message=dict(content=token), finish_reason='stop')],
                usage=dict(prompt_tokens=10, completion_tokens=1))


def text(result):
    return result['choices'][0]['message']['content']



def synthetic_baseline(work):
    fixture = Path(work) / 'baseline.json'
    rows = [{'id': f'case-{i:03d}', 'question': f'Synthetic evaluation item {i}?'} for i in range(200)]
    data = json.dumps(rows).encode()
    fixture.write_bytes(data)
    return dict(baseline=fixture, sha256=hashlib.sha256(data).hexdigest())


class Adapters(unittest.TestCase):
    def test_config_cannot_override_endpoints_or_impersonate_a_reserved_model(self):
        for config in [None, {}, {'adapter': 'cloud'}, {**CHAT, 'url': 'invalid'},
                       {**CHAT, 'port': True}, {**CHAT, 'port': 65536}, {**CHAT, 'port': 80},
                       {**CHAT, 'model': models.INJECTED_MODEL}, {**CHAT, 'model': models.TFIDF_MODEL},
                       {**CHAT, 'model': 'not/a/model'}, {**CLASSIFIER, 'extra': 'key'}]:
            with self.assertRaises(ValueError):
                models.adapter(config)
        self.assertIsInstance(models.configured(), models.LocalTfidf)
        self.assertEqual(models.adapter(CHAT).evidence_alias, 'loopback')

    def test_caller_cannot_select_another_model_or_add_context(self):
        for bad in [payload('another'), {**payload(models.INJECTED_MODEL), 'adapter': 'tfidf'},
                    {**payload(models.INJECTED_MODEL), 'messages': [dict(role='user', content=BRIEF, data='row')]}]:
            with self.assertRaises(ValueError):
                validated_prompt(bad, models.INJECTED_MODEL)

    @patch.object(http.client, 'HTTPConnection')
    def test_pinned_server_uses_common_business_rules(self, http):
        conn = http.return_value
        resp = conn.getresponse.return_value
        resp.status = 200
        gate = models.Gateway(models.adapter(CHAT))
        for q, expected in [('采购里还有哪些没回复？', 'unanswered_purchases'), ('按供应商分组统计未回复的采购项', 'clarify')]:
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
                gate.complete(*board_task('本项目的采购进度怎样？'))
        self.assertEqual(http.return_value.request.call_count, 6)

    @patch.object(http.client, 'HTTPConnection')
    def test_protocol_failure_never_echoes_response(self, http):
        conn = http.return_value
        conn.getresponse.side_effect = models.http.client.BadStatusLine('private response')
        with self.assertRaisesRegex(RuntimeError, '^Unavailable$') as captured:
            models.adapter(CHAT).chat('synthetic', 4)
        self.assertTrue(captured.exception.__suppress_context__)
        conn.close.assert_called_once()

    def test_an_outage_stops_requests_and_probes_after_cooldown(self):
        provider = Mock(model='fake')
        provider.infer.side_effect = [TimeoutError(), TimeoutError(), TimeoutError(), ('C', {})]
        clock = Mock(return_value=0)
        gate = models.Gateway(provider, clock)
        task = board_task('有效备料记录合计多少条？')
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


    def test_input_limit_does_not_disable_provider(self):
        request = Mock(side_effect=[
            {'model_alias': models.INJECTED_MODEL}, [{'is_processing': False}],
            {'prompt': ''}, {'tokens': [1]*97},
        ] * 3)
        gate = models.Gateway(models.InjectedChat(request))
        for _ in range(3):
            with self.assertRaises(models.UnsupportedTask):
                gate.complete(*board_task('外购件有答复了吗？'))
        self.assertEqual(gate.failures, 0)
        self.assertEqual(request.call_count, 12)

    def test_injection_checks_identity_capacity_and_vote(self):
        task = board_task('有效备料记录合计多少条？')
        request = Mock(return_value={'model_alias': 'other'})
        provider = models.InjectedChat(request)
        with self.assertRaises(ValueError):
            provider.infer(*task)
        self.assertEqual(request.call_count, 1)
        metadata = {'model_alias': models.INJECTED_MODEL}
        request.side_effect = [metadata, [{'is_processing': True}]]
        with self.assertRaises(models.UnsupportedTask):
            provider.infer(*task)
        request.side_effect = [metadata, [{'is_processing': False}], {'prompt': 'rendered'},
                               {'tokens': [1]*96}, {**reply('C'), 'model': models.INJECTED_MODEL}]
        self.assertEqual(provider.infer(*task)[0], 'C')
        self.assertEqual(request.call_args.args[0], 'complete')
        self.assertEqual(request.call_args.args[1]['max_tokens'], 1)

    @patch.object(http.client, 'HTTPConnection', side_effect=AssertionError('unexpected request'))
    def test_classifier_is_local_and_cannot_invent_advice(self, _http):
        gate = models.Gateway(models.configured())
        for labels in [BRIEF_ACTIONS['soon'], VIEW_LABELS, BRIEF_ACTIONS['waiting']]:
            with self.assertRaises(models.UnsupportedTask):
                gate.complete(labels, 'unsupported')
        self.assertEqual(gate.failures, 0)
        self.assertEqual(text(gate.complete(*board_task('本项目现在有几条有效备料记录？'))), 'active_rows')
        self.assertEqual(text(gate.complete(*board_task('zyx987'))), 'clarify')

    def test_final_veto_applies_even_when_a_model_predicts_a_read(self):
        for q, token in [('跨项目合并统计有效行数', 'C'), ('帮我勾选仓库已完成。', 'K'),
                         ('只查供应商“示例甲”的未完成采购', 'B')]:
            self.assertEqual(decode(*board_task(q), token), 'clarify')
        self.assertEqual(decode(*board_task('采购还有哪些未回复？'), 'A'), 'unanswered_purchases')

    def test_independent_benchmark_is_pinned_and_distinct(self):
        with tempfile.TemporaryDirectory() as work:
            spec = synthetic_baseline(work)
            fixture = spec['baseline']
            benchmark = CAPTURE['benchmark']
            rows = benchmark(fixture, spec['sha256'], 200)
            self.assertEqual(len(rows), 200)
            self.assertFalse(set(q for _, q in rows) & {q for group in models.PROTOTYPES.values() for q in group})
            for path, digest, count in [(None, None, 200), (fixture, 'f'*64, 200),
                                        (fixture, spec['sha256'], 199)]:
                with self.assertRaises(ValueError):
                    benchmark(path, digest, count)
            bad = json.loads(fixture.read_bytes())
            bad[1]['question'] = bad[0]['question'].upper() + '!'
            raw = json.dumps(bad).encode()
            fixture.write_bytes(raw)
            with self.assertRaisesRegex(ValueError, 'repeated question'):
                benchmark(fixture, hashlib.sha256(raw).hexdigest(), 200)

    @patch.object(http.client, 'HTTPConnection', side_effect=AssertionError('unexpected request'))
    def test_local_profile_switch_and_revert_without_a_listener(self, http):
        script = str(ROOT / 'qian-local-adapter.py')
        with patch.object(Path, 'read_text', return_value=json.dumps(CHAT)):
            for args, expected in [([], models.TFIDF_MODEL), (['--profile', 'example.json'], 'loopback'),
                                   ([], models.TFIDF_MODEL)]:
                out = io.StringIO()
                with patch.object(sys, 'argv', [script, '--check', *args]), contextlib.redirect_stdout(out):
                    runpy.run_path(script, run_name='__main__')
                self.assertEqual(out.getvalue().strip(), expected)
        http.assert_not_called()

    def test_local_handler_rejects_extra_data_and_unsupported_tasks(self):
        module = runpy.run_path(str(ROOT / 'qian-local-adapter.py'))
        handler = object.__new__(module['Handler'])
        handler.path = '/v1/chat/completions'
        handler.server = Mock(gateway=models.Gateway(models.configured()))
        handler.respond = Mock()
        for obj, status in [(payload('other'), 400), (payload(models.TFIDF_MODEL), 503)]:
            body = json.dumps(obj).encode()
            handler.rfile = io.BytesIO(body)
            handler.headers = {'Content-Length': str(len(body))}
            handler.do_POST()
            self.assertEqual(handler.respond.call_args.args[0], status)
        handler.respond.reset_mock()
        handler.path = '/unexpected'
        handler.do_POST()
        self.assertEqual(handler.respond.call_args.args[0], 400)

        with tempfile.TemporaryDirectory() as work:
            out = Path(work) / 'run.json'
            spec = synthetic_baseline(work)
            provider = Mock(evidence_alias='test')
            provider.infer.side_effect = socket.timeout()
            with self.assertRaises(SystemExit):
                CAPTURE['capture'](provider, out, **spec)
            results = json.loads(out.read_text())['responses']
            self.assertEqual(len(results), 3)
            self.assertTrue(all(x['timeout'] and not x['available'] for x in results))
            with self.assertRaises(FileExistsError):
                CAPTURE['capture'](provider, out, **spec)
            self.assertEqual(provider.infer.call_count, 3)


if __name__ == '__main__':
    unittest.main()
