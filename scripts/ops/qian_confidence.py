"""Board routing: decisions are per question and never persisted in the index."""
from dataclasses import dataclass
from typing import Optional

from qian_context import focus_read
from qian_evidence import candidate_allowed
from qian_models import model_letters
from qian_semantics import board_task
from qian_vectors import CLASSES, load_index


@dataclass(frozen=True)
class Decision:
    intent: Optional[str]
    source: str


class Resolver:
    def __init__(self, index, probe=None):
        self.index = index
        self.probe = probe

    def resolve(self, question, local):
        # Existing scope, mutation, ambiguity and input validation take precedence.
        if local == 'clarify':
            return Decision('clarify', 'boundary')
        original = question
        question = focus_read(question)
        try:
            match = self.index.lookup(question)
        except Exception:
            # Native tokenizer and ONNX errors do not share a Python base class.
            # Never turn an uncertain read into a broader one on index failure.
            return Decision('clarify', 'index_error')
        if self.probe is not None:
            try:
                # Keep the entire original question for the second encoder.
                # This lets it detect restrictions outside the focused read.
                vote = self.probe.predict(original)
            except (RuntimeError, OSError, ValueError):
                return Decision('clarify', 'probe_error')
            result = self._combine(question, local, match, vote)
            if result.intent is None:
                labels, prompt = board_task(original)
                if vote.intent not in (labels[letter] for letter in model_letters(labels, prompt)):
                    return Decision('clarify', 'insufficient')
            return result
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
    def _combine(question, local, match, vote):
        decisive = vote.support >= .50 and vote.margin >= .25
        if local is not None:
            # Do not substitute a new query for one already recognized.
            if vote.intent == local:
                return Decision(local, 'rules')
            if decisive or (match.intent != local and not candidate_allowed(question, local)):
                return Decision('clarify', 'conflict')
            return Decision(local, 'rules')
        if vote.intent == 'clarify':
            return Decision('clarify', 'semantic')
        # The classifiers cannot supply a missing subject or a missing
        # predicate. Independent evidence must point to the same read.
        agrees = (match.intent == vote.intent or
                  (match.nearest == vote.intent and match.similarity >= .93))
        if agrees and vote.margin >= .10 and vote.support >= .40:
            candidates = [name for name in CLASSES if candidate_allowed(question, name)]
            if candidates == [vote.intent]:
                if decisive:
                    return Decision(vote.intent, 'semantic')
                return Decision(None, 'model')
        return Decision('clarify', 'insufficient')

    @staticmethod
    def reviewed_vote(question, intent):
        return intent if candidate_allowed(focus_read(question), intent) else 'clarify'


def installed(folder, *, probe_dir=None):
    # A neighbouring directory cannot switch the single-encoder mode.
    index = load_index(folder)
    if probe_dir is None:
        return Resolver(index)
    from qian_probe_client import ProbeClient
    return Resolver(index, ProbeClient(probe_dir))
