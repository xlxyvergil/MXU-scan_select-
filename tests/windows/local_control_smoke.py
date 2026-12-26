"""Exercise local control against a disposable desktop client and a synthetic Win32 window.

Use a test host that runs mxu_lib::run() without requesting elevation. No emulator,
game, network service, existing configuration or ADB controller is required.
"""

import argparse
import json
import multiprocessing
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import uuid

from local_control_probe import probe


TARGET = "fixture-b"
OTHER = "fixture-a"
TASK = "截图"
PROJECT = "LocalControlSmoke"


def test_window(title, ready, done):
    # A dedicated synthetic surface, never an emulator or an existing application.
    import tkinter as tk

    root = tk.Tk()
    root.title(title)
    root.geometry("640x360+-3200+0")
    root.configure(background="#116644")
    tk.Label(root, text=title).pack(expand=True)

    def check_done():
        if done.is_set():
            root.destroy()
        else:
            root.after(100, check_done)

    root.after(100, ready.set)
    root.after(100, check_done)
    root.mainloop()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def prepare(folder, args, title):
    exe = folder / args.exe.name
    shutil.copy2(args.exe, exe)
    loader = args.exe.with_name("WebView2Loader.dll")
    if loader.exists():
        shutil.copy2(loader, folder)
    shutil.copytree(args.maafw, folder / "maafw")
    screenshot = json.loads(args.screenshot.read_text(encoding="utf-8-sig"))[TASK]
    if screenshot["action"] != {"type": "Screencap"} or screenshot["recognition"] != {
        "type": "And", "param": {"all_of": [{"recognition": "DirectHit"}]},
    }:
        raise ValueError("Expected the MaaFGO screenshot-only pipeline")
    node = {key: screenshot[key] for key in ("action", "recognition", "pre_delay", "post_delay", "focus")}
    if args.stop:
        node["post_delay"] = 10_000
    write_json(folder / "resource/pipeline/shot.json", {TASK: node})
    write_json(folder / "interface.json", {
        "interface_version": 2, "name": PROJECT, "version": "DEBUG_VERSION",
        "controller": [{
            "name": "Fixture", "type": "Win32", "display_raw": True,
            "win32": {"window_regex": f"^{title}$", "screencap": "GDI",
                      "mouse": "PostMessage", "keyboard": "PostMessage"},
        }],
        "resource": [{"name": "Test", "path": ["resource"]}],
        "task": [{"name": TASK, "entry": TASK}],
    })
    write_json(folder / f"config/mxu-{PROJECT}.json", {
        "version": "1.0", "lastActiveInstanceId": OTHER,
        "instances": [{
            "id": key, "name": "Same name", "controllerName": "Fixture",
            "resourceName": "Test", "savedDevice": {"windowName": title},
            "tasks": [{"id": f"{key}-shot", "taskName": TASK, "enabled": True, "optionValues": {}}],
        } for key in (OTHER, TARGET)],
        "settings": {
            "helpImproveSoftware": False, "onboardingCompleted": True,
            "mirrorChyan": {"autoUpdateEnabled": False}, "webServerEnabled": False,
            "autoRunOnLaunch": False, "minimizeToTray": False,
            "scheduledUpdateCheckEnabled": False, "skinId": "default",
        },
    })
    return exe


def wait_for(process, label, read, ready, timeout=30):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Test host exited with {process.returncode} during {label}")
        try:
            last = read()
            if ready(last):
                return last
        except (FileNotFoundError, TimeoutError, EOFError) as exc:
            last = str(exc)
        time.sleep(0.15)
    raise TimeoutError(f"Waiting for {label}, last response {last!r}")


