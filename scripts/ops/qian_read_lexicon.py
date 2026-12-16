"""Board vocabulary compiled from pinned synthetic examples, never live questions."""
import hashlib
import json
import re
import unicodedata
from collections import Counter
from pathlib import Path

_WORDS = re.compile(r"[a-z]+(?:'[a-z]+)?|[\u4e00-\u9fff]+")
# A word must occur across multiple positive questions. Keep the hash in
# the runtime so a replaced lexicon cannot expand the set of legal reads.
DIGEST = '69e84a7987e513d8ced31e6423bf3993b5f4ad9eb3ab5818c365c59d85aa9d28'


def fragments(q):
    for word in _WORDS.findall(unicodedata.normalize('NFKC', q).casefold().replace('’', "'")):
        if word.isascii():
            if len(word) >= 2:
                yield word
        else:
            for i in range(len(word) - 1):
                yield word[i:i + 2]


def compile_lexicon(rows):
    positive, negative = Counter(), Counter()
    for question, label in rows:
        target = negative if label == 'clarify' else positive
        target.update(set(fragments(question)))
    tokens = sorted(term for term, count in positive.items() if count >= 3 and count > negative[term])
    return json.dumps(tokens, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def read_lexicon(folder: Path):
    data = (folder / 'read-lexicon.json').read_bytes()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        raise ValueError('Unrecognised vocabulary')
    return frozenset(json.loads(data))


if __name__ == '__main__':
    import argparse
    import runpy
    from qian_vectors import CLASSES

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    args = parser.parse_args()
    corpus = runpy.run_path(str(Path(__file__).with_name('qian-p51-probe.py')))['corpus']
    payload = compile_lexicon((question, CLASSES[index]) for question, index in corpus(2))
    with (args.bundle / 'read-lexicon.json').open('xb') as stream:
        stream.write(payload)
    print(hashlib.sha256(payload).hexdigest())
