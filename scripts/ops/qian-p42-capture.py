"""Exercise Qian's deployed question path. Real inference is opt-in and synthetic only."""
import argparse
import hashlib
import json
import time
from pathlib import Path

from qian_models import CoolingDown, Gateway, adapter
from qian_semantics import board_task

ROOT = Path(__file__).resolve().parent / 'fixtures'
SUITES = {
    'regression': ('qian-p41-standard.json', 'a3979b7cc7c8c0d5669d86a5cacd69344687c3109a6bca68375666fced86b0b4'),
    'blind': ('qian-p42-blind.json', 'e8ad7ad3de23e65ea4d760c839e236c78696ea503332392773f8143e4bfb0457'),
    'limits': ('qian-p42-limits.json', '12272bccc7cdfdb010a5f5dfd9592450e39d24c207c4b9d5223e6142232cffc5'),
}


def capture(name, provider, output):
    fixture, digest = SUITES[name]
    data = (ROOT / fixture).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('Synthetic suite digest mismatch')
    questions = [(r['id'], r['question']) for r in json.loads(data)]
    gateway = Gateway(provider)
    observations = []
    result = dict(model=provider.evidence_alias, suite=name, caseSetSha256=digest, observations=observations)
    with output.open('x') as f:
        json.dump(result, f)
    partial = output.with_name(output.name + '.partial')
    for key, question in questions:
        start = time.monotonic()
        task = board_task(question)
        response = gateway.local_suggestion(*task)
        source = 'local' if response is not None else 'model'
        try:
            response = response or gateway.complete(*task)
            intent = response['choices'][0]['message']['content']
            available = True
        except CoolingDown:
            raise SystemExit('Circuit open, preserving partial observations')
        except Exception as error:
            print(key, type(error).__name__, flush=True)
            intent, available = 'clarify', False
        elapsed = (time.monotonic() - start) * 1000
        observations.append(dict(id=key, source=source, intent=intent, available=available,
                                 latencyMs=round(elapsed, 4)))
        with partial.open('x') as f:
            json.dump(result, f)
        partial.replace(output)
        if len(observations) % 25 == 0:
            print(name, len(observations), 'model', sum(r['source'] == 'model' for r in observations),
                  'available', sum(r['available'] for r in observations), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('suite', choices=SUITES)
    parser.add_argument('output', type=Path)
    parser.add_argument('--live-495', action='store_true')
    args = parser.parse_args()
    capture(args.suite, adapter({'adapter': 'deepseek-495' if args.live_495 else 'tfidf'}), args.output)
