"""Measure a frozen synthetic board suite locally. Never reads a business project."""
import argparse
import hashlib
import json
import time
from pathlib import Path

from qian_models import Gateway, adapter
from qian_semantics import board_task

PACKET = Path(__file__).resolve().parent / 'fixtures/qian-p46-blind.json'
DIGEST = 'ec74c0fb7e46b82a5b448ae6e1205e8584e5cda3937c2c31be919882a53e7a16'


def questions():
    packet = PACKET.read_bytes()
    if hashlib.sha256(packet).hexdigest() != DIGEST:
        raise ValueError('Case hash mismatch')
    return [(item['id'], item['question']) for item in json.loads(packet)]


def observe(gateway, key, question):
    start = time.monotonic()
    task = board_task(question)
    ready = time.monotonic()
    source = 'local'
    try:
        result = gateway.local_suggestion(*task)
        if result is None:
            source = 'model'
            result = gateway.complete(*task)
        intent = result['choices'][0]['message']['content']
        available = True
    except (RuntimeError, ValueError, OSError, LookupError) as error:
        print(key, type(error).__name__, flush=True)
        intent, available = 'clarify', False
    end = time.monotonic()
    return dict(id=key, source=source, intent=intent, available=available,
                latencyMs=round((end - ready) * 1000, 4), clientMs=round((end - start) * 1000, 4))


def capture(output):
    rows = questions()
    gateway = Gateway(adapter({'adapter': 'deepseek-495'}))
    with output.open('x', encoding='utf-8') as stream:
        served = calls = 0
        for index, (key, question) in enumerate(rows, 1):
            obs = observe(gateway, key, question)
            stream.write(json.dumps(['blind46', obs]) + '\n')
            stream.flush()
            served += obs['available']
            calls += obs['source'] == 'model'
            if index % 50 == 0 or obs['source'] == 'model':
                print(index, 'served', served, 'model', calls, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--live-495', action='store_true', required=True)
    capture(parser.parse_args().output)
