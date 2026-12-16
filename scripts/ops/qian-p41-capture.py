"""One-pass adapter benchmark. Only the pinned synthetic suite may enter the adapter."""
import argparse
import hashlib
import json
import re
import socket
import time
import unicodedata
from pathlib import Path

from qian_models import PROTOTYPES, CoolingDown, Gateway, LocalTfidf, configured
from qian_semantics import board_task

BLIND_43 = Path(__file__).resolve().parent / 'fixtures/qian-p43-blind.json'
BLIND_43_DIGEST = 'c4e6ffc21d2d506521844224331a775ffb445eb058ad45f6b6ed5108d786961a'


def normalized(question):
    return ''.join(c for c in unicodedata.normalize('NFKC', question).casefold() if c.isalnum())


def benchmark(path, digest, count):
    if not path or not digest or not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('Expected an explicit synthetic suite and SHA-256')
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('Synthetic suite digest mismatch')
    rows = json.loads(data)
    if not isinstance(rows, list) or len(rows) != count:
        raise ValueError('Unexpected suite size')
    inputs = []
    ids, questions = set(), set()
    prototypes = {normalized(q) for group in PROTOTYPES.values() for q in group}
    for row in rows:
        if not isinstance(row, dict) or 'id' not in row or 'question' not in row:
            raise ValueError('Invalid benchmark row')
        key, question = row['id'], row['question']
        if not isinstance(key, str) or not re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_-]{0,47}', key) or key in ids:
            raise ValueError('Invalid or duplicate case identifier')
        if not isinstance(question, str) or len(question) > 1000:
            raise ValueError('Invalid question')
        text = normalized(question)
        if not text or text in questions:
            raise ValueError('Missing or repeated question')
        if text in prototypes:
            raise ValueError('Benchmark overlaps a classifier prototype')
        inputs.append((key, question))
        ids.add(key)
        questions.add(text)
    return inputs


def capture(provider, output, *, blind_43=False, baseline=None, sha256=None):
    if blind_43 and (baseline is not None or sha256 is not None):
        raise ValueError('Choose one suite')
    fixture, digest = (BLIND_43, BLIND_43_DIGEST) if blind_43 else (baseline, sha256)
    inputs = benchmark(fixture, digest, 100 if blind_43 else 200)
    gate = Gateway(provider)
    rows = []
    result = dict(model=provider.evidence_alias if provider.evidence_alias in ('qian-tfidf-v1', 'loopback') else 'injected', execution='local' if isinstance(provider, LocalTfidf) else 'direct',
                  config='checked-v3' if blind_43 else 'checked-v2', caseSetSha256=digest, responses=rows)
    tmp = output.with_name(output.name + '.partial')
    with output.open('x') as file:
        json.dump(result, file)
    for case_id, question in inputs:
        start = time.monotonic()
        intent, available, timeout = 'clarify', False, False
        try:
            result_body = gate.complete(*board_task(question))
            intent = result_body['choices'][0]['message']['content']
            available = True
        except CoolingDown:
            # Preserve the partial file; a skipped question is not an observation.
            raise SystemExit('Capture incomplete: circuit open; no retries')
        except (TimeoutError, socket.timeout):
            timeout = True
        except Exception:
            print(case_id, 'unavailable', flush=True)
        rows.append(dict(id=case_id, intent=intent, available=available, timeout=timeout,
                         latencyMs=round((time.monotonic() - start) * 1000, 3)))
        with tmp.open('x') as file:
            json.dump(result, file, separators=(',', ':'))
        tmp.replace(output)
        if len(rows) % 10 == 0:
            print(len(rows), 'available', sum(r['available'] for r in rows), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    suite = parser.add_mutually_exclusive_group(required=True)
    suite.add_argument('--p43-blind', action='store_true')
    suite.add_argument('--baseline', type=Path, help='Independent synthetic benchmark of 200 questions')
    parser.add_argument('--sha256', help='Required for a custom baseline')
    parser.add_argument('--profile', type=Path, help='Optional local adapter configuration')
    args = parser.parse_args()
    if bool(args.baseline) != bool(args.sha256):
        parser.error('Provide --baseline and --sha256 together')
    capture(configured(args.profile), args.output, blind_43=args.p43_blind,
            baseline=args.baseline, sha256=args.sha256)
