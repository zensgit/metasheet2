"""Local Qian adapters. Model selection belongs to the operator, never the question."""
import http.client
import json
import math
import re
import time
from collections import Counter

from qian_board import local_board_intent
from qian_concepts import ballot_domain
from qian_semantics import (
    BOARD_LABELS, PURCHASE_LABELS, PURCHASE_PROMPT,
    GeneralChat, board_question, chat_text, choices_for, decode, inference_prompt,
)

INJECTED_MODEL = 'local-injected'
TFIDF_MODEL = 'qian-tfidf-v1'
CHAT_MODEL = 'qian-chat-v1'
LOCAL_ALIAS = 'qian-local-v1'
CHAT_SYSTEM = (
    '你是小千，按用户语言简短回答，最多80字。可解释、起草。无看板或实时数据、无工具，'
    '不得编造事实或声称已操作。查项目实际数据请切回看板查询。'
)

# Small, independent synthetic prototypes. Never train on the benchmark or on user questions.
PROTOTYPES = {
    'unanswered_purchases': ('本单有哪些外购项尚未回复', '采购未答复清单', 'purchases awaiting a reply'),
    'unfinished_purchases': ('还没完成采购的配件清单', '有哪些外购材料尚未采购', 'unfinished purchase lines'),
    'active_rows': ('看板里的有效备料明细行数', '本项目有几条有效备料记录', 'number of active preparation rows'),
    'pending_decisions': ('待确认的备料项还有多少行', '尚未决定自制或外购的条目数', 'items awaiting confirmation'),
    'archive_batches': ('本项目保存过多少个归档批次', '列出归档批次', 'list the archived batches'),
    'bom_review_candidates': ('改版后哪些零件需要复核', '物料清单变更后待核对的部件', 'recheck after a BOM revision'),
    'live_changes': ('现场刷新变更了哪些备料项', '最近一次现场更新差异', 'changes since the live refresh'),
    'archive_changes': ('归档快照之间变动了什么', '比较前两份存档的差异', 'compare archived snapshots'),
    'missing_components': ('哪些部件还缺少档案', '未建档的零件明细', 'components missing catalog entries'),
    'handoff_status': ('有哪些部门已交接', '查看各部门的移交进度', 'department handoff status'),
    'warehouse_status': ('仓库完成了多少项', '查看仓库办理进度', 'warehouse completion status'),
}

class UnsupportedTask(ValueError):
    """A local capability or input limit, not a fault of the provider."""


class CoolingDown(RuntimeError):
    """No upstream request has been made."""


class ClassifierUnavailable(RuntimeError):
    """Local classification failed before a provider vote was allowed."""


def completion(reply, model):
    if reply['model'] != model or len(reply['choices']) != 1:
        raise ValueError()
    choice = reply['choices'][0]
    if not isinstance(choice['message']['content'], str):
        raise ValueError('Missing text')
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


def compact_prompt(labels, prompt):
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


class InjectedChat:
    """Explicit, in-process callback. No implicit transport."""
    model = INJECTED_MODEL
    evidence_alias = INJECTED_MODEL

    def __init__(self, request):
        if not callable(request):
            raise TypeError('A local callback is required')
        self.request = request

    def infer(self, labels, prompt):
        request = self.request
        model = request('metadata')['model_alias']
        if model != self.model:
            raise ValueError('Unexpected model')
        slots = request('capacity')
        if len(slots) != 1:
            raise RuntimeError()
        if slots[0]['is_processing']:
            raise UnsupportedTask('Slot busy')
        chat = {'messages': [{'role': 'user', 'content': compact_prompt(labels, prompt)}],
                'chat_template_kwargs': {'enable_thinking': False}}
        rendered = request('render', chat)['prompt']
        tokens = request('tokenize', {'content': rendered, 'add_special': False, 'parse_special': True})['tokens']
        if len(tokens) > 96:
            raise UnsupportedTask()
        grammar = 'root ::= [' + model_letters(labels, prompt) + ']'
        reply = request('complete', dict(chat, model=model, temperature=0,
                        stream=False, cache_prompt=True, max_tokens=1, grammar=grammar), timeout=58)
        return completion(reply, model)


class LoopbackChat:
    """An explicitly pinned local OpenAI-compatible server. No redirects, proxy or keys."""

    def __init__(self, model, port):
        if (not isinstance(model, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}', model)
                or model in (INJECTED_MODEL, TFIDF_MODEL, LOCAL_ALIAS) or type(port) is not int or not 1024 <= port <= 65535):
            raise ValueError()
        self.model = model
        self.port = port
        self.evidence_alias = 'loopback'

    def infer(self, labels, prompt):
        # Use the same closed vocabulary even for servers without grammar support.
        if isinstance(labels, list):
            content = prompt + '\n只回答以下合适建议的首字：' + ' '.join(labels)
        else:
            content = inference_prompt(labels, prompt)
        return self.chat(content, 4)

    def chat(self, content, limit, grammar=None):
        body = dict(model=self.model, messages=[{'role': 'user', 'content': content}],
                    temperature=0, stream=False, max_tokens=limit)
        if grammar is not None:
            body['grammar'] = grammar
        return completion(self._request(body, 12), self.model)

    def general_chat(self, task):
        # A classification-only deployment cannot opt into a transcript by accident.
        if self.model != CHAT_MODEL:
            raise UnsupportedTask()
        messages = [{'role': 'system', 'content': CHAT_SYSTEM}]
        for question, answer in task.history:
            messages.extend([{'role': 'user', 'content': question}, {'role': 'assistant', 'content': answer}])
        messages.append({'role': 'user', 'content': task.question})
        reply = self._request(dict(model=self.model, messages=messages, temperature=0,
                                   stream=False, max_tokens=task.limit), 228)
        answer, usage = completion(reply, self.model)
        choice = reply['choices'][0]
        if choice['finish_reason'] != 'stop' or choice['message'].get('tool_calls'):
            raise UnsupportedTask()
        return chat_text(answer, 1200), usage

    def _request(self, body, timeout):
        body = json.dumps(body)
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        try:
            conn.request('POST', '/v1/chat/completions', body, {'Content-Type': 'application/json'})
            response = conn.getresponse()
            if response.status != 200:
                raise ValueError()
            raw = response.read(16385)
            if len(raw) > 16384:
                raise ValueError()
            return json.loads(raw)
        except http.client.HTTPException:
            # Protocol errors may contain response bytes from a local server.
            raise RuntimeError('Unavailable') from None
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
        docs = [(features(question), intent)
                for intent, examples in PROTOTYPES.items() for question in examples]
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
    if config == {'adapter': 'tfidf'}:
        return LocalTfidf()
    if config.get('adapter') == 'loopback' and set(config) == {'adapter', 'model', 'port'}:
        return LoopbackChat(config['model'], config['port'])
    raise ValueError('Unknown Qian adapter or unsupported configuration')


def configured(profile=None):
    """Local inference is opt-in. Without a profile use only built-in prototypes."""
    if profile is None:
        return LocalTfidf()
    return adapter(json.loads(profile.read_text(encoding='utf-8')))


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
            # Chat never enters classification or changes its circuit breaker.
            if labels is not None or not isinstance(self.provider, LoopbackChat):
                raise UnsupportedTask()
            return self.response(*self.provider.general_chat(prompt))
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
