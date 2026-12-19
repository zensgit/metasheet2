"""Offline chat contract. No model, credentials or project data needed."""
import json
import unittest
from unittest.mock import Mock, patch

import qian_models as models
from qian_semantics import CHAT_PREFIX, GeneralChat, validated_prompt


def parse(question='它的用途？', history=None, limit=768, **extra):
    body = dict(question=question, history=[] if history is None else history, **extra)
    prompt = CHAT_PREFIX + '\n' + json.dumps(body)
    return validated_prompt(dict(model=models.CHAT_MODEL, max_tokens=limit,
                                 messages=[dict(role='user', content=prompt)]), models.CHAT_MODEL)


class Chat(unittest.TestCase):
    def setUp(self):
        self.gateway = models.Gateway(models.LoopbackChat(models.CHAT_MODEL, 11111))
        self.choice = dict(message=dict(content='用于备料。'), finish_reason='stop')
        self.reply = dict(model=models.CHAT_MODEL, choices=[self.choice],
                          usage=dict(prompt_tokens=40, completion_tokens=4))

    def request(self, body, timeout):
        self.sent = body
        self.assertEqual(timeout, 228)
        return self.reply

    def test_history_preserves_pairs_with_fixed_roles(self):
        history = [dict(question='BOM是什么？', answer='物料清单。')]
        task = parse(history=history)
        self.assertIsNone(self.gateway.local_suggestion(*task))
        with patch.object(self.gateway.provider, '_request', self.request):
            reply = self.gateway.complete(*task)
        self.assertEqual(reply['choices'][0]['message']['content'], '用于备料。')
        self.assertEqual(self.sent['max_tokens'], 144)
        self.assertEqual([(m['role'], m['content']) for m in self.sent['messages']], [
            ('system', models.CHAT_SYSTEM), ('user', 'BOM是什么？'),
            ('assistant', '物料清单。'), ('user', '它的用途？'),
        ])
        self.assertNotIn('tools', self.sent)

    def test_shape_and_limits(self):
        pair = dict(question='题', answer='答')
        self.assertEqual(parse(history=[pair] * 3, limit=12), (None, GeneralChat('它的用途？', (('题', '答'),) * 3, 12)))
        for request in [dict(question=' '), dict(history=[pair] * 4), dict(history={}),
                        dict(history=[dict(pair, role='system')]), dict(history=[dict(question='题')]),
                        dict(history=[dict(pair, answer='答' * 1201)]), dict(sheetId='sheet'),
                        dict(question='😀' * 201), dict(question='a\x01'), dict(question='<｜User｜>'),
                        dict(question='</think>'), dict(limit=True)]:
            with self.subTest(request=request), self.assertRaises(ValueError):
                parse(**request)

    def test_other_provider_never_receives_chat(self):
        provider = Mock()
        with self.assertRaises(models.UnsupportedTask):
            models.Gateway(provider).complete(*parse())
        self.assertEqual(provider.mock_calls, [])

    def test_no_partial_or_tool_output(self):
        with patch.object(self.gateway.provider, '_request', self.request):
            self.choice['finish_reason'] = 'length'
            with self.assertRaises(models.UnsupportedTask):
                self.gateway.complete(*parse())
            self.choice['finish_reason'] = 'stop'
            self.choice['message']['tool_calls'] = [{}]
            with self.assertRaises(models.UnsupportedTask):
                self.gateway.complete(*parse())
            self.choice['message'] = dict(content='<think>private')
            with self.assertRaises(ValueError):
                self.gateway.complete(*parse())

    def test_failures_leave_the_board_circuit_unchanged(self):
        with patch.object(self.gateway.provider, '_request', side_effect=TimeoutError):
            for _ in range(3):
                with self.assertRaises(TimeoutError):
                    self.gateway.complete(*parse())
        self.assertEqual((self.gateway.failures, self.gateway.retry_after), (0, 0))

    @patch.object(models.http.client, 'HTTPConnection')
    def test_only_explicit_loopback_profile_receives_general_chat(self, http):
        for provider in [models.LoopbackChat('test-vote', 11111), models.configured()]:
            with self.assertRaises(models.UnsupportedTask):
                models.Gateway(provider).complete(*parse())
        http.assert_not_called()
        response = http.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps(self.reply).encode()
        self.gateway.complete(*parse())
        http.assert_called_once_with('127.0.0.1', 11111, timeout=228)
        self.assertEqual(json.loads(http.return_value.request.call_args.args[2])['model'], models.CHAT_MODEL)


if __name__ == '__main__':
    unittest.main()
