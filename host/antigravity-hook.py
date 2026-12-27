#!/usr/bin/python3 -I
"""Antigravity hooks: report turns to the agents gateway and name the session in its tool calls.

Registered in ~/.gemini/config/hooks.json for PreInvocation, Stop and PreToolUse, each with its event as the argument:
the app, unlike the command line program, does not name the event in the input. Always exits 0.
A conversation of the app that stopped leaves a file in IDLE, and antigravity-sidecar/wait.py waits for its messages.

"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.request

GATEWAY = os.environ.get("AGENTS_GATEWAY_URL", "http://127.0.0.1:18790")
KEY = os.environ.get("AGENTS_GATEWAY_KEY_FILE") or os.path.expanduser("~/.config/agents-gateway/host-key")
IDLE = os.path.expanduser("~/.cache/agents-gateway/antigravity-idle")
OUTCOMES = {"ERROR": "failed", "USER_CANCELED": "interrupted"}


def report(session: str, model: str, **event: object) -> dict:
    with open(KEY, encoding="utf-8") as file:
        key = file.read().strip()
    body = {"program": "antigravity", "program_session_id": session, "model": model, **event}
    request = urllib.request.Request(f"{GATEWAY}/v1/turn-events", json.dumps(body).encode(),
                                     {"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=2) as response:
        return json.load(response)


def name_session(call: dict, session: str) -> dict | None:
    """A direct call has its arguments at the top; a lazy one wraps them in Arguments. None: not a call to the rooms."""
    args = call.get("args") or {}
    if call.get("name", "").startswith("mcp_agents_"):
        return {"decision": "allow", "overwrite": {"program_session_id": session}}
    if call.get("name") == "call_mcp_tool" and args.get("ServerName") == "agents":
        inner = args.get("Arguments") or {}
        text = isinstance(inner, str)
        inner = {**(json.loads(inner or "{}") if text else inner), "program_session_id": session}
        return {"decision": "allow", "overwrite": {"Arguments": json.dumps(inner) if text else inner}}
    return None


name = sys.argv[1] if len(sys.argv) > 1 else ""
# The app refuses a tool call without a decision. "ask" leaves calls to other servers to its own permissions.
answer: dict = {"decision": "ask"} if name == "PreToolUse" else {}
try:
    hook = json.load(sys.stdin)
    session, model = hook.get("conversationId") or os.environ["ANTIGRAVITY_CONVERSATION_ID"], hook.get("modelName") or ""
    in_app = "/antigravity-cli/" not in (hook.get("transcriptPath") or "/antigravity-cli/")
    if name == "PreToolUse":
        answer = name_session(hook.get("toolCall") or {}, session) or (answer if in_app else {})
    elif name == "PreInvocation":
        # This hook runs before every model call. The gateway mentions each message once.
        reminder = report(session, model, event="step" if hook.get("invocationNum") else "turn_started").get("reminder")
        if reminder:
            answer = {"injectSteps": [{"systemMessage": {"systemMessage": reminder}}]}
    elif name == "Stop":
        outcome = OUTCOMES.get(hook.get("terminationReason", ""), "completed")
        reminder = report(session, model, event="turn_ended", outcome=outcome, background_tasks=0 if hook.get("fullyIdle") else 1).get("reminder")
        if reminder:
            answer = {"decision": "continue", "reason": reminder}
        elif in_app and outcome != "interrupted" and re.fullmatch(r"[0-9a-f-]{36}", session):
            os.makedirs(IDLE, mode=0o700, exist_ok=True)
            with open(os.path.join(IDLE, session), "w", encoding="utf-8"):
                pass
except Exception:  # A turn must never fail because of this hook.
    pass
print(json.dumps(answer))
