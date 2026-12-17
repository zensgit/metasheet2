"""Qian unix socket gateway. Keep the original entry point for existing deployments."""
import argparse
import json
import os
import socketserver
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from qian_models import ALIAS, LOCAL_ALIAS, MODEL_FILE, ClassifierUnavailable, DeepSeek495, Gateway, adapter
from qian_semantics import (
    BOARD_LABELS, BOARD_PROMPT, BRIEF_ACTIONS, PURCHASE_LABELS, PURCHASE_PROMPT,
    VIEW_LABELS, GeneralChat, checked_intent, inference_prompt, validated_prompt as validate,
)

SLOT = threading.Lock()
gateway = Gateway(adapter({'adapter': 'deepseek-495'}))


def validated_prompt(body):
    if body['model'] != LOCAL_ALIAS:
        return validate(body, gateway.provider.model)
    if not isinstance(gateway.provider, DeepSeek495) or gateway.resolver is None:
        raise ValueError()
    labels, prompt = validate(body, LOCAL_ALIAS)
    if labels is not BOARD_LABELS and labels is not PURCHASE_LABELS:
        raise ValueError()
    return labels, prompt


def complete(labels, prompt):
    return gateway.complete(labels, prompt)


def keep_chat_alive(stream, finished):
    # The staging TCP forwarder closes an idle socket after 65 seconds.
    # Interim HTTP responses carry no data and preserve the final status.
    while not finished.wait(25):
        try:
            stream.write(b'HTTP/1.1 102 Processing\r\n\r\n')
            stream.flush()
        except OSError:
            return


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, status, data):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if self.path != '/v1/chat/completions' or not 0 < length <= 32768:
                raise ValueError()
            body = json.loads(self.rfile.read(length))
            labels, prompt = validated_prompt(body)
            if length > 16384 and not isinstance(prompt, GeneralChat):
                raise ValueError()
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError):
            return self.respond(400, {'error': 'Unsupported assistant request'})
        try:
            local = gateway.local_suggestion(labels, prompt)
        except ClassifierUnavailable:
            print(time.strftime('%FT%T'), 'board ClassifierUnavailable', flush=True)
            return self.respond(503, {'error': 'Classifier unavailable'})
        if body['model'] == LOCAL_ALIAS:
            # An uncertain local vote must never acquire the 495 slot.
            if local is None:
                local = gateway.response('clarify', {'prompt_tokens': 0, 'completion_tokens': 0})
            print(time.strftime('%FT%T'), 'board local-only', flush=True)
            return self.respond(200, dict(local, model=LOCAL_ALIAS))
        if local is not None:
            print(time.strftime('%FT%T'), 'board local', flush=True)
            return self.respond(200, local)
        if not SLOT.acquire(blocking=False):
            return self.respond(503, {'error': 'Busy'})
        started = time.monotonic()
        kind = 'brief' if isinstance(labels, list) else 'view' if labels is VIEW_LABELS else 'board'
        if isinstance(prompt, GeneralChat):
            kind = 'chat'
        try:
            if kind == 'chat':
                finished = threading.Event()
                ping = threading.Thread(target=keep_chat_alive, args=(self.wfile, finished), daemon=True)
                ping.start()
                try:
                    result = complete(labels, prompt)
                finally:
                    finished.set()
                    ping.join()
            else:
                result = complete(labels, prompt)
            print(time.strftime('%FT%T'), kind, result['usage'], round(time.monotonic()-started, 2), flush=True)
            self.respond(200, result)
        except Exception as error:
            print(time.strftime('%FT%T'), kind, type(error).__name__, flush=True)
            self.respond(503, {'error': 'Model unavailable'})
        finally:
            SLOT.release()


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(10)
        return conn, addr


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', type=Path, help='Operator-selected local JSON configuration')
    parser.add_argument('--check', action='store_true', help='Validate configuration without starting a listener')
    args = parser.parse_args()
    if args.profile:
        gateway = Gateway(adapter(json.loads(args.profile.read_text(encoding='utf8'))))
    # An operator installs the pinned local bundle alongside this bridge.
    # Older deployments need no optional runtime. A damaged bundle must
    # fail the startup check instead of silently running a different policy.
    assets = ROOT / 'qian-e5-v1'
    probe = ROOT / 'qian-probe-v1'
    if any(p.exists() or p.is_symlink() for p in (assets, probe)):
        from qian_confidence import installed
        gateway.resolver = installed(assets)
    if args.check:
        print(gateway.provider.evidence_alias)
        sys.exit(0)
    endpoint = ROOT / 'qian.sock'
    endpoint.unlink(missing_ok=True)
    with Server(str(endpoint), Handler) as server:
        server.serve_forever()
