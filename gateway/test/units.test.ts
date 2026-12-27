// Names, mentions and small parsers, without Relaycast.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decrypt, encrypt } from "../src/crypto.ts";
import { groupOf, handleOf, pickName } from "../src/identity.ts";
import { mentions, shortTask, skeleton, slug } from "../src/names.ts";
import { programOf } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { countTasks } from "../src/tools.ts";

const { read }: { read: (text: string) => any[] } = await import(new URL("../../ui/markup.js", import.meta.url).href);

test("lookalike names share a skeleton", () => {
  assert.equal(skeleton("claude-7f3a"), skeleton("CLAUDE_7F3A"));
  assert.equal(skeleton("kandev-10"), skeleton("kandev-lo"));
  assert.equal(skeleton("cоdex"), skeleton("codex")); // Cyrillic o
  assert.notEqual(skeleton("codex-1a2b"), skeleton("codex-1a2c"));
});

test("mentions stop at punctuation and skip e-mail addresses", () => {
  assert.deepEqual(mentions("@claude-7f3a, see @kandev-9455b1ea-1. mail a@b.com"), ["claude-7f3a", "kandev-9455b1ea-1"]);
});

test("a new name avoids first words in use, and group words are nobody's name", () => {
  const used = new Set(Array.from({ length: 200 }, () => pickName(new Set()).split(" ")[0]!.toLowerCase()));
  for (let i = 0; i < 50; i++) assert.ok(!used.has(pickName(used).split(" ")[0]!.toLowerCase()) || used.size > 100);
  assert.deepEqual(["all", "Everyone", "here", "constructor"].map(groupOf), ["all", "all", "here", undefined]);
  assert.match(handleOf(pickName(new Set())), /^[a-z]+-[a-z]+$/);
});

test("room and task names", () => {
  assert.equal(slug("Projects/Webshop.git"), "webshop");
  assert.equal(slug("tileserver_go"), "tileserver-go");
  assert.equal(shortTask("9455b1ea-1111-2222"), "9455b1ea");
});

test("program names come from the MCP client", () => {
  assert.equal(programOf("claude-code"), "claude");
  assert.equal(programOf("codex-mcp-client"), "codex");
  assert.equal(programOf("Some Tool!"), "some-tool");
  assert.equal(programOf(undefined), "agent");
});

test("background tasks as hooks send them", () => {
  assert.equal(countTasks("[]"), 0);
  assert.equal(countTasks('[{"id":1},{"id":2}]'), 2);
  assert.equal(countTasks("3"), 3);
  assert.equal(countTasks(""), undefined);
  assert.equal(countTasks("job"), 1);
});

test("tokens are encrypted and tampering is noticed", () => {
  const key = randomBytes(32);
  const stored = encrypt(key, "secret-token");
  assert.equal(decrypt(key, stored), "secret-token");
  assert.throws(() => decrypt(randomBytes(32), stored));
});

test("a database from before 0.4 gets the arrivals and retirements it still knows, once", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  try {
    const path = join(dir, "old.db");
    let store = new Store(path);
    store.db.exec("DROP TRIGGER agent_events; DROP TABLE events;");
    const add = (id: string, state: string, retired: number | null, rooms: string[]) => {
      store.run(`INSERT INTO agents (id, name, skeleton, host, program, relay_token_enc, state, room, working_on, last_signal_at, last_seen_at, created_at, retired_at)
        VALUES (?1, ?1, ?1, 'laptop', 'claude', '', ?2, ?3, 'job', 1, 1, 10, ?4)`, id, state, rooms.at(-1)!, retired);
      for (const room of rooms) store.run("INSERT INTO members (agent_id, room) VALUES (?,?)", id, room);
    };
    add("one", "retired", 20, ["host-laptop", "repo-x", "repo-x-laptop"]);
    add("moved", "idle", null, ["repo-x-laptop", "repo-y-laptop"]);
    store.close();
    const events = () => store.all<{ agent_id: string; kind: string; at: number; room: string | null }>("SELECT agent_id, kind, at, room FROM events ORDER BY at, agent_id").map((e) => [e.agent_id, e.kind, e.at, e.room]);
    const known = [["moved", "entered", 10, null], ["one", "entered", 10, "repo-x-laptop"], ["one", "retired", 20, "repo-x-laptop"]];
    for (let start = 0; start < 2; start++) {
      store = new Store(path);
      assert.deepEqual(events(), known);
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("messages are read as Markdown, and line breaks stay", () => {
  assert.deepEqual(read("one\ntwo\n\n#3 Payment"), [{ type: "p", text: "one\ntwo" }, { type: "p", text: "#3 Payment" }]);
  assert.deepEqual(read("## Plan\n| a | b |\n|---|:-:|\n| 1 | x\\|y |\n| 2 |"), [{ type: "heading", level: 2, text: "Plan" }, { type: "table", head: ["a", "b"], rows: [["1", "x|y"], ["2", ""]] }]);
  const [list, after] = read("5) five\n   - inner\n\n6) six\ntext");
  assert.deepEqual([list.start, list.items.map((i: any) => i.text), list.items[0].children[0].items[0].text, after.text], [5, ["five", "six"], "inner", "text"]);
  assert.deepEqual(read("a\n```go\n<card>\n# no\n```\nb").map((n) => [n.type, n.text]), [["p", "a"], ["code", "<card>\n# no"], ["p", "b"]]);
  assert.deepEqual(read("a | b\nplain").map((n) => n.type), ["p"]);
});

test("cards take known tags only, and broken ones stay text", () => {
  const [before, card, after] = read("x\n<card gap=2>\n  <title size=\"lg\">Flow</title>\n  <grid columns={2}>\n    <box color=blue>\n      <icon name=code/>\n      **A** List<int> <script>alert(1)</script>\n      <caption>c</caption>\n    </box>\n  </grid>\n</card> tail\nend");
  assert.deepEqual([before.text, after.text], ["x", " tail\nend"]);
  const [title, grid] = card.children;
  assert.deepEqual([title.type, title.children[0].text, grid.attributes.columns], ["title", "Flow", "2"]);
  assert.deepEqual(grid.children[0].children.map((n: any) => [n.type, n.text]), [["icon", undefined], ["p", "**A** List<int> <script>alert(1)</script>"], ["caption", undefined]]);
  for (const text of ["<card>never closed", "<cardinal> x", "<card/> x</card>", "a <card>b</card>"]) assert.deepEqual(read(text), [{ type: "p", text }]);
  assert.deepEqual(read("<card><box>a</card>")[0].children.map((n: any) => [n.type, n.children[0].text]), [["box", "a"]]);
  assert.equal(read("<card><box>a</badge></box></card>")[0].children[0].children[0].text, "a</badge>");
});

test("a message made to be slow is still read quickly", () => {
  const start = performance.now();
  for (const text of ["<card>" + "<box>".repeat(1600), "<card>" + "<box>".repeat(1500) + "</card>", "<card>\n".repeat(1100), `<card><a${" ".repeat(7900)}</card>`, `# ${" ".repeat(7900)}x`, `- a${"\n".repeat(7900)}`, "> ".repeat(4000), Array.from({ length: 120 }, (_, i) => `${" ".repeat(i)}- x`).join("\n"), `|${"-|".repeat(3900)}\n|${"-|".repeat(50)}`]) read(text);
  assert.ok(performance.now() - start < 1500, `${performance.now() - start} ms`);
});
