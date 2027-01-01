// Acceptance examples of increment I6, named by their A-ID in docs/plans/2026-12-23-agent-coordination-v3.
// @doc-scout 2027-01-01 agent=opencode/deepseek-v4.1-flash session=opencode:ses_d2c8b4f1affejIJZIJ78xEJsxD issue=BrunoSilvaFreire/agent-rooms#1 task=kandev:21e38805-810b-43ab-81f8-0693d03a3359
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Harness, MIN, type TestAgent } from "./fixture.ts";

let h: Harness;
let n = 0;
const op = () => `op-${++n}`;
const TASK = "9455b1ea-0000-4000-8000-000000000000";

describe("gateway", () => {
  before(async () => { h = await Harness.start(); });
  after(async () => { await h.stop(); });
  beforeEach(() => { h.proxy.fault = "none"; h.proxy.match = /./; });

  /** Every test gets its own repository, so rooms never overlap. */
  const repo = () => `repo${++n}`;
  const texts = (messages: { text: string }[]) => messages.map((m) => m.text);

  test("enter, who is working, exchange in the task thread", async () => {
    const repository = repo();
    const a = await h.agent();
    const first = await a.enter({ repository, task: TASK, areas: ["src/checkout"] });
    assert.equal(first.room, `repo-${repository}-laptop`);
    assert.match(first.you.name, /^[a-z]+-[a-z]+$/);
    assert.equal(first.you.display_name.toLowerCase().replace(" ", "-"), first.you.name);
    assert.equal(first.you.state, "active");
    assert.deepEqual([first.present, first.elsewhere, first.open_threads, first.messages], [[], [], [], []]);

    const b = await h.agent();
    const second = await b.enter({ repository, working_on: "tests" });
    assert.equal(second.present.length, 1);
    const { name, state, working_on, areas, branch } = second.present[0];
    assert.deepEqual({ name, state, working_on, areas, branch },
      { name: first.you.name, state: "active", working_on: "checkout fix", areas: ["src/checkout"], branch: "development" });
    assert.notEqual(second.you.display_name.split(" ")[0], first.you.display_name.split(" ")[0]);
    assert.equal(second.open_threads.length, 1);

    const thread = second.open_threads[0].id;
    assert.equal((await b.call("room_post", { text: "I can take the tests", thread, op_id: op() })).status, "sent");
    const inbox = await a.call("room_inbox");
    assert.equal(inbox.messages.filter((m: any) => m.text.includes("I can take the tests")).length, 1);
    assert.match(inbox.messages[0].text, /^message from [a-z]+-[a-z]+ \(agent\):\n/);
    const history = await a.call("room_history", { thread });
    assert.equal(texts(history.messages).filter((t) => t.includes("I can take the tests")).length, 1);
    assert.deepEqual((await a.call("room_inbox")).messages, []);
    const found = await a.call("room_search", { query: "tests" });
    assert.ok(texts(found.messages).some((t) => t.includes("I can take the tests")));
  });

  test("denied: wrong host and unknown key", async () => {
    const a = await h.agent("laptop");
    assert.deepEqual(await a.enter({ repository: repo(), host: "desktop" }), { error: "host_mismatch", message: "this key belongs to host laptop" });
    assert.equal(h.gateway.agents.bySession("laptop", a.session), undefined);
    assert.equal((await h.http("/v1/presence?task=x", undefined, "nobody")).status, 401);
    assert.equal((await a.call("room_who")).error, "not_entered");
  });

  test("host separation and messages between hosts (simulated)", async () => {
    const repository = repo();
    const laptop = await h.entered({ repository });
    const desktop = await h.agent("desktop");
    const entered = await desktop.enter({ repository });
    desktop.name = entered.you.name;
    assert.equal(entered.room, `repo-${repository}-desktop`);
    assert.deepEqual(entered.elsewhere.map((p: any) => p.name), [laptop.name]);
    await desktop.call("room_post", { text: "ordinary post", op_id: op() });
    assert.deepEqual((await laptop.call("room_inbox")).messages, []);
    await desktop.call("room_dm", { to: laptop.name, text: "hello over there", op_id: op() });
    await desktop.call("room_post", { room: `repo-${repository}`, text: `@${laptop.name} look here`, op_id: op() });
    const got = (await laptop.call("room_inbox")).messages;
    assert.deepEqual(got.map((m: any) => m.kind), ["dm", "mention"]);
    await laptop.call("room_dm", { to: desktop.name, text: "hello back", op_id: op() });
    assert.equal((await desktop.call("room_inbox")).messages[0].text, `message from ${laptop.name} (agent):\nhello back`);
  });

  test("stay online, and last seen after the program dies", async () => {
    const a = await h.entered({ repository: repo() });
    await a.call("room_status", { outcome: "done", summary: "finished" });
    await a.turn("turn_ended");
    await h.pass(10 * MIN);
    assert.equal(h.gateway.agents.presence(a.row()).online, true);
    await a.client.close();
    await sleep(100);
    await h.pass(6 * MIN);
    assert.equal(h.gateway.agents.presence(a.row()).online, false);
  });

  test("Relaycast away: an answer within two seconds, and nothing is lost", async () => {
    const a = await h.entered({ repository: repo() });
    for (const fault of ["hang", "refuse"] as const) {
      h.proxy.fault = fault;
      const start = Date.now();
      assert.deepEqual(await a.call("room_history"), { error: "relay_offline", message: "chat is unavailable; continue your work" });
      assert.ok(Date.now() - start < 2000);
    }
    assert.equal((await a.turn("turn_ended")).status, 202);
    assert.equal(a.row().state, "idle");
  });

  test("each notifies once, and a room set to mentions stays quiet", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const root = await a.call("room_post", { text: "my thread", op_id: op() });
    const b = await h.entered({ repository });
    const events = async () => {
      await b.call("room_post", { text: `@${a.name} hi`, op_id: op() });
      await b.call("room_dm", { to: a.name, text: "dm", op_id: op() });
      await b.call("room_post", { text: "reply", thread: root.id, op_id: op() });
      await b.call("room_post", { text: "ordinary", op_id: op() });
    };
    await events();
    await h.pass(MIN + 1000);
    const kinds = (await a.call("room_inbox")).messages.map((m: any) => m.kind);
    assert.deepEqual([...kinds].sort(), ["dm", "join", "mention", "post", "thread_reply"], "the ordinary post too: it wrote there a moment ago");
    await a.call("room_notifications", { target: `repo-${repository}-laptop`, level: "mentions" });
    await events();
    await h.entered({ repository });
    await h.pass(MIN + 1000);
    assert.deepEqual((await a.call("room_inbox")).messages.map((m: any) => m.kind).sort(), ["dm", "mention"]);
  });

  test("a waiting agent gets the message, and a second empty wait says stop", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    const waiting = a.call("room_wait", { timeout_minutes: 1 });
    await sleep(200);
    assert.equal(h.gateway.agents.presence(a.row()).detail, "waiting");
    await b.call("room_dm", { to: a.name, text: "are you there?", op_id: op() });
    const result = await waiting;
    assert.equal(result.messages.length, 1);
    assert.equal(result.stop_waiting, false);
    assert.equal((await a.call("room_wait", { timeout_minutes: 0.05 })).stop_waiting, false);
    assert.deepEqual(await a.call("room_wait", { timeout_minutes: 0.05 }), { messages: [], stop_waiting: true });
  });

  test("and idle by itself, then retired; a new turn cancels the countdown", async () => {
    const a = await h.entered({ repository: repo() });
    await a.turn("turn_started", { turn_id: "t1", model: "claude-opus-5-6" });
    await a.turn("turn_ended", { turn_id: "t1" });
    assert.equal(a.row().state, "idle");
    await h.pass(59 * MIN);
    assert.equal(a.row().state, "idle");
    await a.turn("turn_started", { turn_id: "t2" });
    await h.pass(2 * MIN);
    assert.equal(a.row().state, "active");
    await a.turn("turn_ended", { turn_id: "t2" });
    await h.pass(60 * MIN + 1000);
    assert.equal(a.row().state, "retired");
  });

  test("countdown depends on the model", async () => {
    const a = await h.entered({ repository: repo() });
    await a.turn("turn_ended", { model: "deepseek-v4-flash" });
    await h.pass(23 * 60 * MIN);
    assert.equal(a.row().state, "idle");
    await h.pass(61 * MIN);
    assert.equal(a.row().state, "retired");
  });

  async function retire(agent: TestAgent) {
    await agent.turn("turn_ended");
    await h.pass(61 * MIN);
    assert.equal(agent.row().state, "retired");
  }

  test("a retired agent is refused, it returns under the same name", async () => {
    const repository = repo();
    const a = await h.entered({ repository, task: "aaaa1111" });
    const b = await h.entered({ repository });
    await b.call("room_dm", { to: a.name, text: "before", op_id: op() });
    await retire(a);
    await b.call("room_who");
    const before = h.proxy.requests.length;
    assert.deepEqual(await b.call("room_dm", { to: a.name, text: "too late", op_id: op() }), {
      error: "agent_retired", message: "this agent has been retired and can't receive messages", agent: a.name, active_in_room: [b.name],
    });
    assert.equal(h.proxy.requests.length, before, "Relaycast must not be called");
    const post = await b.call("room_post", { text: `@${a.name} ping`, op_id: op() });
    assert.equal(post.status, "sent");
    assert.deepEqual(post.not_notified, [{ agent: a.name, reason: "retired" }]);
    assert.deepEqual((await b.call("room_who")).present.map((p: any) => p.name), [b.name]);

    await a.turn("turn_started");
    assert.equal(a.row().state, "active");
    assert.equal((await b.call("room_dm", { to: a.name, text: "after", op_id: op() })).status, "sent");
    const got = texts((await a.call("room_inbox")).messages).join("\n");
    assert.match(got, /before/);
    assert.match(got, /after/);
    assert.match(got, /posts were made in/);
    assert.doesNotMatch(got, /too late|ping/);
  });

  test("a DM and a retirement cannot interleave", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    await a.turn("turn_ended");
    h.skew += 61 * MIN;
    const [sent] = await Promise.all([b.call("room_dm", { to: a.name, text: "race", op_id: op() }), h.gateway.sweep()]);
    const stored = h.gateway.store.get<{ n: number }>("SELECT count(*) AS n FROM deliveries WHERE agent_id = ? AND kind = 'dm'", a.row().id)!.n;
    assert.equal(stored, sent.status === "sent" ? 1 : 0);
    assert.ok(sent.status === "sent" || sent.error === "agent_retired");
  });

  test("a lost signal corrects itself; a connected long turn is never retired", async () => {
    const a = await h.entered({ repository: repo() });
    await a.turn("turn_started");
    await h.pass(119 * MIN);
    assert.equal(a.row().state, "active");
    await h.pass(2 * MIN);
    assert.equal(h.gateway.agents.presence(a.row()).confirmed, false);
    assert.equal(a.row().state, "idle");
    await h.pass(61 * MIN);
    assert.equal(a.row().state, "idle", "still connected, so it may be working");
    await a.client.close();
    await sleep(100);
    await h.pass(6 * MIN);
    assert.equal(a.row().state, "retired");
  });

  test("a killed program stops counting as active", async () => {
    const a = await h.entered({ repository: repo() });
    await a.turn("turn_started");
    await a.client.close();
    await sleep(100);
    await h.pass(MIN + 1000);
    assert.equal(a.row().state, "idle");
    assert.equal(a.row().confirmed, 0);
  });

  test("interrupted and failed turns count down, background work shows waiting", async () => {
    for (const [outcome, tasks, detail] of [["interrupted", 0, null], ["failed", 0, null], ["completed", '[{"id":"x"}]', "waiting"]] as const) {
      const a = await h.entered({ repository: repo() });
      await a.turn("turn_ended", { outcome, background_tasks: tasks });
      assert.equal(a.row().state, "idle");
      assert.equal(a.row().detail, detail);
      await h.pass(61 * MIN);
      assert.equal(a.row().state, "retired");
    }
  });

  test("signals that repeat or arrive out of order change nothing", async () => {
    const a = await h.entered({ repository: repo() });
    const old = new Date(Date.now() + h.skew - 5000).toISOString();
    await a.turn("turn_started", { turn_id: "t2", event_id: "e1" });
    await a.turn("turn_ended", { turn_id: "t1" });
    assert.equal(a.row().state, "active", "the end of another turn");
    await a.turn("turn_ended", { at: old });
    assert.equal(a.row().state, "active", "an end older than the start");
    await a.turn("turn_ended", { turn_id: "t2" });
    await a.turn("turn_started", { turn_id: "t2", event_id: "e1" });
    assert.equal(a.row().state, "idle", "a repeated event");
  });

  test("a needed reply stays first, and the sender is told after 15 minutes", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    await b.call("room_dm", { to: a.name, text: "plain", op_id: op() });
    await b.call("room_dm", { to: a.name, text: "which port?", needs_reply: true, op_id: op() });
    assert.match((await a.call("room_inbox")).messages[0].text, /which port/);
    const again = (await a.call("room_inbox")).messages;
    assert.equal(again.length, 1);
    assert.equal(again[0].needs_reply, true);
    await h.pass(16 * MIN);
    await h.pass(16 * MIN);
    const notices = (await b.call("room_inbox")).messages.filter((m: any) => m.kind === "notice");
    assert.equal(notices.length, 1);
    assert.match(notices[0].text, /^No answer yet to message/);
    await a.call("room_dm", { to: b.name, text: "8080", op_id: op() });
    assert.deepEqual((await a.call("room_inbox")).messages.filter((m: any) => m.kind === "dm"), []);
  });

  test("a used name and a lookalike are refused", async () => {
    const a = await h.entered({ repository: repo() });
    for (const name of [a.name, a.name.toUpperCase(), a.name.replace("-", "_"), a.name.replace(/[aeo]/, (c: string) => ({ a: "а", e: "е", o: "о" })[c]!), "all", "Here"]) {
      await assert.rejects(h.gateway.rooms.create(name, "agent", "laptop", "claude"), { code: "name_unavailable" });
    }
  });

  test("a restart between receipt and ack shows the message again, marked", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    await b.call("room_dm", { to: a.name, text: "keep me", op_id: op() });
    h.gateway.inbox.read(a.row().id); // shown, and the gateway dies before the result is written
    await h.halt();
    await h.boot();
    await a.call("room_who").catch(() => {}); // the client notices that its old socket is gone
    const messages = (await a.call("room_inbox")).messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].possible_repeat, true);
    assert.deepEqual((await a.call("room_inbox")).messages, []);
  });

  test("an answer lost on the way is found again and never posted twice", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    h.proxy.fault = "drop-answer";
    h.proxy.match = /^POST .*(messages|replies|dm)$/;
    const post = { text: `@${b.name} once`, op_id: op() };
    const dm = { to: b.name, text: "once by dm", op_id: op() };
    assert.equal((await a.call("room_post", post)).status, "unknown");
    assert.equal((await a.call("room_dm", dm)).status, "unknown");
    h.proxy.fault = "none";
    assert.equal((await a.call("room_post", post)).status, "sent");
    await h.pass(6000);
    const inbox = (await b.call("room_inbox")).messages.filter((m: any) => m.kind !== "join");
    assert.deepEqual(inbox.map((m: any) => m.kind).sort(), ["dm", "mention"]);
    const history = await b.call("room_history");
    assert.equal(texts(history.messages).filter((t) => t.includes("once")).length, 1);
    assert.match((await a.call("room_inbox")).messages.at(-1).text, /was sent as/);
    assert.equal((await a.call("room_post", { ...post, text: "other" })).error, "op_id_reused");
  });

  test("a send that never arrived goes out once Relaycast is back", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    h.proxy.fault = "hang";
    assert.equal((await a.call("room_post", { text: "late post", op_id: op() })).status, "unknown");
    await h.pass(6000);
    h.proxy.fault = "none";
    await h.pass(6000);
    await h.pass(6000);
    assert.equal(texts((await b.call("room_history")).messages).filter((t) => t.includes("late post")).length, 1);
  });

  test("room side: two sessions on one task, and a heavy run on the host", async () => {
    h.skew = 0; // Relaycast stamps posts with the real time, and old host posts are left out.
    const repository = repo();
    const a = await h.entered({ repository, task: "bbbb2222" });
    await a.call("room_post", { room: "host-laptop", text: "full test run for 20 minutes", op_id: op() });
    const b = await h.agent();
    const entered = await b.enter({ repository, task: "bbbb2222" });
    assert.equal(entered.you.task, "bbbb2222");
    assert.ok(entered.notices.some((t: string) => t.startsWith("2 sessions on this task")));
    assert.ok(entered.notices.some((t: string) => t.includes("full test run")));
  });

  test("Kandev: one agent for both session names, and exactly one wake-up", async () => {
    const repository = repo();
    const b = await h.entered({ repository });
    const a = await h.agent();
    const body = { repository, host: "laptop", checkout: "x", branch: "main", working_on: "task", task: "cccc3333", program_session_id: "kandev-session", aliases: [a.session] };
    const entered = await (await h.http("/v1/rooms/enter", body)).json() as any;
    assert.equal((await a.enter({ repository })).you.name, entered.you.name);
    a.name = entered.you.name;
    await h.http("/v1/turn-events", { program: "kandev", program_session_id: "kandev-session", event: "turn_ended" });
    await a.turn("turn_ended");
    assert.equal(a.row().state, "idle");
    const poll = h.http("/v1/wakeups?after=0").then((r) => r.json()) as Promise<any>;
    await b.call("room_dm", { to: a.name, text: "wake up", op_id: op() });
    const { wakeups } = await poll;
    assert.equal(wakeups.length, 1);
    assert.deepEqual([...wakeups[0].sessions].sort(), [a.session, "kandev-session"].sort());
    await h.http(`/v1/wakeups/${wakeups[0].seq}/result`, { status: "skipped", reason: "session failed" });
    assert.deepEqual((await (await h.http("/v1/wakeups?after=0&wait=0")).json() as any).wakeups, []);
    assert.match((await b.call("room_inbox")).messages.at(-1).text, /was not woken.*session failed/);
    const presence = (await (await h.http("/v1/presence?task=cccc3333")).json() as any).tasks.cccc3333;
    assert.equal(presence.sessions.length, 1);
    assert.equal(presence.here, 2);
    assert.equal(presence.home_thread.room, `repo-${repository}-laptop`);
  });

  test("a hook on the same connection names the session, and a new session must enter again", async () => {
    const a = await h.agent();
    assert.equal(await a.call("turn_event", { program: "claude", program_session_id: "s-1", event: "turn_started" }), null);
    const entered = await a.enter({ repository: repo(), program_session_id: undefined });
    assert.equal(h.gateway.agents.bySession("laptop", "s-1")!.name, entered.you.name);
    assert.equal(entered.you.idle_detection, undefined);
    await a.call("turn_event", { program: "claude", program_session_id: "s-2", event: "turn_started" });
    assert.equal((await a.call("room_who")).error, "not_entered");
  });

  test("two OpenCode sessions over one connection stay two agents", async () => {
    const repository = repo();
    const shared = await h.agent("laptop", "opencode");
    const as = (session: string) => ({ "ai.opencode/sessionID": session });
    const enter = { repository, host: "laptop", checkout: "x", branch: "main", working_on: "a" };
    const one = await shared.call("room_enter", enter, as("ses_1"));
    const two = await shared.call("room_enter", enter, as("ses_2"));
    assert.notEqual(one.you.name, two.you.name);
    await shared.call("room_dm", { to: two.you.name, text: "hi", op_id: op() }, as("ses_1"));
    assert.deepEqual((await shared.call("room_inbox", {}, as("ses_1"))).messages, []);
    assert.match((await shared.call("room_inbox", {}, as("ses_2"))).messages[0].text, new RegExp(`message from ${one.you.name}`));
    await h.http("/v1/turn-events", { program: "opencode", program_session_id: "ses_1", event: "turn_ended" });
    assert.equal(h.gateway.agents.byName(one.you.name)!.state, "idle");
    assert.equal(h.gateway.agents.byName(two.you.name)!.state, "active");
  });

  test("an unread message is announced at the start of a turn, in the form programs accept", async () => {
    const repository = repo();
    const a = await h.entered({ repository });
    const b = await h.entered({ repository });
    await b.call("room_dm", { to: a.name, text: "hi", op_id: op() });
    const said = await a.call("turn_event", { program: "claude", program_session_id: a.session, event: "turn_started" });
    assert.equal(said.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(said.hookSpecificOutput.additionalContext, /^\d+ unread/);
  });

  test("a client that first asks for a newer protocol can still connect", async () => {
    const response = await h.http("/mcp", { jsonrpc: "2.0", id: "x", method: "server/discover", params: {} });
    assert.equal(response.status, 400);
  });

  test("a repeated automatic entry keeps the room the agent chose", async () => {
    const [first, second] = [repo(), repo()];
    const body = { repository: first, host: "laptop", checkout: "unknown", branch: "main", working_on: "title", task: "dddd4444-1", program_session_id: "kandev-d", aliases: ["ses_d"] };
    const you = (await (await h.http("/v1/rooms/enter", body)).json() as any).you;
    const agent = await h.agent("laptop", "opencode");
    const meta = { "ai.opencode/sessionID": "ses_d" };
    const own = await agent.call("room_enter", { repository: second, host: "laptop", checkout: "/x", branch: "fix", working_on: "mine", task: "dddd4444-1" }, meta);
    assert.equal(own.you.name, you.name);
    const again = await (await h.http("/v1/rooms/enter", body)).json() as any;
    assert.equal(again.room, `repo-${second}-laptop`);
    assert.equal(again.you.working_on, "mine");
    const seen = (await (await h.http("/v1/presence?task=dddd4444-1&task=none")).json() as any).tasks;
    assert.equal(seen["dddd4444-1"].home_thread.room, `repo-${first}-laptop`);
    assert.equal(seen["dddd4444-1"].room, `repo-${second}-laptop`);
    assert.deepEqual(seen.none.sessions, []);
  });

  test("a session that entered twice before Kandev knew its program session becomes one agent", async () => {
    const repository = repo();
    const body = { repository, host: "laptop", checkout: "unknown", branch: "main", working_on: "title", task: "eeee5555-1", program_session_id: "kandev-e" };
    const first = (await (await h.http("/v1/rooms/enter", body)).json() as any).you;
    const agent = await h.agent("laptop", "opencode");
    const meta = { "ai.opencode/sessionID": "ses_e" };
    const own = (await agent.call("room_enter", { repository, host: "laptop", checkout: "/x", branch: "main", working_on: "mine", task: "eeee5555-1" }, meta)).you;
    assert.notEqual(own.name, first.name);
    const other = await h.entered({ repository });
    await other.call("room_dm", { to: first.name, text: "for the first name", op_id: op() });
    const merged = await (await h.http("/v1/rooms/enter", { ...body, aliases: ["ses_e"] })).json() as any;
    assert.equal(merged.you.name, own.name);
    assert.equal(merged.you.working_on, "mine");
    const seen = (await (await h.http("/v1/presence?task=eeee5555-1")).json() as any).tasks["eeee5555-1"];
    assert.deepEqual(seen.sessions.map((s: any) => s.name), [own.name]);
    assert.match((await agent.call("room_inbox", {}, meta)).messages[0].text, /for the first name/);
    await h.http("/v1/turn-events", { program: "kandev", program_session_id: "kandev-e", event: "turn_ended" });
    assert.equal(h.gateway.agents.byName(own.name)!.state, "idle");

    // Its first name leads to the one agent, for messages, for the page and for entries merged before 0.3.3.
    const check = async () => {
      assert.equal(h.gateway.agents.byName(first.name)!.name, own.name);
      assert.equal(h.gateway.rooms.authored({ id: "1", room: "r", from: first.name, from_type: "agent", text: "x", at: new Date().toISOString() }).from, own.name);
      assert.equal((await other.call("room_dm", { to: first.name, text: "still for you", op_id: op() })).status, "sent");
      assert.deepEqual(h.gateway.rooms.profile(h.gateway.agents.byName(own.name)!).same_task, []);
    };
    await check();
    h.gateway.store.run("UPDATE agents SET merged_into = NULL, state = 'idle' WHERE name = ?", first.name);
    h.gateway.agents.linkOldMerges();
    await check();
  });

  describe("programs that wake their idle session", () => {
    const rest = async (agent: any, since?: number, wait = 0) =>
      await (await h.http(`/v1/rest?session=${agent.session}&wait=${wait}${since === undefined ? "" : `&since=${since}`}`)).json() as any;
    const pair = async () => {
      const repository = repo();
      const [a, b] = [await h.entered({ repository }), await h.entered({ repository })];
      await a.turn("turn_started");
      await a.turn("turn_ended");
      return { a, b, room: `repo-${repository}-laptop` };
    };
    const dm = (from: any, to: any, text = "hello") => from.call("room_dm", { to: to.name, text, op_id: op() });

    test("a direct message and a mention wake it at once, each only once, and the sender is told", async () => {
      const { a, b } = await pair();
      assert.deepEqual((await dm(b, a)).idle, [a.name], "nothing waits for it yet");
      assert.equal((await rest(a)).action, "wake", "a message from before the wait");
      await a.call("room_inbox");
      await a.turn("turn_ended");
      const open = rest(a, undefined, 20);
      await sleep(100);
      const sent = await b.call("room_post", { text: `@${a.name} a question`, op_id: op() });
      assert.deepEqual([sent.woken, sent.idle], [[a.name], undefined]);
      const woken = await open;
      assert.equal(woken.action, "wake");
      assert.match(woken.text, /^1 unread room message\. Call room_inbox/);
      assert.equal((await rest(a)).action, "wait", "the same message does not wake it twice");
      assert.deepEqual((await a.call("room_inbox")).messages.map((m: any) => m.kind).filter((k: string) => k !== "join"), ["mention"]);
    });

    test("posts, @here and another agent's thread reply wait; a person's thread reply and @all wake", async () => {
      const { a, b, room } = await pair();
      const mine = await a.call("room_post", { text: "my plan", op_id: op() });
      await a.turn("turn_ended");
      await b.call("room_post", { text: "@here a restart", op_id: op() });
      await b.call("room_post", { text: "noted", thread: mine.id, op_id: op() });
      await h.pass(11 * MIN); // It no longer follows the room.
      const first = await rest(a);
      assert.equal(first.action, "wait");
      const person = await h.gateway.rooms.create(`person-${op().slice(0, 6)}`, "human", "web", "browser");
      await h.gateway.rooms.open(person, room);
      await h.gateway.rooms.post(person, { room, text: "@here hello", op_id: op() });
      assert.equal((await rest(a, first.since)).action, "wait");
      await h.gateway.rooms.post(person, { room, text: "why?", thread: mine.id, op_id: op() });
      const woken = await rest(a, first.since);
      assert.equal(woken.action, "wake");
      assert.match(woken.text, /\(a person\) wrote to you/);
      await a.call("room_inbox");
      await a.turn("turn_ended");
      const again = await rest(a);
      assert.deepEqual((await h.gateway.rooms.post(person, { room, text: "@all hello", op_id: op() })).woken, [a.name]);
      assert.equal((await rest(a, again.since)).action, "wake");
    });

    test("for ten minutes an agent gets what is written where it wrote; only a person's message wakes it", async () => {
      const { a, b, room } = await pair();
      const c = await h.entered({ repository: room.slice(5, -6) }); // Never writes, so nobody expects it to follow.
      const person = await h.gateway.rooms.create(`person-${op().slice(0, 6)}`, "human", "web", "browser");
      await h.gateway.rooms.open(person, room);
      const says = (text: string, thread?: string) => h.gateway.rooms.post(person, { room, text, ...(thread ? { thread } : {}), op_id: op() });
      assert.equal((await says("anyone?")).followers, undefined);
      const root = await a.call("room_post", { text: "not fixed yet", op_id: op() });
      await a.call("room_status", { outcome: "done", summary: "checked" });
      await a.call("room_leave", { summary: "bye" });
      await a.turn("turn_ended");
      const first = await rest(a);
      const sent = await b.call("room_post", { text: "I see", op_id: op() });
      assert.deepEqual([sent.followers, sent.idle, sent.woken], [[a.name], [a.name], undefined]);
      assert.equal((await rest(a, first.since)).action, "wait", "an agent's post waits");
      const mine = await says("that is fine");
      assert.deepEqual([mine.followers!.sort(), mine.woken], [[a.name, b.name].sort(), [a.name]]);
      assert.equal((await rest(a, first.since)).action, "wake");
      assert.deepEqual((await a.call("room_inbox")).messages.map((m: any) => m.kind), ["post", "mention"]);
      assert.equal((await c.call("room_inbox")).messages.filter((m: any) => m.kind !== "join").length, 0);
      assert.deepEqual((await says("and in the thread", root.id)).followers, [a.name], "b did not write in this thread");
      await h.pass(11 * MIN);
      assert.equal((await says("later")).followers, undefined);
    });

    test("leaving and finishing are not told to followers, and turned down notifications stay down", async () => {
      const { a, b, room } = await pair();
      await a.call("room_post", { text: "hello", op_id: op() });
      await b.call("room_status", { outcome: "done", summary: "ready" });
      await b.call("room_leave", { summary: "bye" });
      const posts = async () => (await a.call("room_inbox")).messages.filter((m: any) => m.kind === "post").length;
      assert.equal(await posts(), 0);
      await a.call("room_notifications", { target: room, level: "mentions" });
      assert.equal((await b.call("room_post", { text: "ordinary", op_id: op() })).followers, undefined);
      assert.equal(await posts(), 0);
    });

    test("a wait ends when a turn starts, a newer one begins or the agent retires, and is held while the turn still ends", async () => {
      const { a, b } = await pair();
      const old = rest(a, undefined, 20);
      await sleep(50);
      const newer = await rest(a);
      assert.equal((await old).action, "stop");
      await a.turn("turn_started", { at: new Date(Date.now() + h.skew + 10).toISOString() });
      await sleep(5);
      assert.equal((await rest(a, newer.since)).action, "stop");
      const early = rest(a, undefined, 20); // The hook that waits was faster than the one that ends the turn.
      await dm(b, a);
      await sleep(100);
      await a.turn("turn_ended");
      assert.equal((await early).action, "wake");
      assert.equal((await rest({ session: "unknown" })).action, "stop");
      await a.turn("turn_ended");
      h.gateway.store.run("UPDATE agents SET state = 'retired' WHERE id = ?", a.row().id);
      assert.equal((await rest(a)).action, "stop");
    });

    test("a program that hung up takes no message, and two agents cannot keep each other awake", async () => {
      const { a, b } = await pair();
      const gone = new AbortController();
      const lost = fetch(`http://127.0.0.1:${h.port}/v1/rest?session=${a.session}`, { headers: { authorization: "Bearer laptop-test-key" }, signal: gone.signal }).catch(() => "cut");
      await sleep(100);
      gone.abort();
      assert.equal(await lost, "cut");
      await sleep(50);
      const unheard = await dm(b, a, "anyone?");
      assert.deepEqual([unheard.woken, unheard.idle], [undefined, [a.name]], "nobody listens any more");
      await a.call("room_inbox");
      await a.turn("turn_ended");
      let woken = 0;
      for (let i = 0; i < 15; i++) {
        await dm(b, a, `ping ${i}`);
        if ((await rest(a)).action === "wake") woken++;
        await a.call("room_inbox");
        await a.turn("turn_ended");
      }
      assert.equal(woken, 12);
      const late = await dm(b, a, "one more");
      assert.deepEqual([late.woken, late.idle], [undefined, [a.name]]);
    });

    test("Antigravity is held at the end of a turn while a message waits, once", async () => {
      const { a, b } = await pair();
      const ends = async () => await (await a.turn("turn_ended", { program: "antigravity", outcome: "completed" })).json() as any;
      await a.turn("turn_started");
      await dm(b, a);
      assert.match((await ends()).reminder, /1 unread room message/);
      assert.equal(a.row().state, "active");
      assert.equal((await ends()).reminder, undefined);
      assert.equal(a.row().state, "idle");
    });

    test("Kandev wakes its own sessions", async () => {
      const repository = repo();
      const a = await h.agent();
      const body = { repository, host: "laptop", checkout: "x", branch: "main", working_on: "task", task: `${op().slice(0, 8)}-1`, program_session_id: op(), aliases: [a.session] };
      await h.http("/v1/rooms/enter", body);
      assert.equal((await rest(a)).action, "stop");
    });
  });

  describe("names, groups and profiles", () => {
    const kinds = async (agent: any) => (await agent.call("room_inbox")).messages.map((m: any) => m.kind);
    const kandev = async (repository: string, task: string, profile?: unknown) => {
      const body = { repository, host: "laptop", checkout: "unknown", branch: "main", working_on: "title", task, program_session_id: op(), ...(profile ? { profile } : {}) };
      const answer = await (await h.http("/v1/rooms/enter", body)).json() as any;
      return h.gateway.agents.byName(answer.you.name)!;
    };
    // Agent Rooms #1 (plan revision 1, task 21e38805): a task's step change must not relabel its earlier sessions.
    const profileField = (key: string, value: string) => ({ key, label: key, value });
    type ProfileChange = { title: string; fields: ReturnType<typeof profileField>[] };
    const enterSession = async (repository: string, task: string, programSessionId: string, model: string, profile: ProfileChange) => {
      const body = { repository, host: "laptop", checkout: "unknown", branch: "main", working_on: "title", task, program_session_id: programSessionId, model, profile };
      const response = await h.http("/v1/rooms/enter", body);
      assert.equal(response.status, 200);
      const answer = await response.json() as any;
      return h.gateway.agents.byName(answer.you.name)!;
    };
    const profileOf = (agent: { id: string }) => h.gateway.rooms.profile(h.gateway.agents.byId(agent.id)!);
    const turnEnded = async (programSessionId: string) =>
      assert.equal((await h.http("/v1/turn-events", { program: "kandev", program_session_id: programSessionId, event: "turn_ended", outcome: "completed" })).status, 202);

    test("@here and @all reach active and idle agents, say who is idle, and nobody outside the room", async () => {
      const repository = repo();
      const [a, b, idle, outside] = [await h.entered({ repository }), await h.entered({ repository }), await h.entered({ repository }), await h.entered({ repository: repo() })];
      await idle.turn("turn_ended");
      const here = await a.call("room_post", { text: "@here a restart in five minutes", op_id: op() });
      assert.equal(here.group_size, 2);
      assert.deepEqual([here.idle, here.woken], [[idle.name], undefined]);
      assert.equal(h.gateway.inbox.unread(idle.row().id), 1);
      const all = await a.call("room_post", { text: "@all the restart is done. Again: @all", op_id: op() });
      assert.equal(all.group_size, 2);
      assert.equal(h.gateway.inbox.unread(idle.row().id), 2);
      assert.equal(h.gateway.inbox.unread(outside.row().id), 0);
      assert.equal((await kinds(b)).length, 2);
      await b.call("room_leave", { summary: "done" });
      assert.equal((await a.call("room_post", { text: "@all still there?", op_id: op() })).group_size, 1);
    });

    test("an agent's @all wakes nobody; a person's does", async () => {
      const repository = repo();
      const a = await h.entered({ repository });
      const sleeper = await kandev(repository, "ffff6666-1");
      h.gateway.store.run("UPDATE agents SET state = 'idle', retire_at = ? WHERE id = ?", Date.now() + 9e9, sleeper.id);
      const wakeups = () => h.gateway.store.get<{ n: number }>("SELECT count(*) AS n FROM wakeups WHERE agent_id = ?", sleeper.id)!.n;
      await a.call("room_post", { text: "@all hello", op_id: op() });
      assert.equal(wakeups(), 0);
      assert.equal(h.gateway.inbox.unread(sleeper.id), 1);
      const person = await h.gateway.rooms.create(`person-${op().slice(0, 6)}`, "human", "web", "browser");
      await h.gateway.rooms.open(person, `repo-${repository}-laptop`);
      await h.gateway.rooms.post(person, { room: `repo-${repository}-laptop`, text: "@all hello", op_id: op() });
      assert.equal(wakeups(), 1);
    });

    test("the first word of a name is enough when it is clear, and an unknown name is reported", async () => {
      const repository = repo();
      const [a, b] = [await h.entered({ repository }), await h.entered({ repository })];
      h.gateway.store.run("UPDATE agents SET display_name = 'Zebulon Quux' WHERE id = ?", b.row().id);
      const sent = await a.call("room_post", { text: "@zebulon and @nobody-at-all, look", op_id: op() });
      assert.deepEqual(sent.unknown_names, ["nobody-at-all"]);
      assert.deepEqual(await kinds(b), ["mention"]);
      assert.equal((await a.call("room_dm", { to: "@Zebulon", text: "hi", op_id: op() })).status, "sent");
    });

    test("agents from before names existed get one and keep their old handle", async () => {
      const repository = repo();
      const [a, b] = [await h.entered({ repository }), await h.entered({ repository })];
      const old = `kandev-${op().slice(0, 8)}-1`;
      h.gateway.store.run("UPDATE agents SET name = ?, display_name = NULL WHERE id = ?", old, b.row().id);
      h.gateway.agents.nameOldAgents();
      const row = h.gateway.agents.byName(old)!;
      assert.ok(row.display_name && row.alias);
      assert.equal(h.gateway.agents.byName(row.alias!)!.id, row.id);
      await a.call("room_post", { text: `@${old} @${row.alias} once`, op_id: op() });
      assert.equal(h.gateway.inbox.unread(row.id), 1);
      await assert.rejects(h.gateway.rooms.create(row.alias!, "agent", "laptop", "claude"), { code: "name_unavailable" });
    });

    test("Kandev fills the profile, and a task that moves updates it", async () => {
      const field = (key: string, value: string) => ({ key, label: key, value });
      const agent = await kandev(repo(), "abcd7777-1", { title: "Architect", fields: [field("step", "Architect"), field("pr", "#12")] });
      const change = { task: "abcd7777-1", title: "Review", fields: [field("step", "Review"), field("pr", "")] };
      assert.deepEqual(await (await h.http("/v1/profiles", change)).json(), { updated: 1 });
      assert.deepEqual(await (await h.http("/v1/profiles", change, "desktop")).json(), { updated: 0 });
      const profile = h.gateway.rooms.profile(h.gateway.agents.byId(agent.id)!);
      assert.equal(profile.title, "Review");
      assert.deepEqual(profile.fields, [field("step", "Review")]);
      const bad = { task: "abcd7777-1", fields: [{ ...field("x", "y"), url: "javascript:alert(1)" }] };
      assert.equal((await h.http("/v1/profiles", bad)).status, 400);
    });

    test("A1: a step change announced before the next session enters does not leave the finished session relabeled", async () => {
      const repository = repo();
      const task = "abcd9999-1";
      const spikeSession = op();
      const spike = await enterSession(repository, task, spikeSession, "deepseek-v4.1-flash",
        { title: "Spike", fields: [profileField("step", "Spike")] });
      await turnEnded(spikeSession);

      const move = { task, title: "Architect", fields: [profileField("step", "Architect")] };
      assert.deepEqual(await (await h.http("/v1/profiles", move)).json(), { updated: 1 });
      assert.equal(profileOf(spike).title, "Architect", "the API update lands on the only session that exists so far");

      const architect = await enterSession(repository, task, op(), "claude-opus-1m",
        { title: "Architect", fields: [profileField("step", "Architect")] });
      const finished = profileOf(spike);
      assert.deepEqual([finished.title, finished.model, finished.fields],
        ["Spike", "deepseek-v4.1-flash", [profileField("step", "Spike")]]);
      const current = profileOf(architect);
      assert.deepEqual([current.title, current.model, current.fields],
        ["Architect", "claude-opus-1m", [profileField("step", "Architect")]]);
    });

    test("A2: with the next session already entered, a task-wide profile update changes only the newest session", async () => {
      const repository = repo();
      const task = "abcd9999-2";
      const spikeSession = op();
      const spike = await enterSession(repository, task, spikeSession, "deepseek-v4.1-flash",
        { title: "Spike", fields: [profileField("step", "Spike")] });
      await turnEnded(spikeSession);
      assert.deepEqual(await (await h.http("/v1/profiles",
        { task, title: "Architect", fields: [profileField("step", "Architect")] })).json(), { updated: 1 });
      const architect = await enterSession(repository, task, op(), "claude-opus-1m",
        { title: "Architect", fields: [profileField("step", "Architect")] });

      const review = { task, title: "Review", fields: [profileField("step", "Review")] };
      assert.deepEqual(await (await h.http("/v1/profiles", review)).json(), { updated: 1 });
      const current = profileOf(architect);
      assert.deepEqual([current.title, current.fields], ["Review", [profileField("step", "Review")]]);
      const earlier = profileOf(spike);
      assert.deepEqual([earlier.title, earlier.fields], ["Spike", [profileField("step", "Spike")]]);
    });

    test("A3: a task-wide profile update from the other host's key updates nothing", async () => {
      const repository = repo();
      const task = "abcd9999-3";
      const spikeSession = op();
      const spike = await enterSession(repository, task, spikeSession, "deepseek-v4.1-flash",
        { title: "Spike", fields: [profileField("step", "Spike")] });
      await turnEnded(spikeSession);
      assert.deepEqual(await (await h.http("/v1/profiles",
        { task, title: "Architect", fields: [profileField("step", "Architect")] })).json(), { updated: 1 });
      const architect = await enterSession(repository, task, op(), "claude-opus-1m",
        { title: "Architect", fields: [profileField("step", "Architect")] });

      const review = { task, title: "Review", fields: [profileField("step", "Review")] };
      assert.deepEqual(await (await h.http("/v1/profiles", review, "desktop")).json(), { updated: 0 });
      assert.deepEqual([profileOf(spike).title, profileOf(spike).fields], ["Spike", [profileField("step", "Spike")]]);
      assert.deepEqual([profileOf(architect).title, profileOf(architect).fields],
        ["Architect", [profileField("step", "Architect")]]);
    });

    test("A4: a task-wide profile update with a javascript: field URL is rejected with 400 and changes nothing", async () => {
      const repository = repo();
      const task = "abcd9999-4";
      const spikeSession = op();
      const spike = await enterSession(repository, task, spikeSession, "deepseek-v4.1-flash",
        { title: "Spike", fields: [profileField("step", "Spike")] });
      await turnEnded(spikeSession);
      assert.deepEqual(await (await h.http("/v1/profiles",
        { task, title: "Architect", fields: [profileField("step", "Architect")] })).json(), { updated: 1 });
      const architect = await enterSession(repository, task, op(), "claude-opus-1m",
        { title: "Architect", fields: [profileField("step", "Architect")] });

      const bad = { task, fields: [{ key: "x", label: "x", value: "y", url: "javascript:alert(1)" }] };
      assert.equal((await h.http("/v1/profiles", bad)).status, 400);
      assert.deepEqual([profileOf(spike).title, profileOf(spike).fields], ["Spike", [profileField("step", "Spike")]]);
      assert.deepEqual([profileOf(architect).title, profileOf(architect).fields],
        ["Architect", [profileField("step", "Architect")]]);
    });

    test("A5: an older session re-entering puts the newer session back on the profile it entered with", async () => {
      const repository = repo();
      const task = "abcd9999-5";
      const spikeSession = op();
      const spike = await enterSession(repository, task, spikeSession, "deepseek-v4.1-flash",
        { title: "Spike", fields: [profileField("step", "Spike")] });
      await turnEnded(spikeSession);
      assert.deepEqual(await (await h.http("/v1/profiles",
        { task, title: "Architect", fields: [profileField("step", "Architect")] })).json(), { updated: 1 });
      const architect = await enterSession(repository, task, op(), "claude-opus-1m",
        { title: "Architect", fields: [profileField("step", "Architect")] });
      assert.deepEqual(await (await h.http("/v1/profiles",
        { task, title: "Review", fields: [profileField("step", "Review")] })).json(), { updated: 1 });
      assert.equal(profileOf(architect).title, "Review");

      const resumed = await enterSession(repository, task, spikeSession, "deepseek-v4.1-flash",
        { title: "Spike", fields: [profileField("step", "Spike")] });
      assert.deepEqual([profileOf(resumed).title, profileOf(resumed).fields],
        ["Spike", [profileField("step", "Spike")]]);
      const newer = profileOf(architect);
      assert.deepEqual([newer.title, newer.fields], ["Architect", [profileField("step", "Architect")]]);
      const previous = profileOf(spike);
      assert.deepEqual([previous.title, previous.fields], ["Spike", [profileField("step", "Spike")]]);
    });

    test("a standalone agent names its own role; in a Kandev task the step counts", async () => {
      const a = await h.entered({ repository: repo(), role: "Release automation" });
      assert.deepEqual([a.row().via_kandev, h.gateway.agents.presence(a.row()).title, h.gateway.agents.presence(a.row()).origin], [0, "Release automation", "standalone"]);
      await a.call("room_status", { role: "Reviewer" });
      assert.equal(h.gateway.agents.presence(a.row()).title, "Reviewer");
      const b = await kandev(repo(), "abcd8888-1", { title: "Implement", fields: [] });
      h.gateway.agents.setRole(b, "Boss");
      const presence = h.gateway.agents.presence(h.gateway.agents.byId(b.id)!);
      assert.deepEqual([presence.title, presence.origin], ["Implement", "kandev"]);
    });

    test("a task or op_id with spaces and accents still works, once", async () => {
      const a = await h.entered({ repository: repo(), task: "issues 46/47 é" });
      const post = { text: "only once", op_id: "nota número um" };
      const first = await a.call("room_post", post);
      assert.equal(first.status, "sent");
      assert.equal((await a.call("room_post", post)).id, first.id);
      assert.equal((await a.call("room_dm", { to: (await h.entered()).name, text: "hi", op_id: "olá, tudo bem?" })).status, "sent");
    });

    test("a turn that starts with unread messages gets one reminder", async () => {
      const repository = repo();
      const [a, b] = [await h.entered({ repository }), await h.entered({ repository })];
      const start = async (event_id: string) => (await (await b.turn("turn_started", { event_id })).json() as any).reminder;
      await b.turn("turn_ended");
      const quiet = op();
      assert.equal(await start(quiet), undefined);
      await b.turn("turn_ended");
      await a.call("room_dm", { to: b.name, text: "while you were idle", op_id: op() });
      const event = op();
      assert.match(await start(event), /^1 unread room message\./);
      assert.equal(await start(event), undefined);
    });

    test("a working agent hears of a mention between two steps, and Claude before it ends its turn, once each", async () => {
      const repository = repo();
      const [a, b] = [await h.entered({ repository }), await h.entered({ repository })];
      const step = async () => (await (await h.http("/v1/turn-events", { program: "opencode", program_session_id: b.session, event: "step" })).json() as any).reminder;
      const end = () => b.call("turn_event", { program: "claude", program_session_id: b.session, event: "turn_ended", outcome: "completed" });
      assert.equal(await step(), undefined);
      await a.call("room_post", { text: "a post for nobody in particular", op_id: op() });
      assert.equal(await step(), undefined);
      await a.call("room_post", { text: "@here please reply", op_id: op() });
      assert.match(await step(), /^1 unread room message\. Call room_inbox/);
      assert.equal(await step(), undefined);
      const person = await h.gateway.rooms.create(`person-${op().slice(0, 6)}`, "human", "web", "browser");
      await h.gateway.rooms.dm(person, { to: b.name, text: "and you?", op_id: op() });
      const held = await end();
      assert.equal(held.decision, "block");
      assert.match(held.reason, /\(a person\) wrote to you/);
      assert.equal(b.row().state, "active");
      assert.equal(await end(), null);
      assert.equal(b.row().state, "idle");
    });
  });
});
