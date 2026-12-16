"""Local capture of the immutable, synthetic P5.1 packet."""
import argparse
import hashlib
import json
import os
from pathlib import Path

from qian_board_capture import observe
from qian_confidence import installed
from qian_models import Gateway, configured

PACKET = Path(__file__).with_name('fixtures') / 'qian-p51-blind.json'
DIGEST = 'a32d9558eaa26b52f9ddbdf324f4b11dc7ca5778e71231268f3dd27da6fab761'


def questions():
    raw = PACKET.read_bytes()
    if hashlib.sha256(raw).hexdigest() != DIGEST:
        raise ValueError('Case hash mismatch')
    return [(row['id'], row['question']) for row in json.loads(raw)]


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--profile', type=Path, help='Optional local adapter profile')
    parser.add_argument('--index-dir', type=Path, help='Optional local vector index')
    parser.add_argument('--probe-dir', type=Path, help='Optional local semantic classifier')
    args = parser.parse_args()
    if args.probe_dir is not None and args.index_dir is None:
        parser.error('--probe-dir requires --index-dir')
    rows = questions()
    provider = configured(args.profile)
    with args.output.open('x', encoding='utf-8') as stream:
        resolver = installed(args.index_dir, probe_dir=args.probe_dir) if args.index_dir else None
        gate = Gateway(provider, resolver=resolver)
        try:
            for key, question in rows:
                row = observe(gate, key, question)
                stream.write(json.dumps(['blind51', DIGEST, row], allow_nan=False) + '\n')
        finally:
            if resolver is not None and resolver.probe is not None:
                resolver.probe.close()


if __name__ == '__main__':
    main()
