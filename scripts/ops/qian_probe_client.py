"""Serialized, question-only pipe to the optional local classifier."""
import atexit
import json
import math
import os
import select
import subprocess
import sys
import threading
from concurrent.futures import Future, TimeoutError as WaitTimeout
from dataclasses import dataclass
from pathlib import Path
from time import monotonic
from typing import Optional

from qian_semantics import BOARD_LABELS


# Cold starts and draining a previous reply have separate, bounded budgets.
# Neither may extend the deadline of a prediction, including its queue time.
STARTUP_SECONDS = 50.0
REQUEST_SECONDS = 2.0
DRAIN_SECONDS = 5.0


@dataclass(frozen=True)
class Vote:
    intent: str
    support: float
    margin: float
    topic: Optional[str] = None
    strength: float = 0.
    gap: float = 0.
    scope: float = 0.


class _NoReply(TimeoutError):
    """No part of this response has been consumed yet."""


def _read(pipe, deadline):
    # A readable pipe can still contain just a prefix. Never block on readline().
    data = bytearray()
    while not data.endswith(b'\n'):
        remaining = deadline - monotonic()
        if remaining <= 0 or not select.select([pipe], [], [], remaining)[0]:
            if data:
                raise TimeoutError('Incomplete frame')
            raise _NoReply()
        chunk = os.read(pipe.fileno(), 1024)
        if not chunk or len(data) + len(chunk) > 1024:
            raise ValueError('Invalid frame')
        data.extend(chunk)
    if data.count(b'\n') != 1:
        raise ValueError('Multiple frames')
    return json.loads(data.decode('utf-8'), object_pairs_hook=_unique_fields)


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate field')
    return result


def _write(pipe, seq, question, deadline):
    data = (json.dumps([seq, question], ensure_ascii=False) + '\n').encode('utf-8')
    while data:
        remaining = deadline - monotonic()
        if remaining <= 0 or not select.select([], [pipe], [], remaining)[1]:
            raise TimeoutError()
        sent = os.write(pipe.fileno(), data)
        if sent <= 0:
            raise OSError('Closed pipe')
        data = data[sent:]


def _handshake(child, deadline, ready):
    # Consume the greeting even when no new request arrives during warmup.
    # Bind it to this child only, before any prediction can use its stdout.
    try:
        hello = _read(child.stdout, deadline)
        valid = (isinstance(hello, dict) and len(hello) == 1 and hello.get('ready') is True
                 and monotonic() <= deadline)
    except Exception:
        valid = False
    try:
        if not valid:
            child.kill()
            child.stdin.close()
            child.stdout.close()
            child.wait()
    finally:
        ready.set_result(valid)


def _vote(row, seq):
    if not isinstance(row, list) or len(row) not in (4, 8):
        raise ValueError()
    received, intent, support, margin = row[:4]
    if (type(received) is not int or received != seq or intent not in BOARD_LABELS.values()
            or not all(type(x) in (float, int) and math.isfinite(x) for x in (support, margin))
            or margin < 0):
        raise ValueError()
    if len(row) == 8:
        topic, strength, gap, scope = row[4:]
        if (topic not in BOARD_LABELS.values() or topic == 'clarify'
                or not all(type(x) in (float, int) and math.isfinite(x) for x in (strength, gap, scope))
                or gap < 0):
            raise ValueError()
        return Vote(intent, float(support), float(margin), topic, float(strength), float(gap), float(scope))
    return Vote(intent, float(support), float(margin))


