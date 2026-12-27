#!/usr/bin/python3 -I
"""Claude Code Stop hook with asyncRewake: waits while the session is idle and wakes it for a direct message or mention.

Exit code 2 starts a turn with the text on stderr. The gateway ends the wait when a turn starts, a newer wait begins
or the agent retires. Each Stop starts one process, so at most one waits per session.

"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

GATEWAY = os.environ.get("AGENTS_GATEWAY_URL", "http://127.0.0.1:18790")
KEY = os.environ.get("AGENTS_GATEWAY_KEY_FILE") or os.path.expanduser("~/.config/agents-gateway/host-key")


def ask(session: str, since: int | None) -> dict:
    query = urllib.parse.urlencode({"session": session, **({} if since is None else {"since": since})})
    with open(KEY, encoding="utf-8") as file:
        request = urllib.request.Request(f"{GATEWAY}/v1/rest?{query}", headers={"Authorization": f"Bearer {file.read().strip()}"})
    with urllib.request.urlopen(request, timeout=40) as response:
        return json.load(response)


def main() -> int:
    if os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk"):
        return 0  # `claude -p` and SDK scripts end only when their hooks have ended, so waiting would keep them open.
    session, parent, since = json.load(sys.stdin)["session_id"], os.getppid(), None
    while os.getppid() == parent:  # Without its program nobody would read the message.
        try:
            answer = ask(session, since)
        except urllib.error.HTTPError as error:
            if error.code < 500:  # An older gateway or a wrong key: waiting does not help.
                return 0
            time.sleep(15)
            continue
        except (OSError, ValueError):  # The gateway restarts or the tunnel is away.
            time.sleep(15)
            continue
        if answer["action"] == "wake":
            print(answer["text"], file=sys.stderr)
            return 2
        if answer["action"] != "wait":
            return 0
        since = answer["since"]
    return 0


if __name__ == "__main__":
    sys.exit(main())
