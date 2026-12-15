"""One-pass adapter benchmark. Only the pinned synthetic suite may enter the adapter."""
import argparse
import hashlib
import json
import socket
import time
from pathlib import Path

from qian_models import CoolingDown, Gateway, LocalTfidf, adapter
from qian_semantics import board_task

CASE_DIGEST = 'a3979b7cc7c8c0d5669d86a5cacd69344687c3109a6bca68375666fced86b0b4'
CASES = Path(__file__).resolve().parent / 'fixtures/qian-p41-standard.json'


def capture(provider, output):
    data = CASES.read_bytes()
    if hashlib.sha256(data).hexdigest() != CASE_DIGEST:
        raise ValueError('Fixture changed since review')
    # Never pass expected labels, IDs, or records to a model.
    inputs = [(row['id'], row['question']) for row in json.loads(data)]
    gate = Gateway(provider)
    rows = []
    result = dict(model=provider.evidence_alias, execution='local' if isinstance(provider, LocalTfidf) else 'direct',
                  config='checked-v2', caseSetSha256=CASE_DIGEST, responses=rows)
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
        except Exception as error:
            print(case_id, type(error).__name__, flush=True)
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
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--live-495', action='store_true')
    modes.add_argument('--loopback-profile', type=Path)
    args = parser.parse_args()
    config = {'adapter': 'deepseek-495' if args.live_495 else 'tfidf'}
    if args.loopback_profile:
        config = json.loads(args.loopback_profile.read_text())
        if config.get('adapter') != 'loopback':
            parser.error('expected a loopback adapter')
    capture(adapter(config), args.output)
