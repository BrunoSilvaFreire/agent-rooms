"""Installs into an empty home folder and into one with settings of its own. Run: python3 host/test_install.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

INSTALL = Path(__file__).with_name("install.py")
OWN_HOOK = {"hooks": [{"type": "command", "command": "say done"}]}


class Install(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve()
        for name in (".claude", ".codex", ".config/opencode", ".gemini/config", "dotfiles"):
            (self.home / name).mkdir(parents=True)

    def run_it(self, *args, key="secret-key", ok=True):
        done = subprocess.run([sys.executable, INSTALL, *args], input=key, text=True, capture_output=True, env={**os.environ, "HOME": str(self.home)})
        self.assertEqual(done.returncode == 0, ok, done.stdout + done.stderr)
        return done.stdout + done.stderr

    def files(self):
        return {str(p.relative_to(self.home)): (p.read_text(), oct(p.stat().st_mode)) for p in self.home.rglob("*") if p.is_file() and "before-agent-rooms" not in p.name}

    def put(self, name, text):
        (self.home / name).write_text(text)

    def test_own_settings_survive_and_uninstall_restores_them(self):
        settings = json.dumps({"model": "x", "hooks": {"Stop": [OWN_HOOK], "PreToolUse": [OWN_HOOK]}}, indent=2) + "\n"
        self.put("dotfiles/settings.json", settings)
        (self.home / ".claude/settings.json").symlink_to(self.home / "dotfiles/settings.json")
        self.put(".claude.json", json.dumps({"mcpServers": {"other": {"url": "u"}}, "name": "é"}, indent=2, ensure_ascii=False) + "\n")
        self.put(".claude/CLAUDE.md", "# Mine\n")
        self.put(".codex/config.toml", 'model = "x"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "say done"\n')
        self.put(".config/opencode/opencode.json", json.dumps({"mcp": {"servers": {"other": {}}}}, indent=2) + "\n")
        self.put(".gemini/config/mcp_config.json", json.dumps({"mcpServers": {"other": {}}}, indent=2) + "\n")
        before = self.files()

        self.run_it("--dry-run")
        self.assertEqual(self.files(), before)
        self.run_it("--url", "https://gateway.example:8443/", "--page", "https://rooms.example")
        once = self.files()
        self.run_it("--url", "https://gateway.example:8443", "--page", "https://rooms.example", key="")
        self.assertEqual(self.files(), once, "a second run changes nothing")

        self.assertTrue((self.home / ".claude/settings.json").is_symlink())
        stop = json.loads((self.home / "dotfiles/settings.json").read_text())["hooks"]["Stop"]
        self.assertEqual(stop[0], OWN_HOOK)
        self.assertEqual(len(stop), 2)
        self.assertEqual(sorted(json.loads((self.home / ".claude.json").read_text())["mcpServers"]), ["agents", "other"])
        self.assertIn("Bearer secret-key", (self.home / ".gemini/config/mcp_config.json").read_text())
        for name in (".config/agents-gateway/host-key", ".gemini/config/mcp_config.json"):
            self.assertEqual((self.home / name).stat().st_mode & 0o777, 0o600, name)
        everything = "".join(text for text, _ in once.values())
        self.assertNotIn("127.0.0.1:1879", everything)
        self.assertNotIn("{{", everything)

        self.run_it("--uninstall")
        after = self.files()
        for name, (text, _) in before.items():
            self.assertEqual(after[name][0], text, name)
        self.assertEqual({name for name in after if "agents-gateway" in name or "agent-rooms" in name}, set())

    def test_a_file_that_cannot_be_read_stops_everything(self):
        self.put(".config/opencode/opencode.jsonc", '{ // mine\n "a": 1 }')
        before = self.files()
        self.assertIn("Nothing was changed", self.run_it(ok=False))
        self.assertEqual(self.files(), before)
        self.run_it("--programs", "claude,codex")

    def test_a_codex_entry_made_by_hand_is_not_doubled(self):
        self.put(".codex/config.toml", '[mcp_servers.agents]\nurl = "x"\n')
        self.assertIn("already has an entry", self.run_it(ok=False))

    def test_a_missing_key_is_refused(self):
        self.assertIn("a key is needed", self.run_it(key="", ok=False))


if __name__ == "__main__":
    unittest.main()
