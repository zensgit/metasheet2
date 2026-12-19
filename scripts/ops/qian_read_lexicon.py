"""Board vocabulary compiled from pinned synthetic examples, never live questions."""
import re
import unicodedata
from collections import Counter

from qian_p50_training import training_rows
from qian_vectors import CLASSES

_WORDS = re.compile(r"[a-z]+(?:'[a-z]+)?|[\u4e00-\u9fff]+")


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
    return frozenset(term for term, count in positive.items() if count >= 3 and count > negative[term])


def read_lexicon():
    # Use the same checked, in-memory examples as the classifiers. There is
    # no separate vocabulary file to install or silently change read scope.
    return compile_lexicon((q, CLASSES[label]) for q, label in training_rows(CLASSES))
