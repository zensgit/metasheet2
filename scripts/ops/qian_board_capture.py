"""Observe one synthetic board question. Never serialize its text or expected intent."""
import time

from qian_semantics import board_task


def observe(gateway, key, question):
    start = time.monotonic()
    task = board_task(question)
    ready = time.monotonic()
    source = 'local'
    try:
        reply = gateway.local_suggestion(*task, require_available=True)
        if reply is None:
            source = 'model'
        result = reply or gateway.complete(*task)
        intent = result['choices'][0]['message']['content']
        available = True
    except (RuntimeError, ValueError, TypeError, OSError, LookupError):
        intent, available = 'clarify', False
    end = time.monotonic()
    return dict(id=key, source=source, intent=intent, available=available,
                latencyMs=round((end - ready) * 1000, 4), clientMs=round((end - start) * 1000, 4))
