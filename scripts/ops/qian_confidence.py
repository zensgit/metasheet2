"""P5 routing: decisions are per question and never persisted in the index."""
from dataclasses import dataclass
from typing import Optional

from qian_board import ReadCandidate, TopicHint, agreement_read, normalise_read, scoped_subject, state_read
from qian_context import focus_read, reporting_read
from qian_evidence import candidate_allowed, complete_read, conversational_read, unknown_argument
from qian_models import model_letters
from qian_read_scope import out_of_scope
from qian_semantics import board_task, decode
from qian_vectors import CLASSES, load_index


@dataclass(frozen=True)
class Decision:
    intent: Optional[str]
    source: str


class Resolver:
    def __init__(self, index, probe=None, lexicon=None):
        self.lexicon = lexicon
        self.index = index
        self.probe = probe

    def resolve(self, question, local):
        # Existing scope, mutation, ambiguity and input validation take precedence.
        if local == 'clarify' or (isinstance(local, (ReadCandidate, TopicHint)) and not (self.probe and self.lexicon)):
            return Decision('clarify', 'boundary')
        if out_of_scope(question):
            # A caller with no local read has insufficient evidence to
            # start inference. A supplied read is vetoed at the boundary.
            return Decision('clarify', 'insufficient' if local is None else 'boundary')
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
            # The scope score can veto a suggestion, never switch its intent.
            if vote.topic is not None and vote.scope < .20:
                return Decision('clarify', 'scope')
            if isinstance(local, TopicHint):
                return self._split_read(local.name, match, vote)
            if isinstance(local, ReadCandidate):
                result = self._agreement(local.name, match, vote)
                candidate = local.name
            else:
                result = self._combine(question, local, match, vote)
                candidate = None
                if (self.lexicon and result.source in ('insufficient', 'argument')
                        and vote.intent != 'clarify' and local in (None, vote.intent)):
                    candidate = agreement_read(question, self.lexicon)
                    # A purchase status can specify a complete exception list.
                    # To reconsider it, require all words to be accounted for
                    # and both a buyer and a negative predicate of one kind.
                    purchase = (candidate == vote.intent
                                and candidate in ('unanswered_purchases', 'unfinished_purchases')
                                and result.source == 'insufficient'
                                and match.intent == candidate and match.similarity >= .90
                                and vote.support >= .50 and vote.margin >= .20
                                and complete_read(reporting_read(normalise_read(question)), self.lexicon) == candidate)
                    if candidate == vote.intent and (purchase or not state_read(question, self.lexicon)):
                        result = self._agreement(candidate, match, vote)
                    else:
                        candidate = None
            if (result.source == 'insufficient' and vote.topic is not None
                    and (local is None or local == vote.topic
                         or isinstance(local, ReadCandidate) and local.name == vote.topic)
                    and scoped_subject(question, self.lexicon) == vote.topic):
                checked = self._split_read(vote.topic, match, vote)
                if checked.intent != 'clarify':
                    return checked
            if (result.source == 'insufficient' and candidate == vote.intent
                    and self._reviewable(match, vote)
                    and self.reviewed_vote(original, candidate) == candidate):
                result = Decision(None, 'model')
            if result.intent is None:
                labels, prompt = board_task(original)
                choices = model_letters(labels, prompt)
                if not any(labels[key] == vote.intent and decode(labels, prompt, key) == vote.intent
                           for key in choices):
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
    def _split_read(name, match, vote):
        # The two new scores share a representation with the old probe.
        # Keep independent lexical and E5 evidence for the same read.
        supported = match.intent == name or (match.intent == 'clarify' and match.nearest == name
                                              and (match.support < .70 and match.margin < .25
                                                   or vote.scope >= .75 and match.support < .80 and match.margin < .40))
        if (vote.topic == vote.intent == name and supported and match.similarity >= .87
                and vote.scope >= .56 and vote.strength >= .45 and vote.gap >= .18
                and vote.support >= .35 and vote.margin >= .08):
            return Decision(name, 'split')
        return Decision('clarify', 'insufficient')

    @staticmethod
    def _agreement(candidate, match, vote):
        exact = match.intent == candidate and match.similarity >= .86
        # With a typed read, a consistent neighbourhood can corroborate
        # a close probe vote. Never use a near tie to override abstention.
        corroborated = (exact and match.nearest == candidate and match.agreement >= 3
                        and match.similarity >= .90 and match.support >= .55 and match.margin >= .20)
        neighbour = (match.intent == 'clarify' and match.nearest == candidate and match.similarity >= .90
                     and match.support < .70 and match.margin < .25
                     and vote.support >= .60 and vote.margin >= .25)
        # A lower absolute score is usable only with the independent
        # nearest-neighbour majority AND a clear win over the runner-up.
        # Do not lower both thresholds or relax an abstaining index.
        clear_win = vote.support >= .40 and vote.margin >= .12
        backed = corroborated and ((vote.support >= .40 and vote.margin >= .05)
                                   or (vote.support >= .35 and vote.margin >= .12))
        if candidate == vote.intent and (neighbour or exact and (clear_win or backed)):
            return Decision(candidate, 'agreement')
        return Decision('clarify', 'insufficient')

    @staticmethod
    def _reviewable(match, vote):
        # Only a weak abstention or an inconclusive strength of agreement
        # can request a vote. Never resolve two different concrete queries
        # by asking the provider to choose one.
        if match.intent == 'clarify':
            return (match.nearest == vote.intent and match.similarity >= .90
                    and match.support < .70 and match.margin < .25
                    and vote.support >= .45 and vote.margin >= .15)
        return (match.intent == match.nearest == vote.intent and match.similarity >= .90
                and match.agreement >= 3 and vote.support >= .35 and vote.margin >= .10)

    def _combine(self, question, local, match, vote):
        decisive = vote.support >= .50 and vote.margin >= .25
        if local is not None:
            if unknown_argument(question, local, self.lexicon):
                return Decision('clarify', 'argument')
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
        if vote.support < .40 or vote.margin < .10:
            return Decision('clarify', 'insufficient')
        exact = match.intent == vote.intent
        nearby = match.nearest == vote.intent and match.similarity >= .93
        if self.lexicon and match.intent == 'clarify':
            # A weak abstention can request a second opinion. A confident
            # veto, another concrete read or missing evidence cannot.
            if (match.support >= .60 and match.margin >= .25
                    or vote.support < .50 or vote.margin < .15):
                return Decision('clarify', 'insufficient')
            supported = (match.nearest == vote.intent and match.similarity >= .90)
            uncertain = (match.similarity >= .95 and match.margin < .10
                         and vote.support >= .55 and match.nearest == 'clarify')
            if not (supported or uncertain):
                return Decision('clarify', 'insufficient')
            candidate, _ = self._candidate(question)
            if (candidate == vote.intent and not out_of_scope(question)
                    and not unknown_argument(question, candidate, self.lexicon)):
                return Decision(None, 'model')
            return Decision('clarify', 'insufficient')
        if not (exact or nearby):
            return Decision('clarify', 'insufficient')
        candidate, framed = self._candidate(question)
        if (candidate is None and framed and exact and nearby and self.lexicon
                and vote.support >= .50 and vote.margin >= .15):
            # Additional state descriptions need corroboration from the
            # nearest example and the probe, then a closed provider vote.
            if state_read(question, self.lexicon) == vote.intent:
                return Decision(None, 'model')
        if candidate != vote.intent or (framed and not exact):
            return Decision('clarify', 'insufficient')
        # For a framed read, several strong, consistent neighbours can
        # corroborate a moderate probe vote. A lone neighbour never can.
        corroborated = (framed and nearby and match.support >= .60
                        and match.margin >= .25 and match.agreement >= 4)
        if decisive or corroborated:
            return Decision(candidate, 'semantic')
        return Decision(None, 'model')

    def _candidate(self, question):
        supported = [name for name in CLASSES if candidate_allowed(question, name)]
        if supported:
            return (supported[0] if len(supported) == 1 else None), False
        return conversational_read(question, self.lexicon), True

    def reviewed_vote(self, question, intent):
        q = focus_read(question)
        if intent == 'clarify' or out_of_scope(question):
            return 'clarify'
        if self.probe is None:
            return intent if candidate_allowed(q, intent) else 'clarify'
        # Repeat the same deterministic selection after decoding. A model
        # cannot switch to a label from the wider vocabulary.
        candidate, framed = self._candidate(q)
        if candidate is None and framed:
            candidate = state_read(q, self.lexicon)
        if candidate:
            return intent if (candidate == intent and not unknown_argument(q, intent, self.lexicon)) else 'clarify'
        # Reconstruct the same unique typed candidate from the original
        # request. This never trusts the provider to establish scope.
        if self.lexicon and framed and agreement_read(q, self.lexicon) == intent:
            return intent
        return 'clarify'


def installed(folder):
    index = load_index(folder)
    bundle = folder.with_name('qian-probe-v1')
    if bundle.exists() or bundle.is_symlink():
        from qian_probe_client import ProbeClient
        import json
        from qian_read_lexicon import read_lexicon
        version = json.loads((bundle / 'probe.json').read_text())['version']
        lexicon = read_lexicon(bundle) if version == 2 else None
        return Resolver(index, ProbeClient(bundle), lexicon)
    return Resolver(index)