def exercise(exe, process, stop):
    def call(command, **params):
        reply = probe(exe, process.pid, command, **params)
        if not reply["ok"]:
            raise AssertionError(f"{command} rejected: {reply}")
        return reply["data"]

    def check_context(reply):
        return reply["ok"] and any(item["id"] == TARGET for item in reply["data"]["instances"])

    context = wait_for(process, "desktop readiness",
                       lambda: probe(exe, process.pid, timeout=2), check_context)
    print("context", context["data"], flush=True)
    denied = probe(exe, process.pid, "start", instance_id=OTHER)
    if denied["ok"]:
        raise AssertionError(f"Unauthorized tab accepted: {denied}")

    request_id = uuid.uuid4().hex
    started = call("start", instance_id=TARGET, request_id=request_id)
    print("start", started, flush=True)
    run_id = started["runId"]
    if call("start", instance_id=TARGET, request_id=request_id)["runId"] != run_id:
        raise AssertionError("Retried start created another queue")

    def status():
        result = call("get_run", run_id=run_id)
        if result["runId"] != run_id or result["instanceId"] != TARGET:
            raise AssertionError(f"Wrong run: {result}")
        return result["status"]

    shots = exe.parent / "debug/screencap"
    if stop:
        # Only stop after the real task has saved a frame and entered its post-delay.
        wait_for(process, "running screenshot task", status,
                 lambda value: value == "running" and any(shots.glob("*.png")))
        print("stop", call("stop", run_id=run_id), flush=True)
    final = wait_for(process, "terminal status", status,
                     lambda value: value in {"succeeded", "failed", "stopped"})
    expected = "stopped" if stop else "succeeded"
    if final != expected:
        raise AssertionError(f"Expected {expected}, got {final}")
    if call("stop", run_id=run_id)["status"] != final:
        raise AssertionError("A late stop changed a terminal result")
    if call("start", instance_id=TARGET, request_id=request_id)["runId"] != run_id:
        raise AssertionError("Late retry started another task")
    history = exe.parent / "history"
    records = wait_for(process, "saved history",
                       lambda: json.loads((history / f"{TARGET}.json").read_text(encoding="utf-8")),
                       bool, timeout=8)
    if (len(records) != 1 or records[0]["result"] != expected or records[0]["id"] != run_id
            or (history / f"{OTHER}.json").exists()):
        raise AssertionError("Unexpected run history or wrong target tab")
    files = list(shots.glob("*.png"))
    if len(files) != 1 or not files[0].read_bytes().startswith(b"\x89PNG\r\n\x1a\n"):
        raise AssertionError(f"Expected one local PNG, got {files}")
    # GDI may clip most of the off-screen surface. Its right edge must still
    # contain the synthetic window's green marker, not a blank placeholder.
    import tkinter as tk
    root = tk.Tk()
    root.withdraw()
    try:
        image = tk.PhotoImage(file=str(files[0]))
        if image.get(image.width() - 2, 10) != (17, 102, 68):
            raise AssertionError("Synthetic capture marker missing")
    finally:
        root.destroy()
    print(f"PASS: {TARGET} {final}, history={records[0]['id']}, screenshot={files[0]}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--maafw", type=Path, required=True)
    parser.add_argument("--screenshot", type=Path, required=True)
    parser.add_argument("--stop", action="store_true", help="Stop during the screenshot post-delay")
    args = parser.parse_args()
    # The MXU startup path check intentionally blocks %TEMP% and unpacker directories.
    folder = Path(tempfile.mkdtemp(prefix="mxu-local-control-", dir=args.exe.resolve().parent))
    print(f"Evidence directory: {folder}", flush=True)
    title = f"MXUTarget-{uuid.uuid4().hex}"
    exe = prepare(folder, args, title)
    env = dict(os.environ, MXU_LOCAL_CONTROL=f"run:{TARGET}", MXU_LOCAL_CONTROL_TASK=TASK,
               WEBVIEW2_USER_DATA_FOLDER=str(folder / "webview-data"))
    env.pop("MXU_TELEMETRY_FORCE", None)
    ready, done = multiprocessing.Event(), multiprocessing.Event()
    window = multiprocessing.Process(target=test_window, args=(title, ready, done))
    window.start()
    try:
        if not ready.wait(10):
            raise TimeoutError("Synthetic window did not start")
        with (folder / "host.log").open("wb") as log:
            with subprocess.Popen([exe, "--autostart"], cwd=folder, env=env, stdout=log,
                                  stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW) as host:
                try:
                    exercise(exe, host, args.stop)
                finally:
                    if host.poll() is None:
                        host.terminate()
    finally:
        done.set()
        window.join(3)
        if window.is_alive():
            window.terminate()
            window.join(3)


if __name__ == "__main__":
    main()
