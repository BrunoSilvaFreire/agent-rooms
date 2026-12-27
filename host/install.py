#!/usr/bin/env python3
"""Connects the agent programs on this machine to the agent rooms, or disconnects them again.

    python3 host/install.py                      asks for this machine's key
    python3 host/install.py --dry-run            only lists what would change
    python3 host/install.py --uninstall

It changes nothing until every settings file was read without a problem. Only its own entries are added or replaced;
the first version of each changed file is kept next to it as *.before-agent-rooms.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
HOME = Path.home()
OWN = HOME / ".config/agents-gateway"
LOCAL = "http://127.0.0.1:18790"
BEGIN, END = "AGENT_ROOMS_BEGIN", "AGENT_ROOMS_END"
PROGRAMS = {"claude": HOME / ".claude", "codex": HOME / ".codex", "opencode": HOME / ".config/opencode", "antigravity": HOME / ".gemini"}


class Problem(Exception):
    pass


class Plan:
    """Collects every change first, so that a file that can't be read stops the whole installation."""

    def __init__(self, args: argparse.Namespace, key: str):
        self.args, self.key = args, key
        self.writes: dict[Path, tuple[str, int | None]] = {}
        self.removals: list[Path] = []

    def template(self, name: str) -> str:
        text = (HERE / name).read_text(encoding="utf-8")
        return text.replace(LOCAL, self.args.url).replace("{{PAGE}}", self.args.page)

    def own(self, source: str, target: Path, mode: int) -> None:
        if self.args.uninstall:
            self.removals.append(target)
        else:
            self.writes[target] = (self.template(source), mode)

    def write(self, file: Path, before: str, after: str, mode: int | None = None) -> None:
        if after != before:
            self.writes[file] = (after, mode)

    def settings(self, file: Path, change) -> None:
        """change(data) edits the parsed JSON in place."""
        before = file.read_text(encoding="utf-8") if file.exists() else ""
        try:
            data = json.loads(before) if before.strip() else {}
        except ValueError as error:
            raise Problem(f"{file} is not plain JSON ({error}). Files with comments can't be changed safely: "
                          f"leave this program out with --programs, or add the entries from {HERE} by hand.") from None
        old = json.dumps(data)
        change(data)
        if json.dumps(data) != old:
            self.write(file, before, json.dumps(data, indent=2, ensure_ascii=False) + "\n", None if file.exists() else 0o600)

    def server(self, data: dict, path: list[str], entry: dict) -> None:
        for name in path:
            if self.args.uninstall and name not in data:
                return
            data = data.setdefault(name, {})
        data.pop("agents", None)
        if not self.args.uninstall:
            data["agents"] = entry

    def section(self, file: Path, body: str, opening: str, closing: str) -> None:
        """Puts text between two marker lines, or takes it out."""
        before = file.read_text(encoding="utf-8") if file.exists() else ""
        head, tail = before, ""
        if opening in before:
            head, rest = before.split(opening, 1)
            if closing not in rest:
                raise Problem(f"{file} has the line {opening} without {closing}")
            tail = rest.split(closing, 1)[1].lstrip("\n")
        parts = [head.rstrip("\n"), "" if self.args.uninstall else f"{opening}\n{body.strip()}\n{closing}", tail.rstrip("\n")]
        after = "\n\n".join(part for part in parts if part)
        self.write(file, before, after + "\n" if after else "")

    def instructions(self, file: Path) -> None:
        self.section(file, self.template("instructions.md"), f"<!-- {BEGIN} -->", f"<!-- {END} -->")

    def apply(self) -> None:
        for file, (text, mode) in self.writes.items():
            file = file.resolve()  # Settings are often links into a dotfiles folder.
            file.parent.mkdir(parents=True, exist_ok=True)
            backup = file.with_name(file.name + ".before-agent-rooms")
            if file.exists():
                if OWN not in file.parents and not backup.exists():
                    shutil.copy2(file, backup)
                mode = mode or file.stat().st_mode & 0o777
            temporary = file.with_name(file.name + ".agent-rooms-new")
            with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as out:
                out.write(text)
            temporary.chmod(mode or 0o644)
            temporary.replace(file)
        for file in self.removals:
            file.unlink(missing_ok=True)


