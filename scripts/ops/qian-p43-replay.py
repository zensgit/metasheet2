"""Offline counterfactual on fixed synthetic questions. No provider calls or simulated timings."""
import argparse
import hashlib
import json
from pathlib import Path

from qian_board import local_board_intent
from qian_semantics import BOARD_LABELS, board_task, decode

CASES = Path(__file__).resolve().parent / 'fixtures/qian-p43-blind.json'
DIGEST = 'c4e6ffc21d2d506521844224331a775ffb445eb058ad45f6b6ed5108d786961a'
HOLDOUT = CASES.with_name('qian-p43-holdout.json')
HOLDOUT_DIGEST = '6ee4763c3c1df77bdbd83a3ed862e829f38902b7426e77fa15b13e46de0da203'


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('Duplicate capture field')
    return obj


def replay_p41(questions, data):
    """Only completed P41 captures of the pinned P43 blind suite can supply votes."""
    capture = json.loads(data, object_pairs_hook=unique_fields)
    if (not isinstance(capture, dict)
            or set(capture) != {'model', 'execution', 'config', 'caseSetSha256', 'responses'}
            or capture['caseSetSha256'] != DIGEST or capture['config'] != 'checked-v3'
            or (capture['model'], capture['execution']) not in (
                ('qian-tfidf-v1', 'local'), ('loopback', 'direct'), ('injected', 'direct'))
            or not isinstance(capture['responses'], list) or len(capture['responses']) != 100):
        raise ValueError('Invalid P41 capture')
    votes = []
    for row in capture['responses']:
        if (not isinstance(row, dict) or set(row) != {'id', 'intent', 'available', 'timeout', 'latencyMs'}
                or row['available'] is not True or row['timeout'] is not False
                or type(row['latencyMs']) not in (int, float) or not 0 <= row['latencyMs'] < 2**53):
            raise ValueError('Invalid or unavailable P41 vote')
        votes.append({'id': row['id'], 'intent': row['intent']})
    # The legacy replay checks the entire ID set, uniqueness and intent vocabulary
    # before applying any local suggestions.
    return replay(questions, votes)


def replay(questions, predictions):
    if not isinstance(predictions, list) or len(predictions) != len(questions):
        raise ValueError('Incomplete predictions')
    votes = {}
    for row in predictions:
        if (not isinstance(row, dict) or set(row) != {'id', 'intent'}
                or not isinstance(row['id'], str) or row['id'] not in questions
                or row['id'] in votes or row['intent'] not in BOARD_LABELS.values()):
            raise ValueError('Invalid prediction')
        votes[row['id']] = row['intent']

    results = []
    for key, question in questions.items():
        labels, prompt = board_task(question)
        intent = local_board_intent(labels, prompt)
        if intent is not None:
            source = 'local'
        else:
            # A full-vocabulary prediction may be outside the compact
            # classifier's alphabet. Do not pretend the model chose again.
            letter = next((k for k, name in labels.items() if name == votes[key]), None)
            if letter is None:
                source, intent = 'out_of_vocabulary', 'clarify'
            else:
                source, intent = 'replay', decode(labels, prompt, letter)
        results.append(dict(id=key, intent=intent, source=source))
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('predictions', type=Path, help='JSON array of id and intent, or a P41 file with --p41-capture')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--holdout', action='store_true', help='Use the independent 50-question release check')
    mode.add_argument('--p41-capture', action='store_true', help='Read a complete qian-p41-capture.py --p43-blind run')
    args = parser.parse_args()
    path, digest = (HOLDOUT, HOLDOUT_DIGEST) if args.holdout else (CASES, DIGEST)
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise SystemExit('Synthetic case set changed')
    cases = json.loads(raw)
    questions = {row['id']: row['question'] for row in cases}
    if len(cases) != len(questions) or len(cases) != (50 if args.holdout else 100):
        raise ValueError('Invalid suite')
    data = args.predictions.read_bytes()
    results = replay_p41(questions, data) if args.p41_capture else replay(questions, json.loads(data))
    print(json.dumps(dict(caseSetSha256=digest, responses=results)))


if __name__ == '__main__':
    main()
