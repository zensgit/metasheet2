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

from qian_semantics import BOARD_LABELS


STARTUP_SECONDS = 35.0
REQUEST_SECONDS = 2.0


@dataclass(frozen=True)
class Vote:
    intent: str
    support: float
    margin: float


def _read(pipe, deadline):
    # A readable pipe can still contain just a prefix. Never block on readline().
    data = bytearray()
    while not data.endswith(b'\n'):
        remaining = deadline - monotonic()
        if remaining <= 0 or not select.select([pipe], [], [], remaining)[0]:
            if data:
                raise ValueError('Incomplete frame')
            raise TimeoutError()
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
            child.wait()
    finally:
        ready.set_result(valid)


def _vote(row, seq):
    if not isinstance(row, list) or len(row) != 4:
        raise ValueError()
    received, intent, support, margin = row
    if (type(received) is not int or received != seq or intent not in BOARD_LABELS.values()
            or not all(type(x) in (float, int) and math.isfinite(x) for x in (support, margin))
            or margin < 0):
        raise ValueError()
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
        self._seq = 0
        self._closed = False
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

    def predict(self, question: str) -> Vote:
        deadline = monotonic() + REQUEST_SECONDS
        if type(question) is not str or not 0 < len(question) <= 1000 or not question.strip():
            raise RuntimeError('Invalid question')
        if not self._lock.acquire(timeout=max(0, deadline - monotonic())):
            raise RuntimeError('Probe busy')
        try:
            if self._closed or monotonic() >= deadline:
                raise RuntimeError('Probe unavailable')
            try:
                if self._child is not None and self._child.poll() is not None:
                    self._discard(deadline)
                if self._child is None:
                    self._start()
                if self._ready(deadline):
                    self._seq += 1
                    _write(self._child.stdin, self._seq, question, deadline)
                    vote = _vote(_read(self._child.stdout, deadline), self._seq)
                    if monotonic() >= deadline:
                        raise TimeoutError()
                    return vote
            except Exception:
                # No reply, including a late one, can cross into another request.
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
                threading.Thread(target=child.wait, daemon=True).start()

    def close(self):
        with self._lock:
            if not self._closed:
                self._closed = True
                atexit.unregister(self.close)
                self._discard()
