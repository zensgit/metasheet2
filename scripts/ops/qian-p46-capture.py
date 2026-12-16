"""Measure a frozen synthetic board suite locally. Never reads a business project."""
import argparse
import hashlib
import json
import time
from pathlib import Path

from qian_models import Gateway, configured
from qian_semantics import board_task

PACKET = Path(__file__).resolve().parent / 'fixtures/qian-p46-blind.json'
DIGEST = '5b6b89e54e9125d9a038fc77eb6e573a61cee8cafe67016370397cd482b5d276'


def questions():
    packet = PACKET.read_bytes()
    if hashlib.sha256(packet).hexdigest() != DIGEST:
        raise ValueError('Case hash mismatch')
    return [(item['id'], item['question']) for item in json.loads(packet)]


def observe(gateway, key, question):
    start = time.monotonic()
    task = board_task(question)
    ready = time.monotonic()
    reply = gateway.local_suggestion(*task)
    source = 'local' if reply else 'model'
    try:
        result = reply or gateway.complete(*task)
        intent = result['choices'][0]['message']['content']
        available = True
    except (RuntimeError, ValueError, TypeError, OSError, LookupError):
        print(key, 'unavailable', flush=True)
        intent, available = 'clarify', False
    end = time.monotonic()
    return dict(id=key, source=source, intent=intent, available=available,
                latencyMs=round((end - ready) * 1000, 4), clientMs=round((end - start) * 1000, 4))


def capture(output, provider=None):
    rows = questions()
    gateway = Gateway(configured() if provider is None else provider)
    with output.open('x', encoding='utf-8') as stream:
        served = calls = 0
        for index, (key, question) in enumerate(rows, 1):
            obs = observe(gateway, key, question)
            stream.write(json.dumps(['blind46', DIGEST, obs]) + '\n')
            stream.flush()
            served += obs['available']
            calls += obs['source'] == 'model'
            if index % 50 == 0 or obs['source'] == 'model':
                print(index, 'served', served, 'model', calls, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--profile', type=Path, help='Optional local adapter configuration')
    args = parser.parse_args()
    capture(args.output, configured(args.profile))
