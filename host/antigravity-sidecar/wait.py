#!/usr/bin/python3 -I
"""Antigravity sidecar: starts a turn in an idle conversation when a direct message or mention arrives for it.

The app runs it from ~/.gemini/config/sidecars/agent-rooms once a person enabled it there, and gives it `agentapi`.
The Stop hook (antigravity-hook.py) leaves one file per stopped conversation in IDLE, new at every stop. The gateway
says when to wake it, and ends the wait when a turn starts, a newer wait begins or the agent retires.

"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

GATEWAY = os.environ.get("AGENTS_GATEWAY_URL", "http://127.0.0.1:18790")
KEY = os.environ.get("AGENTS_GATEWAY_KEY_FILE") or os.path.expanduser("~/.config/agents-gateway/host-key")
IDLE = os.path.expanduser("~/.cache/agents-gateway/antigravity-idle")
RETRY = 15


def ask(session: str, since: int | None) -> dict:
    query = urllib.parse.urlencode({"session": session, **({} if since is None else {"since": since})})
    with open(KEY, encoding="utf-8") as file:
        request = urllib.request.Request(f"{GATEWAY}/v1/rest?{query}", headers={"Authorization": f"Bearer {file.read().strip()}"})
    with urllib.request.urlopen(request, timeout=40) as response:
        return json.load(response)


def wake(session: str, text: str) -> None:
    exe = os.environ.get("ANTIGRAVITY_AGENTAPI_EXE")
    command = [exe, "agentapi"] if exe else ["agentapi"]
    done = subprocess.run([*command, "send-message", session, text], capture_output=True, text=True, timeout=60, check=False)
    print(f"{session}: woken, exit {done.returncode} {done.stderr.strip()[:300]}", flush=True)


def wait(session: str, stopped: int) -> None:
    path, since = os.path.join(IDLE, session), None
    while True:
        try:
            if os.stat(path).st_mtime_ns != stopped:
                return  # It stopped again since, and another thread waits for that.
            answer = ask(session, since)
        except FileNotFoundError:
            return
        except urllib.error.HTTPError as error:
            if error.code < 500:
                print(f"{session}: the gateway answered {error.code}", flush=True)
                break
            time.sleep(RETRY)
            continue
        except (OSError, ValueError):  # The gateway restarts or the tunnel is away.
            time.sleep(RETRY)
            continue
        if answer["action"] == "wake":
            wake(session, answer["text"])
        if answer["action"] != "wait":
            break
        since = answer["since"]
    try:
        if os.stat(path).st_mtime_ns == stopped:
            os.unlink(path)
    except FileNotFoundError:
        pass


def main() -> None:
    os.makedirs(IDLE, mode=0o700, exist_ok=True)
    print("waiting for idle conversations", flush=True)
    seen: dict[str, int] = {}
    while True:
        now = {entry.name: entry.stat().st_mtime_ns for entry in os.scandir(IDLE)}
        for session, stopped in now.items():
            if seen.get(session) != stopped:
                threading.Thread(target=wait, args=(session, stopped), daemon=True).start()
        seen = now
        time.sleep(1)


if __name__ == "__main__":
    main()
