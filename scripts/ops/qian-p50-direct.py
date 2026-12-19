"""Compare direct letter votes on sealed synthetic questions. Offline planning is the default."""
import argparse
import hashlib
import json
import math
import os
import re
import time
from pathlib import Path

from qian_models import LoopbackChat, configured
from qian_semantics import BOARD_LABELS

FIXTURE = Path(__file__).parent / 'fixtures/qian-p50-blind.json'
SHA256 = 'b40562dc23c39cd1a7a3b6fc13ea739b2d6d2705eafc740bf43ff91c4dd29048'
VOCABULARY = ''.join(BOARD_LABELS)
MODELS = ('baseline', 'candidate-a', 'candidate-b')
PROMPT = (
    '备料看板，每题独立分类，按顺序只输出{n}个字母。当前项目只读：'
    'A采购未回复 B采购未完成 C有效备料行数 D待确认数 E归档批数 F改版复核 '
    'G现场刷新差异 H归档快照差异 I缺档零件 J交接部门 K仓库完成 '
    'Z歧义/多问/操作/决策/筛选/跨项目/其他。问题：'
)


def inputs():
    data = FIXTURE.read_bytes()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError('Packet digest mismatch')
    return [(row['id'], row['question']) for row in json.loads(data)]


def prepare(rows):
    questions = [q for _, q in rows]
    return PROMPT.format(n=len(rows)) + json.dumps(questions, ensure_ascii=False)


def decode_batch(letters, count):
    if not isinstance(letters, str) or len(letters) != count or not re.fullmatch('[A-KZ]+', letters):
        raise ValueError('Malformed answer')
    return [BOARD_LABELS[letter] for letter in letters]



class LocalBatch:
    def __init__(self, adapter):
        if not isinstance(adapter, LoopbackChat):
            raise ValueError('A local chat profile is required')
        self.adapter = adapter
        profile = json.dumps(['loopback', adapter.model, adapter.port], separators=(',', ':'))
        self.checkpoint_digest = hashlib.sha256(profile.encode()).hexdigest()

    def infer(self, content, count):
        grammar = 'root ::= ' + ' '.join(['[' + VOCABULARY + ']'] * count)
        return self.adapter.chat(content, count, grammar)


def directory_digest(folder):
    """Bind relative names and contents of all files in a trusted, immutable local bundle."""
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError('Expected a local model directory')
    digest = hashlib.sha256()
    found = False
    for entry in sorted(folder.rglob('*')):
        if entry.is_symlink():
            raise ValueError('Unexpected link in bundle')
        if entry.is_dir():
            continue
        if not entry.is_file():
            raise ValueError('Unexpected entry in bundle')
        found = True
        name = entry.relative_to(folder).as_posix().encode()
        digest.update(len(name).to_bytes(8, 'big'))
        digest.update(name)
        with entry.open('rb') as stream:
            file_digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1 << 20), b''):
                file_digest.update(chunk)
            digest.update(file_digest.digest())
    if not found:
        raise ValueError('Empty local model bundle')
    return digest.hexdigest()


def local_engine(folder, expected):
    if not expected or not re.fullmatch('[0-9a-f]{64}', expected) or directory_digest(folder) != expected:
        raise ValueError('Model bundle digest mismatch')
    from qian_mlx import MlxLetters
    engine = MlxLetters(folder)
    engine.checkpoint_digest = hashlib.sha256(('bundle:' + expected).encode()).hexdigest()
    return engine


def run_binding(engine, completed):
    """Salt each capture independently. Never write profile fields or a stable provider ID."""
    digest = getattr(engine, 'checkpoint_digest', None)
    if not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('Expected a provider digest')
    if completed:
        first = completed[0]
        recorded = first.get('binding') if isinstance(first, dict) else None
        if not isinstance(recorded, str) or not re.fullmatch('[0-9a-f]{96}', recorded):
            raise ValueError('Missing run binding')
        salt = recorded[:32]
    else:
        salt = os.urandom(16).hex()
    return salt + hashlib.sha256(bytes.fromhex(salt + digest)).hexdigest()


def checked_usage(usage, count):
    if (not isinstance(usage, dict) or set(usage) != {'prompt_tokens', 'completion_tokens'}
            or any(type(n) is not int or not 0 < n < 2**53 for n in usage.values())
            or usage['completion_tokens'] > count):
        raise ValueError('Invalid usage')
    return usage


