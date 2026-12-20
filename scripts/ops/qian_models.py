"""Local Qian adapters. Model selection belongs to the operator, never the question."""
import hashlib
import http.client
import json
import math
import re
import sys
import time
from collections import Counter
from functools import lru_cache
from pathlib import Path, PureWindowsPath

from qian_board import local_board_intent
from qian_concepts import ballot_domain
from qian_semantics import (
    BOARD_LABELS, PURCHASE_LABELS, PURCHASE_PROMPT,
    GeneralChat, board_question, chat_text, choices_for, decode, inference_prompt,
)

ALIAS = 'deepseek-v4.1-flash-495'
LOCAL_ALIAS = 'qian-local-v1'
MODEL_FILE = 'DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf'
APPROVED_495_FILES = (
    MODEL_FILE,
    'DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ1_M-00001-of-00007.gguf',
)
TFIDF_MODEL = 'qian-tfidf-v1'
TRAINING_SHA256 = '92831f8cb650caad14a6fac72606f1d125d4dd6d692a3ba558cfa45494e83ba7'


class UnsupportedTask(ValueError):
    """A local capability or input limit, not a fault of the provider."""


class CoolingDown(RuntimeError):
    """No upstream request has been made."""


class ClassifierUnavailable(RuntimeError):
    """Local classification failed before a provider vote was allowed."""


@lru_cache(maxsize=1)
def transport_495():
    # Loaded only for 495. Other machines need no Mac keychain.
    sys.path.insert(0, str(Path.home() / '.agents/skills/deepseek-495/scripts'))
    try:
        from keychain495 import request
        return request
    finally:
        sys.path.pop(0)


def completion(reply, model):
    if reply['model'] != model or len(reply['choices']) != 1:
        raise ValueError()
    choice = reply['choices'][0]
    if choice['finish_reason'] not in ('stop', 'length'):
        raise ValueError()
    usage = {k: reply['usage'][k] for k in ('prompt_tokens', 'completion_tokens')}
    if any(type(n) is not int or n <= 0 for n in usage.values()):
        raise ValueError()
    return choice['message']['content'].strip(), usage


SHORT_LABELS = {
    'C': '有效行数', 'D': '待确认数', 'E': '归档批数', 'F': '改版复查',
    'G': '现场变化', 'H': '快照差异', 'I': '零件主档缺失', 'J': '交接进度',
    'K': '仓库完成', 'Z': '筛选/操作/其他',
}


def model_letters(labels, prompt):
    if labels is BOARD_LABELS:
        domain = ballot_domain(board_question(labels, prompt))
        if domain:
            return domain
    return ''.join(choices_for(labels))


def compact_495_prompt(labels, prompt):
    # Keep the complete JSON question separate from the trusted choices.
    content = inference_prompt(labels, prompt)
    if labels is BOARD_LABELS:
        letters = model_letters(labels, prompt)
        if len(letters) < len(labels):
            # Grammar restricts the next token. Keep the policy for Z explicit
            # even in a two-way vote, and leave the question intact.
            menu = ' '.join(letter + SHORT_LABELS[letter] for letter in letters)
            return '备料问句分类 ' + menu + '。只答字母:' + json.dumps(board_question(labels, prompt), ensure_ascii=False)
    if labels is PURCHASE_LABELS and content.startswith(PURCHASE_PROMPT):
        return '采购分类A没回复 B没完成 Z筛选/操作/其他。只答字母:' + content[len(PURCHASE_PROMPT):]
    return content


CHAT_SYSTEM = (
    '你是小千，按用户语言简短回答，最多80字。可解释、起草。无看板或实时数据、无工具，'
    '不得编造事实或声称已操作。查项目实际数据请切回看板查询。'
)


