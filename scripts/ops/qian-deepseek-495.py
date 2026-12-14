"""Forward only Qian's question-only prompts to the Mac's existing 495 transport."""
import hashlib
import json
import os
import re
import socketserver
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path, PureWindowsPath

sys.path.insert(0, str(Path.home() / '.agents/skills/deepseek-495/scripts'))
from keychain495 import request

ALIAS = 'deepseek-v4.1-flash-495'
MODEL_FILE = 'DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf'
SLOT = threading.Lock()
# Bind to the question-only templates in stock-preparation-intent.ts and
# routes/business-assistant.ts. Unknown templates, including row prompts, fail closed.
TEMPLATES = {
    'de1c70d168c2a1f0cfb5a3bf59e0a1b0c298787f305890e50eb51214070fdc9d': 'board',
    '305a842e3f786cce65d062b1203b0d92afc255e939fd21f84469bee4e3c0a65a': 'view',
}
BOARD_LABELS = dict(zip('ABCDEFGHIJKZ', (
    'unanswered_purchases', 'unfinished_purchases', 'active_rows', 'pending_decisions',
    'archive_batches', 'bom_review_candidates', 'live_changes', 'archive_changes',
    'missing_components', 'handoff_status', 'warehouse_status', 'clarify',
)))
VIEW_LABELS = {'A': 'view_count', 'B': 'blank_table', 'Z': 'clarify'}
BOARD_PROMPT = '分类: A未回复/no reply B未标记采购完成/not marked purchased C有效行数 D待确认 E归档批数 F改版复核 G现场变更 H归档差异 I缺件 J交接 K仓库完成 Z其他、写入、附加条件或歧义。只答字母：'
VIEW_PROMPT = '仅分类 A当前视图记录总数 B设计空白表 Z其他、含筛选或复制数据。只答字母：'


def validated_prompt(body):
    if set(body) != {'messages', 'model', 'max_tokens'} or body['model'] != ALIAS:
        raise ValueError()
    messages = body['messages']
    if not isinstance(messages, list) or len(messages) != 1 or messages[0].get('role') != 'user':
        raise ValueError()
    prompt = messages[0]['content']
    prefix, _, encoded = prompt.rpartition('\n')
    kind = TEMPLATES[hashlib.sha256(prefix.encode()).hexdigest()]
    question = json.loads(encoded)
    if not isinstance(question, str) or not 0 < len(question.strip()) <= 1000:
        raise ValueError()
    if type(body['max_tokens']) is not int or body['max_tokens'] < 1:
        raise ValueError()
    if kind == 'board':
        return BOARD_LABELS, BOARD_PROMPT + encoded
    if kind == 'view':
        return VIEW_LABELS, VIEW_PROMPT + encoded
    raise ValueError()


def checked_intent(intent, question):
    # Never turn a decision, mutation or extra scope into a broader read.
    if re.search(
        r'应该|建议|值得|下单|补货|库存|库里|跨项目|几个项目|上回|昨天|按供应商|只看|统一填|勾去掉|删除|写入|修改'
        r'|\b(should|reorder|short on|clear|delete|update|overdue|first \w+|last (row|week|time)|across|check off)\b',
        question, re.I,
    ):
        return 'clarify'
    if intent not in ('unanswered_purchases', 'unfinished_purchases'):
        return intent
    reply = re.search(r'回[应复音话信答]|答复|反馈|答信|\b(repl\w+|respons\w*|respond\w*|answer\w*|feedback)\b', question, re.I)
    completion = re.search(r'完成|完结|办完|勾选|做完|\b(complet\w*|finish\w*|marked|checked|done|outstanding)\b', question, re.I)
    if intent == 'unanswered_purchases' and reply and not completion:
        return intent
    if intent == 'unfinished_purchases' and completion and not reply:
        return intent
    return 'clarify'


def complete(labels, prompt):
    props = request('/props')
    model = props['model_alias']
    if PureWindowsPath(model).name != MODEL_FILE:
        raise ValueError()
    slots = request('/slots')
    if len(slots) != 1 or slots[0]['is_processing']:
        raise RuntimeError()
    chat = {'messages': [{'role': 'user', 'content': prompt}],
            'chat_template_kwargs': {'enable_thinking': False}}
    rendered = request('/apply-template', chat)['prompt']
    tokens = request('/tokenize', {'content': rendered, 'add_special': False, 'parse_special': True})['tokens']
    # Reject requests that cannot fit the synchronous staging latency budget.
    if len(tokens) > 96:
        raise ValueError()
    reply = request('/v1/chat/completions', dict(chat, model=model, temperature=0,
                    stream=False, max_tokens=3, grammar="root ::= [" + "".join(labels) + "]"), timeout=58)
    choice = reply['choices'][0]
    if reply['model'] != model or choice['finish_reason'] != 'stop':
        raise ValueError()
    text = labels[choice['message']['content'].strip()]
    if labels is BOARD_LABELS:
        question = json.loads(prompt[len(BOARD_PROMPT):])
        text = checked_intent(text, question)
    usage = {k: reply['usage'][k] for k in ('prompt_tokens', 'completion_tokens')}
    return {'model': ALIAS, 'choices': [{'message': {'role': 'assistant', 'content': text},
            'finish_reason': 'stop', 'index': 0}], 'usage': usage}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, status, data):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if self.path != '/v1/chat/completions' or not 0 < length <= 16384:
                raise ValueError()
            labels, prompt = validated_prompt(json.loads(self.rfile.read(length)))
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError):
            return self.respond(400, {'error': 'Unsupported assistant request'})
        if not SLOT.acquire(blocking=False):
            return self.respond(503, {'error': 'Busy'})
        started = time.monotonic()
        kind = 'board' if labels is BOARD_LABELS else 'view'
        try:
            result = complete(labels, prompt)
            print(time.strftime('%FT%T'), kind, result['usage'], round(time.monotonic()-started, 2), flush=True)
            self.respond(200, result)
        except Exception as error:
            print(time.strftime('%FT%T'), kind, type(error).__name__, flush=True)
            self.respond(503, {'error': 'Model unavailable'})
        finally:
            SLOT.release()


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(10)
        return conn, addr


if __name__ == '__main__':
    os.umask(0o077)
    root = Path(__file__).resolve().parent
    endpoint = root / 'qian.sock'
    endpoint.unlink(missing_ok=True)
    with Server(str(endpoint), Handler) as server:
        server.serve_forever()
