"""Exercise the probe against private, randomly named test pipes without starting MXU."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch
import uuid

import local_control_probe as client

if sys.platform == "win32":
    import _winapi as win


@unittest.skipUnless(sys.platform == "win32", "Windows named pipes")
class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.pid = os.getpid()
        self.name = rf"\\.\pipe\mxu-probe-test-{uuid.uuid4()}"
        self.enterContext(patch.object(client, "_pipe_name", return_value=self.name))

    def exchange(self, command="context", *, response=None, pid=None, exe=None, **kwargs):
        pipe = win.CreateNamedPipe(
            self.name, win.PIPE_ACCESS_DUPLEX | win.FILE_FLAG_OVERLAPPED | win.FILE_FLAG_FIRST_PIPE_INSTANCE,
            8, 1, 65536, 16384, 1000, 0,  # PIPE_REJECT_REMOTE_CLIENTS
        )
        self.addCleanup(win.CloseHandle, pipe)
        pool = self.enterContext(ThreadPoolExecutor(max_workers=1))
        connect = win.ConnectNamedPipe(pipe, overlapped=True)
        future = pool.submit(client.probe, exe or sys.executable, pid or self.pid, command, **kwargs)
        deadline = time.monotonic() + 3
        client._finish((connect, win.ERROR_IO_PENDING), deadline)
        if response is not None:
            read = win.ReadFile(pipe, 16384, overlapped=True)
            client._finish(read, deadline)
            self.request = json.loads(read[0].getbuffer().decode("utf-8"))
            result = {"version": 1, "requestId": self.request["requestId"], **response}
            line = (json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8")
            # Include a reply larger than the client's read buffer and split it across writes.
            for chunk in (line[:10], line[10:]):
                client._finish(win.WriteFile(pipe, chunk, overlapped=True), deadline)
        return future.result(timeout=3)

    def test_context_and_fragmented_unicode_response(self):
        data = {"name": "日常" * 2000}
        reply = self.exchange(response={"ok": True, "data": data}, request_id="test_1")
        self.assertEqual(self.request, {"command": "context", "version": 1, "requestId": "test_1"})
        self.assertEqual(reply["data"], data)

    def test_explicit_start(self):
        reply = self.exchange("start", instance_id="selected", response={"ok": False, "error": {"code": "busy"}})
        self.assertEqual(self.request["instanceId"], "selected")
        self.assertNotIn("runId", self.request)
        self.assertEqual(reply["error"]["code"], "busy")

    def test_stop_only_targets_a_run(self):
        self.exchange("stop", run_id="run-1", response={"ok": True, "data": {}})
        self.assertEqual(self.request["runId"], "run-1")
        self.assertNotIn("instanceId", self.request)

    def test_mismatch_is_rejected_before_write(self):
        with patch.object(client, "_exchange") as send:
            with self.assertRaisesRegex(PermissionError, "PID"):
                self.exchange("start", instance_id="x", pid=self.pid + 1)
            send.assert_not_called()

    def test_exe_is_checked_even_when_pid_matches(self):
        with patch.object(client, "_exchange") as send:
            with self.assertRaisesRegex(PermissionError, "path"):
                self.exchange("start", instance_id="x", exe=Path(__file__).resolve())
            send.assert_not_called()

    def test_timeout_does_not_retry(self):
        with patch.object(client, "_exchange", wraps=client._exchange) as send:
            with self.assertRaises(TimeoutError):
                self.exchange("start", instance_id="x", timeout=0.15)
            send.assert_called_once()

    def test_uncorrelated_reply(self):
        with self.assertRaisesRegex(ValueError, "unrelated"):
            self.exchange("get_run", run_id="x", response={"ok": True, "data": None, "requestId": "another"})

    def test_reject_bad_arguments_before_connect(self):
        with patch.object(client, "_connect") as connect:
            for invalid in [
                {"command": "start"}, {"command": "stop", "instance_id": "x"},
                {"command": "unknown"}, {"command": "get_run", "run_id": ""},
                {"command": "start", "instance_id": "日" * 6000},
                {"request_id": "a" * 65}, {"request_id": "x\n"}, {"timeout": float("inf")},
            ]:
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    client.probe(sys.executable, self.pid, **invalid)
            with self.assertRaises(ValueError):
                client.probe("mxu.exe", self.pid)
            connect.assert_not_called()


if __name__ == "__main__":
    unittest.main()