def validate_checkpoint(row, identity):
    if not isinstance(row, dict) or any(row.get(k) != value for k, value in identity.items()):
        raise ValueError('Inconsistent checkpoint')
    n = len(identity['ids'])
    intents = row.get('intents')
    ok = row.get('available')
    elapsed = row.get('batchMs')
    if (type(ok) is not bool or type(elapsed) not in (int, float) or not math.isfinite(elapsed) or elapsed < 0
            or set(row) != set(identity) | {'intents', 'available', 'batchMs', 'usage' if ok else 'error'}
            or not isinstance(intents, list) or len(intents) != n
            or any(intent not in BOARD_LABELS.values() for intent in intents)):
        raise ValueError('Invalid checkpoint')
    if ok:
        checked_usage(row['usage'], n)
    elif row['error'] != 'Unavailable' or intents != ['clarify'] * n:
        raise ValueError('Invalid failure record')


def plan(rows, size, key):
    if key not in MODELS or type(size) is not int or size not in (1, 10):
        raise ValueError('Unsupported comparison plan')
    for start in range(0, len(rows), size):
        block = rows[start:start + size]
        prompt = prepare(block)
        identity = dict(model=key, packet=SHA256, ids=[k for k, _ in block],
                        promptSha256=hashlib.sha256(prompt.encode()).hexdigest())
        yield identity, prompt


def capture(key, engine, output, resume=False, size=10):
    requests = list(plan(inputs(), size, key))
    completed = []
    if resume:
        previous = output.read_text(encoding='utf-8')
        if previous and not previous.endswith('\n'):
            raise ValueError('Truncated checkpoint')
        completed = [json.loads(line) for line in previous.splitlines()]
        if len(completed) > len(requests):
            raise ValueError('Unexpected records')
    binding = run_binding(engine, completed)
    for identity, _ in requests:
        identity['binding'] = binding
    for row, (identity, _) in zip(completed, requests):
        validate_checkpoint(row, identity)
    if len(completed) == len(requests):
        return
    with output.open('a' if resume else 'x', encoding='utf-8') as stream:
        warmup = size == 1
        for index, (identity, prompt) in enumerate(requests[len(completed):], len(completed) + 1):
            while output.with_suffix('.pause').exists():
                time.sleep(2)
            if warmup:
                try:
                    letters, usage = engine.infer(prepare([('warmup', 'How many preparation rows are active?')]), 1)
                    decode_batch(letters, 1)
                    checked_usage(usage, 1)
                except Exception:
                    raise SystemExit('Warm-up failed') from None
                warmup = False
            n = len(identity['ids'])
            start = time.monotonic()
            try:
                letters, usage = engine.infer(prompt, n)
                intents = decode_batch(letters, n)
                row = dict(**identity, intents=intents, usage=checked_usage(usage, n), available=True)
            except (OSError, ValueError, LookupError, TypeError, RuntimeError):
                row = dict(**identity, intents=['clarify'] * n, available=False, error='Unavailable')
            row['batchMs'] = round(1000 * (time.monotonic() - start), 3)
            print(json.dumps(row, ensure_ascii=False), file=stream, flush=True)
            print(index, row['available'], row['batchMs'], flush=True)
            completed.append(row)
            if len(completed) >= 3 and not any(r['available'] for r in completed[-3:]):
                raise SystemExit('Three consecutive failures; checkpoint saved')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', choices=MODELS, required=True, help='Anonymous comparison slot')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--single', action='store_true', help='One question per request after synthetic warm-up')
    backend = parser.add_mutually_exclusive_group()
    backend.add_argument('--profile', type=Path, help='Explicit local chat adapter')
    backend.add_argument('--model-dir', type=Path, help='Trusted local MLX bundle')
    parser.add_argument('--bundle-sha256')
    args = parser.parse_args()
    size = 1 if args.single else 10
    if bool(args.model_dir) != bool(args.bundle_sha256):
        parser.error('Supply --model-dir and --bundle-sha256 together')
    if not args.profile and not args.model_dir:
        if args.resume or args.output:
            parser.error('Capture requires an explicit local adapter or bundle')
        requests = list(plan(inputs(), size, args.model))
        print(json.dumps(dict(model=args.model, packet=SHA256, batches=len(requests), batchSize=size)))
        return
    if not args.output:
        parser.error('Choose --output for a capture')
    engine = LocalBatch(configured(args.profile)) if args.profile else local_engine(args.model_dir, args.bundle_sha256)
    capture(args.model, engine, args.output, args.resume, size=size)


if __name__ == '__main__':
    main()
