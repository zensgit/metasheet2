"""Paired, label-free synthetic benchmark. Never use a local board prediction here."""
import argparse
import hashlib
import json
import re
import time
from pathlib import Path, PureWindowsPath

from qian_models import MODEL_FILE, completion, transport_495
from qian_semantics import BOARD_LABELS

FIXTURE = Path(__file__).parent / 'fixtures/qian-p50-blind.json'
SHA256 = '2e5c3254b441152ffb806cdba69ec502bf01c38ce5e13547eaa4880eb7ee6ff3'
P53_FIXTURE = FIXTURE.with_name('qian-p53-blind.json')
P53_SHA256 = 'f21a53c96a3e4793301292396126b7181d48588e738a4785a3c2feb5c777965e'
VOCABULARY = ''.join(BOARD_LABELS)
MODELS = {
    'qwen25': ('Qwen2.5-1.5B-Instruct-4bit', '8b403126fc14f14cfc99bb4cfa72ecbc129ea677',
               '0979f33d1bc58afcf696d13f57977644e7b11a6f0eec3e631d8e9463d18c0717'),
    'qwen3': ('Qwen3-4B-Instruct-2507-4bit', '50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b',
              '2a73c6c248601ab904e035548abd8e6abb65ea27dcb5f342fb0a8910eb44173f'),
}
PROMPT = (
    '备料看板，每题独立分类，按顺序只输出{n}个字母。当前项目只读：'
    'A采购未回复 B采购未完成 C有效备料行数 D待确认数 E归档批数 F改版复核 '
    'G现场刷新差异 H归档快照差异 I缺档零件 J交接部门 K仓库完成 '
    'Z歧义/多问/操作/决策/筛选/跨项目/其他。问题：'
)


def inputs(path=FIXTURE, digest=SHA256):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('Packet digest mismatch')
    return [(row['id'], row['question']) for row in json.loads(data)]


def prepare(rows):
    questions = [q for _, q in rows]
    return PROMPT.format(n=len(rows)) + json.dumps(questions, ensure_ascii=False)


def decode_batch(letters, count):
    if not isinstance(letters, str) or len(letters) != count or not re.fullmatch('[A-KZ]+', letters):
        raise ValueError('Malformed answer')
    return [BOARD_LABELS[letter] for letter in letters]


class Pinned495:
    def __init__(self):
        self.request = transport_495()

    def ready(self):
        alias = self.request('/props')['model_alias']
        if PureWindowsPath(alias).name != MODEL_FILE:
            raise ValueError('Unexpected model')
        slots = self.request('/slots')
        if len(slots) != 1:
            raise ValueError('Unexpected slot count')
        self.model = alias
        return not slots[0]['is_processing']

    def infer(self, content, count):
        grammar = 'root ::= ' + ' '.join(['[' + VOCABULARY + ']'] * count)
        body = dict(messages=[dict(role='user', content=content)], model=self.model,
                    chat_template_kwargs={'enable_thinking': False}, temperature=0,
                    grammar=grammar, cache_prompt=True, stream=False, max_tokens=count)
        return completion(self.request('/v1/chat/completions', body, timeout=480), self.model)


def provider(key, model_dir):
    if key == '495':
        return Pinned495()
    from qian_mlx import MlxLetters
    name, revision, digest = MODELS[key]
    path = model_dir / name / revision
    checksum = hashlib.sha256()
    with (path / 'model.safetensors').open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            checksum.update(chunk)
    if checksum.hexdigest() != digest:
        raise ValueError('Model digest mismatch')
    return MlxLetters(path)


def plan(rows, size, key, digest=SHA256):
    for start in range(0, len(rows), size):
        block = rows[start:start + size]
        prompt = prepare(block)
        identity = dict(model=key, packet=digest, ids=[k for k, _ in block],
                        promptSha256=hashlib.sha256(prompt.encode()).hexdigest())
        yield identity, prompt


def capture(key, engine, output, resume=False, size=10, *, p53=False):
    if p53:
        if key != '495' or size != 1:
            raise ValueError('P5.3 requires one question per 495 call')
        requests = list(plan(inputs(P53_FIXTURE, P53_SHA256), 1, key, P53_SHA256))
    else:
        requests = list(plan(inputs(), size, key))
    completed = []
    if resume:
        completed = [json.loads(line) for line in output.read_text().splitlines()]
        if len(completed) > len(requests):
            raise ValueError('Unexpected records')
        for row, (identity, _) in zip(completed, requests):
            if any(row[k] != value for k, value in identity.items()):
                raise ValueError('Inconsistent checkpoint')
    with output.open('a' if resume else 'x', encoding='utf-8') as stream:
        for index, (identity, prompt) in enumerate(requests[len(completed):], len(completed) + 1):
            if key == '495':
                # Yield to interactive work. A paused or busy slot is never a prediction.
                while output.with_suffix('.pause').exists() or not engine.ready():
                    time.sleep(2)
            n = len(identity['ids'])
            start = time.monotonic()
            try:
                letters, usage = engine.infer(prompt, n)
                intents = decode_batch(letters, n)
                row = dict(**identity, intents=intents, usage=usage, available=True)
            except (OSError, ValueError, LookupError, RuntimeError) as error:
                row = dict(**identity, intents=['clarify'] * n, available=False, error=type(error).__name__)
            row['batchMs'] = round(1000 * (time.monotonic() - start), 3)
            print(json.dumps(row, ensure_ascii=False), file=stream, flush=True)
            print(index, row['available'], row['batchMs'], flush=True)
            completed.append(row)
            if len(completed) >= 3 and not any(r['available'] for r in completed[-3:]):
                raise SystemExit('Three consecutive failures; checkpoint saved')
            if key == '495' and index < len(requests):
                time.sleep(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', choices=['495', *MODELS], required=True)
    parser.add_argument('--model-dir', type=Path, default=Path.home() / '.cache/qian-eval-models')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--single', action='store_true', help='Send one question per request after a synthetic warm-up')
    parser.add_argument('--p53', action='store_true', help='Use the pinned P5.3 packet, with --model 495 --single')
    args = parser.parse_args()
    if args.p53 and (not args.single or args.model != '495'):
        parser.error('P5.3 requires --model 495 --single')
    engine = provider(args.model, args.model_dir)
    if args.single:
        if args.model == '495':
            while args.output.with_suffix('.pause').exists() or not engine.ready():
                time.sleep(2)
        engine.infer(prepare([('pilot', 'List the active prep rows.')]), 1)
    capture(args.model, engine, args.output, args.resume, size=1 if args.single else 10, p53=args.p53)