class ProbeClient:
    def __init__(self, bundle: Path):
        # The bundle is data. Only the current interpreter and this fixed
        # sibling script participate in process selection.
        script = Path(__file__).absolute().with_name('qian-p51-probe.py')
        if script.is_symlink() or not script.is_file() or bundle.is_symlink():
            raise RuntimeError('Probe startup failed')
        self._argv = [sys.executable, '-I', '-B', '-u', str(script), 'serve', str(bundle.absolute())]
        self._lock = threading.Lock()
        self._recovered = threading.Event()
        self._recovered.set()
        self._seq = 0
        self._closed = threading.Event()
        self._retiring = None
        self._child = None
        try:
            self._start()
            if not self._ready(self._startup_deadline):
                raise TimeoutError()
        except Exception:
            self._discard()
            raise RuntimeError('Probe startup failed') from None
        atexit.register(self.close)

    def _start(self):
        if self._closed.is_set() or (self._retiring is not None and self._retiring.poll() is None):
            raise RuntimeError('Probe unavailable')
        self._retiring = None
        self._startup_deadline = monotonic() + STARTUP_SECONDS
        self._child = subprocess.Popen(
            self._argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            bufsize=0, env={'HF_HUB_OFFLINE': '1', 'TOKENIZERS_PARALLELISM': 'false'},
        )
        os.set_blocking(self._child.stdin.fileno(), False)
        self._greeting = Future()
        threading.Thread(target=_handshake, args=(self._child, self._startup_deadline, self._greeting),
                         daemon=True).start()

    def _ready(self, deadline):
        try:
            valid = self._greeting.result(timeout=max(0, deadline - monotonic()))
        except WaitTimeout:
            # A replacement may warm up over several request budgets.
            return False
        if not valid:
            raise ValueError()
        return True

    def _recover(self, seq, deadline):
        # This worker exclusively owns the pipes until it sets _recovered.
        # A slightly late, complete reply can save a full cold start. Its
        # prediction is discarded even if it matches the original sequence.
        try:
            if seq is not None:
                try:
                    _vote(_read(self._child.stdout, deadline), seq)
                    return
                except Exception:
                    pass
            self._discard()
            if not self._closed.is_set():
                try:
                    self._start()
                except Exception:
                    # No restart loop. A later request may try again.
                    self._discard()
        finally:
            self._recovered.set()

    def _exchange(self, question, deadline):
        self._seq += 1
        try:
            _write(self._child.stdin, self._seq, question, deadline)
            vote = _vote(_read(self._child.stdout, deadline), self._seq)
            if monotonic() < deadline:
                return vote
        except TimeoutError as exc:
            # Never try to drain a partial write or response.
            seq = self._seq if isinstance(exc, _NoReply) else None
            self._recovered.clear()
            try:
                threading.Thread(target=self._recover, args=(seq, deadline + DRAIN_SECONDS),
                                 daemon=True).start()
            except Exception:
                self._recovered.set()
                raise
        return None

    def predict(self, question: str) -> Vote:
        deadline = monotonic() + REQUEST_SECONDS
        if type(question) is not str or not 0 < len(question) <= 1000 or not question.strip():
            raise RuntimeError('Invalid question')
        if not self._lock.acquire(timeout=max(0, deadline - monotonic())):
            raise RuntimeError('Probe busy')
        try:
            if (not self._recovered.wait(max(0, deadline - monotonic())) or self._closed.is_set()
                    or monotonic() >= deadline):
                raise RuntimeError('Probe unavailable')
            try:
                if self._child is not None and self._child.poll() is not None:
                    self._discard(deadline)
                if self._child is None:
                    self._start()
                if self._ready(deadline) and monotonic() < deadline:
                    vote = self._exchange(question, deadline)
                    if vote is not None:
                        return vote
            except Exception:
                # Malformed replies invalidate the session immediately.
                self._discard(deadline)
            raise RuntimeError('Probe unavailable')
        finally:
            self._lock.release()

    def _discard(self, deadline=None):
        child, self._child = self._child, None
        if child is not None:
            child.kill()
            child.stdin.close()
            child.stdout.close()
            try:
                child.wait(timeout=.1 if deadline is None else max(0, min(.1, deadline - monotonic())))
            except subprocess.TimeoutExpired:
                # Never overlap two model processes, even when the OS is slow
                # to finish a kill. A future request can retry after reaping.
                self._retiring = child
                threading.Thread(target=child.wait, daemon=True).start()

    def close(self):
        # A queued prediction may hold the lock waiting for recovery. Signal
        # shutdown first and wake a blocked pipe reader with EOF. Only the
        # owning reader or the locked cleanup below may close the descriptors.
        self._closed.set()
        child = self._child
        if child is not None:
            child.kill()
        with self._lock:
            atexit.unregister(self.close)
            self._recovered.wait()
            self._discard()