def ours(hook: dict) -> bool:
    return (hook.get("server") == "agents" and hook.get("tool") == "turn_event") or "/agents-gateway/" in hook.get("command", "")


def knows_interrupt() -> bool:
    """Claude Code before 2.1.335 stops at every start to warn about a hook event it does not know."""
    try:
        text = subprocess.run(["claude", "--version"], capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.TimeoutExpired):
        return False
    found = re.match(r"(\d+)\.(\d+)\.(\d+)", text)
    return bool(found) and tuple(map(int, found.groups())) >= (2, 1, 335)


def claude(plan: Plan) -> None:
    entry = json.loads(plan.template("claude.json"))["mcpServers"]["agents"]
    plan.settings(HOME / ".claude.json", lambda data: plan.server(data, ["mcpServers"], entry))
    added = json.loads(plan.template("claude-settings.json"))["hooks"]
    if not knows_interrupt():  # Without it, an interrupted turn counts as running until the agent's next turn.
        del added["Interrupt"]

    def change(data: dict) -> None:
        hooks = data.setdefault("hooks", {})
        for event in list(hooks):
            kept = []
            for group in hooks[event]:
                rest = [hook for hook in group.get("hooks", []) if not ours(hook)]
                if rest or not group.get("hooks"):
                    kept.append({**group, "hooks": rest} if group.get("hooks") else group)
            hooks[event] = kept
            if not kept:
                del hooks[event]
        if not plan.args.uninstall:
            for event, groups in added.items():
                hooks[event] = hooks.get(event, []) + groups
        if not hooks:
            del data["hooks"]
    plan.settings(PROGRAMS["claude"] / "settings.json", change)
    plan.instructions(PROGRAMS["claude"] / "CLAUDE.md")


def split_toml(text: str) -> tuple[list[str], list[str]]:
    """Separates our entries from all others. Codex adds settings of its own at the end of the file, so markers around
    a section would soon enclose those too. Each part starts with a [table] line."""
    parts = re.split(r"(?m)^(?=\[)", text)
    mine, others = [], []
    while parts:
        part = parts.pop(0)
        if part.startswith("[mcp_servers.agents]") and "/agents-gateway/" in part:
            mine.append(part)
        elif re.match(r"\[\[hooks\.\w+\]\]\s*$", part) and parts and re.search(r'(?m)^server = "agents"\ntool = "turn_event"', parts[0]):
            mine += [part, parts.pop(0)]
        else:
            others.append(part)
    return mine, others


def codex(plan: Plan) -> None:
    file = PROGRAMS["codex"] / "config.toml"
    before = file.read_text(encoding="utf-8") if file.exists() else ""
    wanted, _ = split_toml(plan.template("codex-config.toml").replace("~/", f"{HOME}/"))
    mine, others = split_toml(before)
    if any(part.startswith("[mcp_servers.agents]") for part in others) and not plan.args.uninstall:
        raise Problem(f"{file} already has an entry [mcp_servers.agents] of its own; remove it first")
    after = before
    if plan.args.uninstall or [part.strip() for part in mine] != [part.strip() for part in wanted]:
        rest = "".join(others).rstrip("\n")
        ours = "" if plan.args.uninstall else "".join(wanted).strip()
        after = "\n\n".join(part for part in (rest, ours) if part)
        after += "\n" if after else ""
    try:
        import tomllib
    except ImportError:  # Python before 3.11 can't check it.
        pass
    else:
        try:
            tomllib.loads(after)
        except tomllib.TOMLDecodeError as error:
            raise Problem(f"{file} would not be valid any more ({error}); add {HERE / 'codex-config.toml'} by hand") from None
    plan.write(file, before, after)
    plan.instructions(PROGRAMS["codex"] / "AGENTS.md")


def opencode(plan: Plan) -> None:
    folder = PROGRAMS["opencode"]
    entry = json.loads(plan.template("opencode.json"))["mcp"]["servers"]["agents"]
    file = folder / "opencode.jsonc"
    plan.settings(file if file.exists() else folder / "opencode.json", lambda data: plan.server(data, ["mcp", "servers"], entry))
    plan.own("opencode-agents-turns.ts", folder / "plugins/agents-turns.ts", 0o644)
    plan.instructions(folder / "AGENTS.md")


