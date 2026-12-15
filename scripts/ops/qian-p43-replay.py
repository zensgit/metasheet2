"""Offline counterfactual on fixed synthetic questions. No provider calls or simulated timings."""
import argparse
import hashlib
import json
from pathlib import Path

from qian_board import local_board_intent
from qian_semantics import BOARD_LABELS, board_task, decode

CASES = Path(__file__).resolve().parent / 'fixtures/qian-p43-blind.json'
DIGEST = '44f07b9100b3653865898010891fa1d505ce9b29f464479c6b3638f617e39453'
HOLDOUT = CASES.with_name('qian-p43-holdout.json')
HOLDOUT_DIGEST = 'efc9901430ce758c7a858c4565b8635ba614b278b5636bd3329d70b33fad4811'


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
    parser.add_argument('predictions', type=Path, help='JSON array containing id and intent only')
    parser.add_argument('--holdout', action='store_true', help='Use the independent 50-question release check')
    args = parser.parse_args()
    path, digest = (HOLDOUT, HOLDOUT_DIGEST) if args.holdout else (CASES, DIGEST)
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise SystemExit('Synthetic case set changed')
    questions = {row['id']: row['question'] for row in json.loads(raw)}
    print(json.dumps(dict(caseSetSha256=digest, responses=replay(
        questions, json.loads(args.predictions.read_bytes()),
    ))))


if __name__ == '__main__':
    main()
