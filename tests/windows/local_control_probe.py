"""Probe one explicitly selected MXU process on Windows. Defaults to a read-only query."""

import argparse
import ctypes
from ctypes import wintypes
import json
import math
from pathlib import Path
import re
import sys
import time
import uuid

if sys.platform == "win32":
    import _winapi as win

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetNamedPipeServerProcessId.argtypes = [wintypes.HANDLE, wintypes.PULONG]
    kernel.GetNamedPipeServerProcessId.restype = wintypes.BOOL
    kernel.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, wintypes.PDWORD,
    ]
    kernel.QueryFullProcessImageNameW.restype = wintypes.BOOL

MAX_REQUEST = 16 * 1024
MAX_RESPONSE = 1024 * 1024
COMMANDS = ("context", "start", "get_run", "stop")


def _pipe_name(pid):
    return rf"\\.\pipe\mxu-local-control-v1-{pid}"


def _verify_server(pipe, exe, pid):
    actual_pid = wintypes.ULONG()
    if not kernel.GetNamedPipeServerProcessId(pipe, ctypes.byref(actual_pid)):
        raise ctypes.WinError(ctypes.get_last_error())
    if actual_pid.value != pid:
        raise PermissionError("Pipe server PID mismatch")
    process = win.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    try:
        path = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(path))
        if not kernel.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        if Path(path.value).resolve(strict=True) != exe:
            raise PermissionError("Pipe server executable path mismatch")
    finally:
        win.CloseHandle(process)


def _remaining_ms(deadline):
    remaining = math.ceil((deadline - time.monotonic()) * 1000)
    if remaining <= 0:
        raise TimeoutError("Local control deadline expired")
    return remaining


def _connect(name, deadline):
    # SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
    flags = win.FILE_FLAG_OVERLAPPED | 0x00110000
    while True:
        _remaining_ms(deadline)
        try:
            return win.CreateFile(name, win.GENERIC_READ | win.GENERIC_WRITE, 0,
                                  0, win.OPEN_EXISTING, flags, 0)
        except OSError as exc:
            if exc.winerror != win.ERROR_PIPE_BUSY:
                raise
            win.WaitNamedPipe(name, _remaining_ms(deadline))


def _finish(io, deadline):
    op, error = io
    if error == win.ERROR_IO_PENDING:
        try:
            if win.WaitForSingleObject(op.event, _remaining_ms(deadline)) == win.WAIT_TIMEOUT:
                raise TimeoutError("Local control I/O timed out")
        except BaseException:
            op.cancel()
            op.GetOverlappedResult(True)  # Drain cancelled I/O before releasing its buffer.
            raise
    size, error = op.GetOverlappedResult(False)
    if error:
        raise ctypes.WinError(error)
    return size


def _exchange(pipe, payload, deadline):
    _remaining_ms(deadline)
    if _finish(win.WriteFile(pipe, payload, overlapped=True), deadline) != len(payload):
        raise OSError("Incomplete request")
    line = bytearray()
    while len(line) < MAX_RESPONSE:
        _remaining_ms(deadline)
        read = win.ReadFile(pipe, 8192, overlapped=True)
        if not _finish(read, deadline):
            raise EOFError("Incomplete response")
        line.extend(read[0].getbuffer())
        if line.endswith(b"\n") and len(line) <= MAX_RESPONSE:
            return json.loads(line.decode("utf-8"))
    raise ValueError("Oversized response")


def probe(exe, pid, command="context", *, instance_id=None, run_id=None, request_id=None, timeout=10):
    """Send one request. Never retry a command after writing it to the pipe."""
    if sys.platform != "win32":
        raise OSError("This probe requires Windows")
    if type(pid) is not int or not 0 < pid <= 0xFFFFFFFF or not Path(exe).is_absolute():
        raise ValueError("An absolute executable path and a positive PID are required")
    if not 0 < timeout <= 60:
        raise ValueError("Timeout must be in (0, 60] seconds")
    if command not in COMMANDS or (instance_id is not None) != (command == "start") or (
        (run_id is not None) != (command in ("get_run", "stop"))
    ):
        raise ValueError("Unexpected command or missing/extra target ID")
    if request_id is None:
        request_id = str(uuid.uuid4())
    if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", request_id):
        raise ValueError("Invalid request ID")
    request = {"version": 1, "requestId": request_id, "command": command}
    if instance_id is not None:
        request["instanceId"] = instance_id
    if run_id is not None:
        request["runId"] = run_id
    if any(not isinstance(v, str) or not v.strip() for k, v in request.items() if k.endswith("Id")):
        raise ValueError("IDs must be nonempty strings")
    payload = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(payload) > MAX_REQUEST:
        raise ValueError("Request exceeds 16 KiB")
    exe = Path(exe).resolve(strict=True)
    deadline = time.monotonic() + timeout
    pipe = _connect(_pipe_name(pid), deadline)
    try:
        _verify_server(pipe, exe, pid)
        reply = _exchange(pipe, payload + b"\n", deadline)
    finally:
        win.CloseHandle(pipe)
    if (not isinstance(reply, dict) or type(reply.get("version")) is not int
            or reply["version"] != 1 or reply.get("requestId") != request_id):
        raise ValueError("Invalid or unrelated response")
    match reply:
        case {"ok": True, "data": _} | {"ok": False, "error": {"code": str()}}:
            return reply
        case _:
            raise ValueError("Invalid response fields")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--pid", required=True, type=int)
    parser.add_argument("command", choices=COMMANDS, nargs="?", default="context")
    parser.add_argument("--instance-id")
    parser.add_argument("--run-id")
    parser.add_argument("--request-id", default=str(uuid.uuid4()))
    parser.add_argument("--timeout", type=float, default=10)
    args = parser.parse_args()
    try:
        reply = probe(**vars(args))
    except (ValueError, OSError, EOFError) as exc:
        parser.exit(2, f"Request {args.request_id} failed: {exc}\n")
    sys.stdout.buffer.write((json.dumps(reply, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0 if reply["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