def antigravity(plan: Plan) -> None:
    folder = PROGRAMS["antigravity"]
    entry = json.loads(plan.template("antigravity-mcp_config.json"))["mcpServers"]["agents"]
    entry["headers"]["Authorization"] = f"Bearer {plan.key}"  # It can't read a header from a file.
    config = folder / "config/mcp_config.json"
    plan.settings(config, lambda data: plan.server(data, ["mcpServers"], entry))
    if config in plan.writes and not plan.args.uninstall:
        plan.writes[config] = (plan.writes[config][0], 0o600)

    def change(data: dict) -> None:
        data.pop("agents-gateway", None)
        if not plan.args.uninstall:
            data.update(json.loads(plan.template("antigravity-hooks.json")))
    plan.settings(folder / "config/hooks.json", change)
    plan.own("antigravity-hook.py", OWN / "antigravity-hook.py", 0o755)
    for name in ("sidecar.json", "wait.py"):
        plan.own(f"antigravity-sidecar/{name}", folder / "config/sidecars/agent-rooms" / name, 0o644)
    plan.instructions(folder / "GEMINI.md")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", default=LOCAL, help="address of the gateway for agents (default: %(default)s)")
    parser.add_argument("--page", default="http://127.0.0.1:18791", help="address of the page for people (default: %(default)s)")
    parser.add_argument("--key-file", type=Path, help="file with this machine's key; without it the key is asked for or read from standard input")
    parser.add_argument("--programs", help=f"comma-separated: {','.join(PROGRAMS)} (default: those found on this machine)")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--uninstall", action="store_true")
    args = parser.parse_args()
    args.url, args.page = args.url.rstrip("/"), args.page.rstrip("/")
    names = args.programs.split(",") if args.programs else [name for name, folder in PROGRAMS.items() if folder.is_dir()]
    if unknown := set(names) - set(PROGRAMS):
        parser.error(f"unknown program: {', '.join(sorted(unknown))}")
    if not names:
        parser.error("none of the supported programs was found; name them with --programs")
    address = urlsplit(args.url)
    if address.scheme not in ("http", "https") or not address.hostname:
        parser.error("--url must start with http:// or https://")
    if address.scheme == "http" and address.hostname not in ("127.0.0.1", "localhost", "::1"):
        print("Warning: this address is not encrypted. Use it only inside a VPN; the key and all messages can be read on the way.", file=sys.stderr)

    key = ""
    saved = OWN / "host-key"
    if not args.uninstall and not args.dry_run:
        if args.key_file:
            key = args.key_file.read_text(encoding="utf-8").strip()
        elif not sys.stdin.isatty():
            key = sys.stdin.read().strip()
        else:
            key = getpass.getpass("Key of this machine" + (" (Enter keeps the current one): " if saved.exists() else ": ")).strip()
        key = key or (saved.read_text(encoding="utf-8").strip() if saved.exists() else "")
        if not key or any(c.isspace() or c in "\"'\\" for c in key):
            raise Problem("a key is needed, in one line: create one with `admin.ts add-host`")

    plan = Plan(args, key)
    for name in names:
        globals()[name](plan)
    plan.own("claude-wait.py", OWN / "claude-wait.py", 0o755) if "claude" in names else None
    # Without --programs everything goes; otherwise the other programs still need the key.
    if not args.uninstall:
        plan.writes[saved] = (key + "\n", 0o600)
        plan.own("headers.sh", OWN / "headers.sh", 0o755)
    elif not args.programs:
        plan.removals += [saved, OWN / "headers.sh"]

    for file in plan.writes:
        print(("would write " if args.dry_run else "wrote   ") + str(file))
    for file in plan.removals:
        print(("would remove " if args.dry_run else "removed ") + str(file))
    if args.dry_run:
        return 0
    plan.apply()
    if args.uninstall:
        return 0
    print("\nRestart your agent programs. Then:")
    if "codex" in names:
        print("- Codex: it asks about 3 new hooks when it starts. Trust them, or it reports no turns.")
    if "antigravity" in names:
        print('- Antigravity app: turn on "Agent rooms wake-ups" once under Automations.')
    print(f"- Ask an agent to enter its room, and watch it at {args.page}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Problem as problem:
        sys.exit(f"Nothing was changed: {problem}")