class DeepSeek495:
    model = ALIAS
    evidence_alias = ALIAS

    @staticmethod
    def _ready():
        request = transport_495()
        model = request('/props')['model_alias']
        if PureWindowsPath(model).name not in APPROVED_495_FILES:
            raise ValueError()
        slots = request('/slots')
        if len(slots) != 1:
            raise RuntimeError()
        if slots[0]['is_processing']:
            raise UnsupportedTask('Slot busy')
        return request, model

    def chat(self, task):
        request, model = self._ready()
        messages = [{'role': 'system', 'content': CHAT_SYSTEM}]
        for question, answer in task.history:
            messages.extend([{'role': 'user', 'content': question}, {'role': 'assistant', 'content': answer}])
        messages.append({'role': 'user', 'content': task.question})
        chat = dict(messages=messages, chat_template_kwargs={'enable_thinking': False})
        rendered = request('/apply-template', chat)['prompt']
        tokens = request('/tokenize', {'content': rendered, 'add_special': False, 'parse_special': True})['tokens']
        if len(tokens) + task.limit > 8192:
            raise UnsupportedTask()
        reply = request('/v1/chat/completions', dict(chat, model=model, temperature=0, stream=False,
                        cache_prompt=True, max_tokens=task.limit), timeout=228)
        answer, usage = completion(reply, model)
        choice = reply['choices'][0]
        if choice['finish_reason'] != 'stop' or choice['message'].get('tool_calls'):
            raise UnsupportedTask()
        return chat_text(answer, 1200), usage

    def infer(self, labels, prompt):
        request, model = self._ready()
        chat = {'messages': [{'role': 'user', 'content': compact_495_prompt(labels, prompt)}],
                'chat_template_kwargs': {'enable_thinking': False}}
        rendered = request('/apply-template', chat)['prompt']
        tokens = request('/tokenize', {'content': rendered, 'add_special': False, 'parse_special': True})['tokens']
        if len(tokens) > 96:
            raise UnsupportedTask()
        grammar = 'root ::= [' + model_letters(labels, prompt) + ']'
        reply = request('/v1/chat/completions', dict(chat, model=model, temperature=0,
                        stream=False, cache_prompt=True, max_tokens=1, grammar=grammar), timeout=58)
        return completion(reply, model)


class LoopbackChat:
    """An explicitly pinned local OpenAI-compatible server. No redirects, proxy or keys."""

    def __init__(self, model, port):
        if (not isinstance(model, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}', model)
                or model in (ALIAS, LOCAL_ALIAS, TFIDF_MODEL) or type(port) is not int or not 1024 <= port <= 65535):
            raise ValueError()
        self.model = model
        self.port = port
        self.evidence_alias = 'loopback-' + hashlib.sha256(model.encode()).hexdigest()[:16]

    def infer(self, labels, prompt):
        # Use the same closed vocabulary even for servers without grammar support.
        if isinstance(labels, list):
            content = prompt + '\n只回答以下合适建议的首字：' + ' '.join(labels)
        else:
            content = inference_prompt(labels, prompt)
        body = json.dumps(dict(model=self.model, messages=[{'role': 'user', 'content': content}],
                               temperature=0, stream=False, max_tokens=4))
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=12)
        try:
            conn.request('POST', '/v1/chat/completions', body, {'Content-Type': 'application/json'})
            response = conn.getresponse()
            if response.status != 200:
                raise ValueError()
            raw = response.read(16385)
            if len(raw) > 16384:
                raise ValueError()
            return completion(json.loads(raw), self.model)
        finally:
            conn.close()


def features(question):
    text = re.sub(r'[\W_]+', '', question.casefold())
    return Counter(text[i:i+n] for n in (1, 2, 3) for i in range(len(text)-n+1))


