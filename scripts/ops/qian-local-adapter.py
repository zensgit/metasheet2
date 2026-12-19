"""Serve a local Qian classifier on a private Unix socket."""
import argparse
import json
import os
import socketserver
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from qian_models import CHAT_MODEL, LOCAL_ALIAS, ClassifierUnavailable, Gateway, LoopbackChat, configured
from qian_semantics import BOARD_LABELS, PURCHASE_LABELS, GeneralChat, VIEW_LABELS, validated_prompt

SLOT = threading.Lock()


def keep_chat_alive(stream, finished):
    # Preserve the final status when a local proxy has an idle timeout.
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
            gateway = self.server.gateway
            local_only = body.get('model') == LOCAL_ALIAS
            if local_only:
                if (not isinstance(gateway.provider, LoopbackChat) or gateway.provider.model != CHAT_MODEL
                        or gateway.resolver is None):
                    raise ValueError()
                labels, prompt = validated_prompt(body, LOCAL_ALIAS)
                if labels is not BOARD_LABELS and labels is not PURCHASE_LABELS:
                    raise ValueError()
            else:
                labels, prompt = validated_prompt(body, gateway.provider.model)
            if length > 16384 and not isinstance(prompt, GeneralChat):
                raise ValueError()
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError):
            return self.respond(400, {'error': 'Unsupported assistant request'})
        try:
            local = self.server.gateway.local_suggestion(labels, prompt)
        except ClassifierUnavailable:
            return self.respond(503, {'error': 'Classifier unavailable'})
        if local_only:
            # An uncertain local vote never consumes the chat slot.
            if local is None:
                local = gateway.response('clarify', {'prompt_tokens': 0, 'completion_tokens': 0})
            return self.respond(200, dict(local, model=LOCAL_ALIAS))
        if local is not None:
            return self.respond(200, local)
        if not SLOT.acquire(blocking=False):
            return self.respond(503, {'error': 'Busy'})
        started = time.monotonic()
        kind = 'brief' if isinstance(labels, list) else 'view' if labels is VIEW_LABELS else 'board'
        try:
            if isinstance(prompt, GeneralChat):
                kind = 'chat'
                finished = threading.Event()
                ping = threading.Thread(target=keep_chat_alive, args=(self.wfile, finished), daemon=True)
                ping.start()
                try:
                    result = self.server.gateway.complete(labels, prompt)
                finally:
                    finished.set()
                    ping.join()
            else:
                result = self.server.gateway.complete(labels, prompt)
            print(time.strftime('%FT%T'), kind, result['usage'], round(time.monotonic()-started, 2), flush=True)
            self.respond(200, result)
        except Exception:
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
    parser.add_argument('--profile', type=Path)
    parser.add_argument('--socket', type=Path, help='Choose a new path inside a private directory')
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--index-dir', type=Path, help='Explicitly enable a trusted local vector index')
    parser.add_argument('--probe-dir', type=Path, help='Cross-check the vector index with a local semantic classifier')
    args = parser.parse_args()
    if args.probe_dir is not None and args.index_dir is None:
        parser.error('--probe-dir requires --index-dir')
    gateway = Gateway(configured(args.profile))
    if args.index_dir is not None:
        from qian_confidence import installed
        gateway.resolver = installed(args.index_dir, probe_dir=args.probe_dir)
    if args.check:
        print(gateway.provider.evidence_alias)
    elif not args.socket:
        parser.error('--socket is required to start the listener')
    else:
        endpoint = args.socket
        directory = endpoint.parent.stat()
        if directory.st_uid != os.getuid() or directory.st_mode & 0o077:
            parser.error('Expected a private socket directory owned by this user')
        with Server(str(endpoint), Handler) as server:
            server.gateway = gateway
            opened = endpoint.lstat()
            try:
                server.serve_forever()
            finally:
                if endpoint.exists():
                    current = endpoint.lstat()
                    if stat.S_ISSOCK(current.st_mode) and os.path.samestat(opened, current):
                        endpoint.unlink()
