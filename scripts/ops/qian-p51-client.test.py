"""Synthetic, local pipe tests. No model, bundle, or question packet required."""
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import qian_probe_client as probe


POPEN = subprocess.Popen
BUNDLE = Path('synthetic-bundle')
READY = """import json, sys, time
print('{"ready":true}')
"""
ECHO = READY + """
for line in sys.stdin:
    seq, question = json.loads(line)
    assert type(seq) is int and type(question) is str
    print(json.dumps([seq, 'active_rows', len(question), 0.25]))
"""


class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.children = []
        self.programs = []

        def spawn(argv, **options):
            child = POPEN([sys.executable, '-I', '-B', '-u', '-c', self.programs.pop(0)], **options)
            self.children.append(child)
            return child

        mock = patch.object(probe.subprocess, 'Popen', side_effect=spawn)
        self.spawn = mock.start()
        self.addCleanup(mock.stop)

    def client(self, *programs):
        self.programs.extend(programs)
        client = probe.ProbeClient(BUNDLE)
        self.addCleanup(client.close)
        return client

    def test_fixed_isolated_command_and_exit_cleanup(self):
        with patch.object(probe.atexit, 'register') as register:
            client = self.client(ECHO)
        argv, = self.spawn.call_args.args
        self.assertEqual(argv, [sys.executable, '-I', '-B', '-u',
                                str(Path(probe.__file__).absolute().with_name('qian-p51-probe.py')),
                                'serve', str(BUNDLE.absolute())])
        self.assertEqual(self.spawn.call_args.kwargs['env'],
                         {'HF_HUB_OFFLINE': '1', 'TOKENIZERS_PARALLELISM': 'false'})
        self.assertEqual(self.spawn.call_args.kwargs['stderr'], subprocess.DEVNULL)
        self.assertEqual(client.predict('合成\n"题"'), probe.Vote('active_rows', 6, .25))
        register.assert_called_once_with(client.close)
        register.call_args.args[0]()
        client.close()
        self.assertIsNotNone(self.children[0].poll())
        with self.assertRaises(RuntimeError):
            client.predict('after close')
        self.spawn.assert_called_once()

    def test_startup_rejects_bad_handshakes_and_stalls(self):
        for program in ["print('not-json')", '''print('{"ready":false,"ready":true}')''', """print('{"ready":1}')""",
                        """print('{"ready":true,"extra":0}')""", 'import time; time.sleep(5)']:
            with self.subTest(program=program), patch.object(probe, 'STARTUP_SECONDS', .15):
                with self.assertRaisesRegex(RuntimeError, '^Probe startup failed$'):
                    self.client(program)
                self.assertIsNotNone(self.children[-1].poll())

    def test_bundle_cannot_supply_an_executable_or_options(self):
        self.programs.append(ECHO)
        client = probe.ProbeClient(Path('--version'))
        self.addCleanup(client.close)
        argv, = self.spawn.call_args.args
        self.assertEqual(argv[0], sys.executable)
        self.assertEqual(argv[-1], str(Path('--version').absolute()))
        self.assertNotIn('--version', argv)
        with tempfile.TemporaryDirectory() as root:
            link = Path(root) / 'link'
            link.symlink_to(Path(root) / 'absent')
            with self.assertRaisesRegex(RuntimeError, '^Probe startup failed$'):
                probe.ProbeClient(link)
        self.spawn.assert_called_once()

    def test_launch_failures_are_sanitized(self):
        self.spawn.side_effect = OSError('private bundle path')
        with self.assertRaisesRegex(RuntimeError, '^Probe startup failed$') as caught:
            self.client()
        self.assertTrue(caught.exception.__suppress_context__)

    def test_bad_votes_are_rejected(self):
        for row in [None, [1], [True, 'clarify', 1, 1], [1.0, 'clarify', 1, 1], [1, 'invalid', 1, 1],
                    [1, 'clarify', True, 1], [1, 'clarify', 0, False], [1, 'clarify', '1', 1],
                    [1, 'clarify', float('nan'), 0], [1, 'clarify', 0, float('inf')], [1, 'clarify', 0, -1]]:
            with self.assertRaises(ValueError):
                probe._vote(row, 1)
        self.assertEqual(probe._vote([1, 'clarify', -.5, 0], 1), probe.Vote('clarify', -.5, 0))

    def test_stale_or_extra_frames_are_rejected(self):
        reader, writer = probe.os.pipe()
        with probe.os.fdopen(reader, 'rb', buffering=0) as pipe, probe.os.fdopen(writer, 'wb') as sender:
            sender.write(b'{"ready":true}\n{"ready":true}\n')
            sender.flush()
            with self.assertRaises(ValueError):
                probe._read(pipe, time.monotonic() + 1)

    def test_mismatch_or_malformed_reply_invalidates_the_session(self):
        client = self.client(
            READY + """input(); print('[2, "active_rows", 1, 0]')""",
            READY + """input(); print('sensitive model output')""",
            READY + """input(); print('x' * 1025)""", READY + 'input()', ECHO,
        )
        for _ in range(4):
            with self.assertRaisesRegex(RuntimeError, '^Probe unavailable$'):
                client.predict('sensitive synthetic question')
            self.assertIsNotNone(self.children[-1].poll())
        self.assertEqual(client.predict('next').support, 4)
        self.assertEqual(self.spawn.call_count, 5)

    def test_partial_reply_times_out_and_replacement_can_finish_warming(self):
        client = self.client(READY + "input(); print('[1,', end=''); time.sleep(5)",
                             'import time; time.sleep(.3)\n' + ECHO)
        with patch.object(probe, 'REQUEST_SECONDS', .08):
            started = time.monotonic()
            for _ in range(2):
                with self.assertRaises(RuntimeError):
                    client.predict('synthetic')
            self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(client.predict('next').support, 4)
        self.assertEqual(self.spawn.call_count, 2)

    def test_late_reply_is_discarded_and_next_request_reuses_warm_child(self):
        client = self.client(READY + """
input()
time.sleep(.35)
print('[1,"warehouse_status",1,0.5]')
assert json.loads(input()) == [2, 'fresh']
print('[2,"pending_decisions",0.8,0.6]')
input()
""")
        with patch.object(probe, 'REQUEST_SECONDS', .06):
            for question in ('late', 'queued'):
                with self.assertRaisesRegex(RuntimeError, '^Probe unavailable$'):
                    client.predict(question)
        self.assertEqual(client.predict('fresh'), probe.Vote('pending_decisions', .8, .6))
        self.spawn.assert_called_once()

    def test_multi_second_stall_expires_the_request_but_keeps_the_warm_process(self):
        client = self.client(READY + """
assert json.loads(input()) == [1, 'slow']
time.sleep(3.4)
print('[1,"warehouse_status",1,0.5]')
assert json.loads(input()) == [2, 'fresh']
print('[2,"pending_decisions",0.8,0.6]')
input()
""")
        self.assertEqual(probe.REQUEST_SECONDS, 2.0)
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, '^Probe unavailable$'):
            client.predict('slow')
        self.assertLess(time.monotonic() - started, 2.6)
        with patch.object(probe, 'REQUEST_SECONDS', .1), self.assertRaises(RuntimeError):
            client.predict('expired in queue')
        self.assertTrue(client._recovered.wait(3))
        self.assertEqual(client.predict('fresh'), probe.Vote('pending_decisions', .8, .6))
        self.spawn.assert_called_once()

    def test_timeout_starts_replacement_without_waiting_for_another_request(self):
        client = self.client(READY + 'input(); time.sleep(5)', ECHO)
        with patch.object(probe, 'REQUEST_SECONDS', .05), patch.object(probe, 'DRAIN_SECONDS', .15):
            with self.assertRaises(RuntimeError):
                client.predict('stalled')
        self.assertTrue(client._recovered.wait(2))
        self.assertEqual(self.spawn.call_count, 2)
        self.assertIsNotNone(self.children[0].poll())
        self.assertTrue(client._greeting.result(timeout=2))
        self.assertEqual(client.predict('ready').support, 5)

    def test_wrong_sequence_during_drain_cannot_be_used_for_the_next_request(self):
        client = self.client(READY + """
input()
time.sleep(.2)
print('[2,"warehouse_status",1,0.5]')
input()
""", ECHO)
        with patch.object(probe, 'REQUEST_SECONDS', .05), self.assertRaises(RuntimeError):
            client.predict('late')
        self.assertEqual(client.predict('new'), probe.Vote('active_rows', 3, .25))
        self.assertEqual(self.spawn.call_count, 2)
        self.assertIsNotNone(self.children[0].poll())

    def test_timeout_does_not_charge_relaunch_to_the_user_or_retry_a_failed_start(self):
        client = self.client(ECHO)
        entered = threading.Event()
        release = threading.Event()

        def slow_failure(*args, **kwargs):
            entered.set()
            release.wait(3)
            raise OSError('private runtime path')

        self.spawn.side_effect = slow_failure
        try:
            with patch.object(probe, '_write', side_effect=TimeoutError()), self.assertRaises(RuntimeError):
                client.predict('partial write')
            self.assertTrue(entered.wait(1))
            self.assertFalse(client._recovered.is_set())
            with patch.object(probe, 'REQUEST_SECONDS', .05), self.assertRaises(RuntimeError):
                client.predict('while restarting')
            self.assertFalse(client._recovered.is_set())
        finally:
            release.set()
        self.assertTrue(client._recovered.wait(1))
        self.assertIsNone(client._child)
        self.assertEqual(self.spawn.call_count, 2)

    def test_close_while_draining_does_not_revive_the_client(self):
        client = self.client(READY + 'input(); time.sleep(5)', ECHO)
        with patch.object(probe, 'REQUEST_SECONDS', .05), patch.object(probe, 'DRAIN_SECONDS', .3):
            with self.assertRaises(RuntimeError):
                client.predict('unresponsive')
            client.close()
        self.assertTrue(client._recovered.is_set())
        self.assertIsNotNone(self.children[0].poll())
        self.spawn.assert_called_once()

    def test_close_interrupts_long_drain_even_with_a_waiting_request(self):
        client = self.client(READY + 'input(); time.sleep(15)', ECHO)
        with patch.object(probe, 'REQUEST_SECONDS', .05), self.assertRaises(RuntimeError):
            client.predict('slow')
        self.assertFalse(client._recovered.is_set())
        with ThreadPoolExecutor(max_workers=1) as pool:
            queued = pool.submit(client.predict, 'queued')
            limit = time.monotonic() + 1
            while not client._lock.locked() and time.monotonic() < limit:
                time.sleep(.005)
            self.assertTrue(client._lock.locked())
            started = time.monotonic()
            client.close()
            self.assertLess(time.monotonic() - started, 1)
            with self.assertRaises(RuntimeError):
                queued.result(timeout=1)
        self.assertIsNotNone(self.children[0].poll())
        self.spawn.assert_called_once()

    def test_replacement_waits_until_retiring_process_has_exited(self):
        client = self.client(READY + 'input(); time.sleep(15)', ECHO)
        child = self.children[0]
        # Keep the real child alive until we explicitly release it, emulating
        # a kill that has not yet taken effect under system pressure.
        with patch.object(child, 'kill'), patch.object(probe, 'REQUEST_SECONDS', .05), \
                patch.object(probe, 'DRAIN_SECONDS', .05):
            with self.assertRaises(RuntimeError):
                client.predict('slow')
            self.assertTrue(client._recovered.wait(2))
            self.assertIsNone(child.poll())
            with self.assertRaises(RuntimeError):
                client.predict('not yet')
            self.spawn.assert_called_once()
        child.kill()
        child.wait(timeout=2)
        self.assertEqual(client.predict('fresh').support, 5)
        self.assertEqual(self.spawn.call_count, 2)

    def test_idle_replacement_keeps_a_timely_greeting_past_the_startup_deadline(self):
        client = self.client(READY + 'input()', 'import time; time.sleep(.2)\n' + ECHO)
        with patch.object(probe, 'STARTUP_SECONDS', 1), patch.object(probe, 'REQUEST_SECONDS', .05):
            with self.assertRaises(RuntimeError):
                client.predict('broken session')
            with self.assertRaises(RuntimeError):
                client.predict('warming')
        time.sleep(1.05)
        self.assertEqual(client.predict('later').support, 5)
        self.assertEqual(self.spawn.call_count, 2)

    def test_idle_replacement_is_reaped_if_it_never_greets(self):
        client = self.client(READY + 'input()', 'import time; time.sleep(5)', ECHO)
        with patch.object(probe, 'STARTUP_SECONDS', .3), patch.object(probe, 'REQUEST_SECONDS', .05):
            with self.assertRaises(RuntimeError):
                client.predict('broken session')
            with self.assertRaises(RuntimeError):
                client.predict('warming')
        self.assertNotEqual(self.children[1].wait(timeout=1), 0)
        self.assertFalse(client._greeting.result(timeout=1))
        self.assertTrue(self.children[1].stdin.closed)
        self.assertTrue(self.children[1].stdout.closed)
        self.assertEqual(client.predict('next').support, 4)
        self.assertEqual(self.spawn.call_count, 3)

    def test_concurrent_calls_are_matched_and_queue_expiry_preserves_the_session(self):
        client = self.client(ECHO)
        for invalid in ['', ' ', None, ['context'], 'a' * 1001]:
            with self.assertRaises(RuntimeError):
                client.predict(invalid)
        with client._lock, patch.object(probe, 'REQUEST_SECONDS', .05):
            with self.assertRaisesRegex(RuntimeError, '^Probe busy$'):
                client.predict('queued')
        with ThreadPoolExecutor(max_workers=4) as pool:
            votes = pool.map(client.predict, ['x' * n for n in range(1, 21)])
            self.assertEqual([vote.support for vote in votes], list(range(1, 21)))
        self.spawn.assert_called_once()


if __name__ == '__main__':
    unittest.main()