class LocalTfidf:
    """CPU-only nearest example baseline for board intent; no prose or view inference."""
    model = TFIDF_MODEL
    evidence_alias = TFIDF_MODEL

    def __init__(self):
        path = Path(__file__).resolve().parent / 'fixtures/qian-assistant-model-cases.json'
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != TRAINING_SHA256:
            raise ValueError()
        cases = json.loads(data)
        docs = [(features(c['question']), c['expectedIntent']) for c in cases]
        df = Counter(key for vec, _ in docs for key in vec)
        self.idf = {key: 1 + math.log((1 + len(docs)) / (1 + freq)) for key, freq in df.items()}
        self.docs = [(self.normalize(vec), intent) for vec, intent in docs]

    def normalize(self, vec):
        weights = {k: self.idf[k] * (1 + math.log(n)) for k, n in vec.items() if k in self.idf}
        norm = math.sqrt(sum(x*x for x in weights.values())) or 1
        return {k: v / norm for k, v in weights.items()}

    def infer(self, labels, prompt):
        try:
            question = board_question(labels, prompt)
        except ValueError as error:
            raise UnsupportedTask('Board tasks only') from error
        vec = self.normalize(features(question))
        scores = Counter()
        for doc, intent in self.docs:
            scores[intent] = max(scores[intent], sum(v * doc.get(k, 0) for k, v in vec.items()))
        (intent, top), (_, second) = scores.most_common(2)
        if top < 0.32 or top - second < 0.05:
            intent = 'clarify'
        token = next((key for key, value in labels.items() if value == intent), 'Z')
        # No language-model tokens were consumed.
        return token, dict(prompt_tokens=0, completion_tokens=0)


def adapter(config):
    if not isinstance(config, dict):
        raise ValueError()
    if config == {'adapter': 'deepseek-495'}:
        return DeepSeek495()
    if config == {'adapter': 'tfidf'}:
        return LocalTfidf()
    if config.get('adapter') == 'loopback' and set(config) == {'adapter', 'model', 'port'}:
        return LoopbackChat(config['model'], config['port'])
    raise ValueError('Unknown Qian adapter or unsupported configuration')


class Gateway:
    """No automatic cross-provider retry. Existing UI falls back to local reads."""

    def __init__(self, provider, clock=time.monotonic, *, resolver=None):
        self.provider = provider
        self.clock = clock
        self.resolver = resolver
        self.failures = 0
        self.retry_after = 0

    def local_suggestion(self, labels, prompt):
        if isinstance(prompt, GeneralChat):
            return None
        # No provider call, reservation of the inference slot or change to the
        # circuit. The backend still authenticates, rate limits and audits.
        intent = local_board_intent(labels, prompt, semantic=getattr(self.resolver, 'probe', None) is not None,
                                    lexicon=getattr(self.resolver, 'lexicon', None))
        if self.resolver is not None and (labels is BOARD_LABELS or labels is PURCHASE_LABELS):
            decision = self.resolver.resolve(board_question(labels, prompt), intent)
            if decision.source in ('index_error', 'probe_error'):
                raise ClassifierUnavailable()
            intent = decision.intent
        if intent is not None:
            return self.response(intent, {'prompt_tokens': 0, 'completion_tokens': 0})

    def complete(self, labels, prompt):
        if isinstance(prompt, GeneralChat):
            # No classification, business dispatch or fallback provider. Chat
            # failures must not open the circuit for short P6.1 votes.
            if labels is not None or not isinstance(self.provider, DeepSeek495):
                raise UnsupportedTask()
            return self.response(*self.provider.chat(prompt))
        if self.clock() < self.retry_after:
            raise CoolingDown()
        try:
            token, usage = self.provider.infer(labels, prompt)
            text = decode(labels, prompt, token)
            if labels is BOARD_LABELS and token not in model_letters(labels, prompt):
                text = 'clarify'
            if self.resolver is not None and (labels is BOARD_LABELS or labels is PURCHASE_LABELS):
                text = self.resolver.reviewed_vote(board_question(labels, prompt), text)
        except UnsupportedTask:
            raise
        except Exception:
            self.failures += 1
            if self.failures >= 3:
                self.retry_after = self.clock() + 30
            raise
        self.failures = 0
        self.retry_after = 0
        return self.response(text, usage)

    def response(self, text, usage):
        return {'model': self.provider.model, 'choices': [{'message': {'role': 'assistant', 'content': text},
                'finish_reason': 'stop', 'index': 0}], 'usage': usage}
