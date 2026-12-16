"""Board routing: decisions are per question and never persisted in the index."""
from dataclasses import dataclass
from typing import Optional

from qian_context import focus_read
from qian_evidence import candidate_allowed
from qian_vectors import CLASSES, load_index


@dataclass(frozen=True)
class Decision:
    intent: Optional[str]
    source: str


class Resolver:
    def __init__(self, index):
        self.index = index

    def resolve(self, question, local):
        # Existing scope, mutation, ambiguity and input validation take precedence.
        if local == 'clarify':
            return Decision('clarify', 'boundary')
        question = focus_read(question)
        try:
            match = self.index.lookup(question)
        except Exception:
            # Native tokenizer and ONNX errors do not share a Python base class.
            # Never turn an uncertain read into a broader one on index failure.
            return Decision('clarify', 'index_error')
        # Ridge evidence is not a probability. Require a separate nearest
        # neighbour check and a margin above the second classifier score.
        strong = (match.similarity >= .94 and match.support >= .70 and match.margin >= .25
                  and match.nearest == match.intent and match.agreement >= 3)
        if local is not None:
            # A contradictory vector cannot silently switch one read for another.
            if strong and match.intent != local and not candidate_allowed(question, local):
                return Decision('clarify', 'conflict')
            return Decision(local, 'rules')
        if strong and match.intent == 'clarify':
            return Decision('clarify', 'semantic')
        if strong and candidate_allowed(question, match.intent):
            return Decision(match.intent, 'semantic')
        # An uncertain prediction can only be resolved by a closed model
        # vote on a question with independent evidence of one legal read.
        candidates = [label for label in CLASSES if candidate_allowed(question, label)]
        if len(candidates) == 1 and match.similarity >= .90 and candidates[0] in (match.intent, match.nearest):
            return Decision(None, 'model')
        return Decision('clarify', 'insufficient')

    @staticmethod
    def reviewed_vote(question, intent):
        return intent if candidate_allowed(focus_read(question), intent) else 'clarify'


def installed(folder):
    return Resolver(load_index(folder))
