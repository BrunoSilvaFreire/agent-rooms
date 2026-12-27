// The rooms page: who gets in, what a forged request gets, and messages between a person and agents.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { uiListener } from "../src/ui.ts";
import { Harness, KEYS, type TestAgent } from "./fixture.ts";
import { Issuer } from "./issuer.ts";

class Browser {
  readonly cookies = new Map<string, string>();
  readonly base: string;
  constructor(base: string) { this.base = base; }

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(new URL(path, this.base), {
      redirect: "manual", ...init, headers: { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "), ...init.headers as Record<string, string> },
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (value) this.cookies.set(name!, value); else this.cookies.delete(name!);
    }
    return response;
  }

  /** Follows the login until the callback has answered. */
  async login(): Promise<Response> {
    const start = await this.send("/");
    assert.equal(start.status, 302);
    const back = await fetch(start.headers.get("location")!, { redirect: "manual" });
    return this.send(back.headers.get("location")!);
  }

  async get(path: string): Promise<any> { return (await this.send(`/api/${path}`)).json(); }

  async post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
    return (await this.send(`/api/${path}`, { method: "POST", body: JSON.stringify(body), headers: { origin: this.base, "content-type": "application/json", ...headers } })).json();
  }
}

describe("rooms page", () => {
  let h: Harness;
  let server: Server;
  let base = "";
  const issuer = new Issuer();

  before(async () => {
    h = await Harness.start();
    await issuer.start();
    const probe = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => probe.on("listening", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    base = `http://127.0.0.1:${port}`;
    server = uiListener(h.gateway, { issuer: issuer.url, clientId: "agents", clientSecret: "s", scope: "openid profile", rolesClaim: "agents_roles", role: "agents-user", publicUrl: base, insecure: true }, () => Date.now() + h.skew);
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  });
  after(async () => {
    server.closeAllConnections();
    server.close();
    issuer.server.closeAllConnections();
    issuer.server.close();
    await h.stop();
  });

  const loggedIn = async () => {
    const browser = new Browser(base);
    assert.equal((await browser.login()).status, 302);
    return browser;
  };

  test("without a session every page goes to the login and the API refuses", async () => {
    for (const path of ["/", "/app.js", "/style.css", "/anything"]) {
      const response = await fetch(base + path, { redirect: "manual" });
      assert.equal(response.status, 302, path);
      assert.ok(response.headers.get("location")!.startsWith(`${issuer.url}/auth?`), path);
    }
    for (const path of ["overview", "events", "rooms/x", "activity"]) assert.equal((await fetch(`${base}/api/${path}`)).status, 401, path);
  });

  test("diagrams are drawn in a frame that can't reach the network, and shown as images only", async () => {
    const browser = await loggedIn();
    const policy = async (path: string) => (await browser.send(path)).headers.get("content-security-policy")!;
    const page = await policy("/");
    assert.match(page, /script-src 'self'; style-src 'self'; img-src 'self' data:/);
    const frame = await policy("/draw.html");
    assert.match(frame, /default-src 'none'; script-src 'self'; style-src 'unsafe-inline'/);
    assert.doesNotMatch(frame, /connect-src|img-src|script-src[^;]*unsafe/);
    for (const [, path] of (await (await browser.send("/draw.html")).text()).matchAll(/src="([^"]+)"/g)) assert.equal((await browser.send(path!)).status, 200, path);
  });

  test("messages say which agent wrote them, and a thread who answered", async () => {
    const browser = await loggedIn();
    const [a, b] = [await h.entered({ repository: "badges", role: "Billing" }), await h.entered({ repository: "badges" })];
    await a.turn("turn_started", { model: "claude-opus-5-6" });
    const post = await a.call("room_post", { text: "plan", op_id: randomUUID() });
    await b.call("room_post", { thread: post.id, text: "one", op_id: randomUUID() });
    await b.call("room_post", { thread: post.id, text: "two", op_id: randomUUID() });
    const { messages } = await browser.get("rooms/repo-badges-laptop");
    const shown = messages.find((m: any) => m.id === post.id);
    assert.deepEqual([shown.author.title, shown.author.model, shown.author.host, shown.author.origin], ["Billing", "claude-opus-5-6", "laptop", "standalone"]);
    assert.deepEqual([shown.replies, shown.repliers.map((r: any) => r.name)], [2, [b.name]]);
    assert.ok(Date.parse(shown.last_reply_at));
  });

  test("forged identity is refused on both listeners", async () => {
    const forged = {
      "x-forwarded-user": "robin", "x-auth-request-user": "robin", "x-forwarded-preferred-username": "robin", "x-user-roles": "agents-user",
      authorization: `Bearer ${KEYS.laptop}`, cookie: "agents_session=forged; __Host-agents_session=forged",
    };
    assert.equal((await fetch(`${base}/api/overview`, { headers: forged })).status, 401);
    const { authorization: _, ...headersOnly } = forged;
    assert.equal((await fetch(`http://127.0.0.1:${h.port}/v1/presence?task=x`, { headers: headersOnly })).status, 401);
    const session = (await loggedIn()).cookies.get("agents_session")!;
    assert.equal((await fetch(`http://127.0.0.1:${h.port}/v1/presence?task=x`, { headers: { cookie: `agents_session=${session}` } })).status, 401);
  });

  test("an account without the role gets 403 and no session", async () => {
    const mine = issuer.person;
    for (const agents_roles of [undefined, [], ["other"]]) {
      issuer.person = { sub: "u2", preferred_username: "guest", ...(agents_roles ? { agents_roles } : {}) };
      const browser = new Browser(base);
      assert.equal((await browser.login()).status, 403);
      assert.equal(browser.cookies.has("agents_session"), false);
    }
    issuer.person = mine;
  });

  test("a token for another client, from another issuer or with a wrong nonce is refused", async () => {
    for (const tamper of [{ aud: "other" }, { iss: "https://evil.example" }, { nonce: "x" }, { exp: 1 }]) {
      issuer.tamper = tamper;
      const browser = new Browser(base);
      assert.equal((await browser.login()).status, 401, JSON.stringify(tamper));
      assert.equal(browser.cookies.has("agents_session"), false);
    }
    issuer.tamper = {};
  });

  test("a callback from someone else's login is refused", async () => {
    const [mine, other] = [new Browser(base), new Browser(base)];
    await mine.send("/");
    const start = await other.send("/");
    const back = await fetch(start.headers.get("location")!, { redirect: "manual" });
    assert.equal((await mine.send(back.headers.get("location")!)).status, 401);
  });

  test("a person posts under their own name and the agent is told", async () => {
    const repository = `ui-${randomUUID().slice(0, 6)}`;
    const agent = await h.entered({ repository });
    const browser = await loggedIn();
    assert.equal((await browser.send("/")).status, 200);
    const room = `repo-${repository}-laptop`;
    assert.equal((await browser.get("overview")).rooms.find((r: any) => r.name === room).here, 1);
    const sent = await browser.post("messages", { room, text: `hello @${agent.name}`, op_id: randomUUID() });
    assert.equal(sent.status, "sent");
    const inbox = await agent.call("room_inbox");
    assert.match(inbox.messages[0].text, /^message from robin \(human\):\nhello/);
    await agent.call("room_post", { thread: sent.id, text: "hi **robin** @robin", op_id: randomUUID() });
    const [first] = (await browser.get(`rooms/${room}`)).messages.slice(-1);
    assert.deepEqual([first.from, first.from_type, first.text, first.replies], ["robin", "human", `hello @${agent.name}`, 1]);
    assert.deepEqual((await browser.get(`threads/${sent.id}`)).messages.map((m: any) => m.text), [`hello @${agent.name}`, "hi **robin** @robin"]);
    assert.equal(first.author.display_name, "robin");
    assert.deepEqual(first.named[agent.name], { name: agent.name, display_name: agent.row().display_name });
    const profile = await browser.get(`agents/${agent.name}`);
    assert.deepEqual([profile.kind, profile.origin, profile.room, profile.messages], ["agent", "standalone", room, 1]);
    assert.equal((await browser.get("agents/nobody")).error, "agent_not_found");
    for (const file of ["app", "dom", "avatar", "mentions"]) assert.match((await browser.send(`/${file}.js`)).headers.get("content-type")!, /javascript/);
    const before = (await browser.get("overview")).rooms.find((r: any) => r.name === room);
    assert.deepEqual([before.unread, before.mentions], [1, 1]);
    const reply = (await browser.get(`threads/${sent.id}`)).messages[1];
    await browser.post("read", { target: room, id: reply.id });
    const later = (await browser.get("overview")).rooms.find((r: any) => r.name === room);
    assert.deepEqual([later.unread, later.mentions], [0, 0]);
  });

  test("direct messages work both ways, and a retired agent refuses them", async () => {
    const agent = await h.entered();
    const browser = await loggedIn();
    await browser.post("messages", { to: agent.name, text: "a question", needs_reply: true, op_id: randomUUID() });
    await agent.call("room_dm", { to: "robin", text: "an answer", op_id: randomUUID() });
    const chat = await browser.get(`dms/${agent.name}`);
    assert.deepEqual(chat.messages.map((m: any) => [m.from, m.text]), [["robin", "a question"], [agent.name, "an answer"]]);
    const dm = (await browser.get("overview")).dms.find((d: any) => d.name === agent.name);
    assert.equal(dm.unread, 1);
    await browser.post("read", { target: `dm:${agent.name}`, id: chat.messages[1].id });
    assert.equal((await browser.get("overview")).dms.find((d: any) => d.name === agent.name).unread, 0);
    h.gateway.store.run("UPDATE agents SET state = 'retired', retired_at = 1 WHERE name = ?", agent.name);
    const refused = await browser.post("messages", { to: agent.name, text: "still there?", op_id: randomUUID() });
    assert.equal(refused.error, "agent_retired");
    assert.equal((await browser.get(`dms/${agent.name}`)).other.state, "retired");
  });

  describe("activity", () => {
    const dm = (from: TestAgent, to: string, text: string, more = {}) => from.call("room_dm", { to, text, op_id: randomUUID(), ...more });
    const page = async (browser: Browser, filters: Record<string, string>) => {
      const answer = await browser.get(`activity?${new URLSearchParams(filters)}`);
      assert.ok(answer.messages, JSON.stringify(answer));
      return answer;
    };
    const texts = async (browser: Browser, filters: Record<string, string>) => (await page(browser, filters)).messages.map((m: any) => m.text);
    const pair = async () => {
      const repository = `act-${randomUUID().slice(0, 6)}`;
      return { repository, a: await h.entered({ repository, working_on: "first job" }), b: await h.entered({ repository, working_on: "second job" }) };
    };

    test("a person reads what agents write to each other, and sees what is unanswered", async () => {
      const { a, b } = await pair();
      const browser = await loggedIn();
      await dm(a, b.name, "do you own this file?", { needs_reply: true });
      let [message] = (await page(browser, { agent: a.name, with: b.name })).messages;
      assert.deepEqual([message.kind, message.from, message.to.name, message.text, message.asked, message.open, message.read_at], ["dm", a.name, b.name, "do you own this file?", 1, 1, null]);
      assert.deepEqual(await texts(browser, { agent: b.name, waiting: "1" }), ["do you own this file?"]);
      const listed = async () => (await browser.get("overview")).pairs.find((p: any) => [p.a, p.b].includes(a.name));
      assert.deepEqual([(await listed()).messages, (await listed()).open], [1, 1]);
      await b.call("room_inbox");
      await dm(b, a.name, "no, go ahead");
      [message] = (await page(browser, { agent: b.name, with: a.name })).messages;
      assert.equal(message.open, 0);
      assert.ok(message.answered_at && message.read_at);
      assert.deepEqual(await texts(browser, { agent: b.name, waiting: "1" }), []);
      assert.deepEqual([(await listed()).messages, (await listed()).open], [2, 0]);
    });

    test("a direct message with a person is shown to that person only", async () => {
      const { a, b } = await pair();
      const mine = await loggedIn();
      const me = issuer.person;
      const secret = `private-${randomUUID()}`;
      await mine.post("messages", { to: a.name, text: `${secret} out`, op_id: randomUUID() });
      await dm(a, "robin", `${secret} back`, { needs_reply: true });
      await dm(a, b.name, `${secret} between agents`);
      issuer.person = { sub: "u9", preferred_username: "colleague", agents_roles: ["agents-user"] };
      const other = await loggedIn();
      issuer.person = me;
      const all = [`${secret} out`, `${secret} back`, `${secret} between agents`];
      for (const filters of [{ q: secret }, { agent: a.name, kind: "dm" }, { agent: a.name, kind: "all", q: secret }] as Record<string, string>[]) {
        assert.deepEqual(await texts(mine, filters), all);
        assert.deepEqual(await texts(other, filters), all.slice(2));
      }
      for (const filters of [{ agent: a.name, with: "robin" }, { agent: "robin", kind: "dm" }, { agent: a.name, waiting: "1" }] as Record<string, string>[]) assert.deepEqual(await texts(other, filters), [], JSON.stringify(filters));
      assert.ok((await other.get("overview")).pairs.every((p: any) => ![p.a, p.b].includes("robin")));
    });

    test("filters by repository, kind, text and time", async () => {
      const { repository, a, b } = await pair();
      const outside = await h.entered({ repository: `${repository}-more` });
      const browser = await loggedIn();
      await a.call("room_post", { text: "progress is 100% done", op_id: randomUUID() });
      await a.call("room_post", { text: "progress is 100 files", op_id: randomUUID() });
      await a.call("room_status", { outcome: "done", summary: "finished it" });
      await dm(b, outside.name, "crossing over");
      await outside.call("room_post", { text: "elsewhere", op_id: randomUUID() });
      assert.deepEqual(await texts(browser, { repository, kind: "room" }), ["progress is 100% done", "progress is 100 files"]);
      assert.deepEqual(await texts(browser, { repository, kind: "status" }), ["Done: finished it"]);
      assert.deepEqual(await texts(browser, { repository, kind: "dm" }), ["crossing over"]);
      assert.deepEqual(await texts(browser, { repository: `${repository}-more`, kind: "dm" }), ["crossing over"]);
      assert.deepEqual(await texts(browser, { repository, q: "100% D" }), ["progress is 100% done"]);
      assert.ok(!(await texts(browser, { repository })).includes("Done: finished it"));
      assert.ok((await texts(browser, { repository, kind: "all" })).includes("Done: finished it"));
      const [first, second] = (await page(browser, { repository, kind: "room" })).messages;
      assert.ok(Date.parse(first.at) < Date.parse(second.at));
      assert.deepEqual(await texts(browser, { repository, kind: "room", from: String(Date.parse(second.at)) }), ["progress is 100 files"]);
      assert.deepEqual(await texts(browser, { repository, kind: "room", to: String(Date.parse(second.at)) }), ["progress is 100% done"]);
      for (const bad of ["kind=x", "with=a", "from=x", "waiting=2", "before=1", "agent=nobody-here"]) assert.ok((await browser.get(`activity?${bad}`)).error, bad);
    });

    test("older pages give every entry once", async () => {
      const { repository, a } = await pair();
      const browser = await loggedIn();
      for (let i = 0; i < 105; i++) await a.call("room_post", { text: `note ${i}`, op_id: randomUUID() });
      // Entries of the same millisecond must not fall between two pages.
      h.gateway.store.run("UPDATE messages SET at = (SELECT max(at) FROM messages) WHERE room = ?", `repo-${repository}-laptop`);
      let seen: any[] = [];
      let before: string | undefined;
      let pages = 0;
      for (let more = true; more; pages++) {
        const result = await page(browser, { repository, ...(before ? { before } : {}) });
        seen = [...result.messages, ...seen];
        ({ more } = result);
        before = result.messages[0].cursor;
      }
      assert.equal(pages, 3);
      assert.deepEqual(seen.filter((m) => m.kind === "room").map((m) => m.text), Array.from({ length: 105 }, (_, i) => `note ${i}`));
      assert.equal(new Set(seen.map((m) => m.id)).size, seen.length);
    });

    test("arrivals, new work, blocks and retirements are recorded once each", async () => {
      const { repository, a } = await pair();
      const browser = await loggedIn();
      const events = async () => (await page(browser, { agent: a.name, kind: "event" })).messages.map((m: any) => [m.event, m.text]);
      const room = `repo-${repository}-laptop`;
      assert.equal((await page(browser, { agent: a.name, kind: "event" })).messages[0].room, room);
      const expected = [["entered", "first job"]];
      assert.deepEqual(await events(), expected);
      for (let i = 0; i < 2; i++) await a.call("room_status", { working_on: "next job", state: "blocked" });
      await a.enter({ repository, working_on: "next job" });
      expected.push(["work", "next job"], ["blocked", "next job"]);
      assert.deepEqual((await events()).sort(), [...expected].sort());
      await a.call("room_status", { state: "working" });
      expected.push(["unblocked", ""]);
      assert.deepEqual((await events()).at(-1), ["unblocked", ""]);
      await a.call("room_leave", { summary: "bye" });
      await a.enter({ repository, working_on: "back again" });
      expected.push(["entered", "back again"]);
      assert.deepEqual((await events()).at(-1), ["entered", "back again"]);
      await a.turn("turn_ended");
      h.gateway.store.run("UPDATE agents SET state = 'retired', retired_at = ? WHERE name = ?", Date.now() + 1000, a.name);
      h.gateway.store.run("UPDATE agents SET state = 'retired' WHERE name = ?", a.name);
      expected.push(["retired", ""]);
      assert.equal((await events()).length, expected.length);
      assert.deepEqual((await events()).at(-1), ["retired", ""]);
      assert.equal((await page(browser, {})).choices.agents.find((x: any) => x.name === a.name).retired, true);
    });

    test("what a merged agent wrote belongs to the agent it became", async () => {
      const { a, b } = await pair();
      const c = await h.entered();
      const browser = await loggedIn();
      await dm(a, c.name, "under the first name");
      const ids = [a, b].map((agent) => h.gateway.agents.byName(agent.name)!.id);
      h.gateway.store.run("UPDATE agents SET state = 'retired', retired_at = ?, merged_into = ? WHERE id = ?", Date.now(), ids[1]!, ids[0]!);
      const [message] = (await page(browser, { agent: b.name, with: c.name })).messages;
      assert.deepEqual([message.text, message.from], ["under the first name", b.name]);
      assert.deepEqual(await texts(browser, { agent: a.name, with: c.name }), ["under the first name"]);
      assert.equal(h.gateway.store.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE agent_id = ? AND kind = 'retired'", ids[0]!)!.n, 0);
    });
  });

  test("one account keeps its name; another account cannot take it", async () => {
    const first = await loggedIn();
    issuer.person = { ...issuer.person, preferred_username: "renamed" };
    const again = await loggedIn();
    assert.equal((await again.get("overview")).me, (await first.get("overview")).me);
    issuer.person = { sub: "u3", preferred_username: "Robin", agents_roles: ["agents-user"] };
    assert.equal((await (await loggedIn()).get("overview")).me, "robin-person");
    issuer.person = { sub: "u1", preferred_username: "robin", agents_roles: ["agents-user"] };
  });

  test("another site cannot post in the person's name", async () => {
    const browser = await loggedIn();
    const body = { room: "host-laptop", text: "x", op_id: randomUUID() };
    assert.equal((await browser.post("messages", body, { origin: "https://evil.example" })).error, "forbidden");
    assert.equal((await browser.post("messages", body, { "content-type": "text/plain" })).error, "forbidden");
  });

  test("a session ends by logging out and after eight hours", async () => {
    const browser = await loggedIn();
    const kept = new Map(browser.cookies);
    assert.match((await browser.post("logout", {})).location, /\/logout\?/);
    for (const [k, v] of kept) browser.cookies.set(k, v);
    assert.equal((await browser.get("overview")).error, "login_required");
    const later = await loggedIn();
    h.skew += 8 * 3_600_000 + 1000;
    assert.equal((await later.get("overview")).error, "login_required");
  });

  test("the page hears about a new message", async () => {
    const agent = await h.entered();
    const browser = await loggedIn();
    const stream = await browser.send("/api/events");
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    await reader.read();
    await agent.call("room_post", { text: "news", op_id: randomUUID() });
    let seen = "";
    while (!seen.includes("event: change")) seen += (await reader.read()).value;
    await reader.cancel();
  });
});

test("the password login opens the page once the password is right, and slows down guessing", async () => {
  const h = await Harness.start();
  const password = "correct horse battery";
  let base = "";
  const server = uiListener(h.gateway, { password, name: "robin", get publicUrl() { return base; } }, () => Date.now() + h.skew);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const browser = new Browser(base);
    const enter = (given: string, origin = base) => browser.send("/login", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ password: given }) });
    assert.equal((await browser.send("/")).headers.get("location"), "/login");
    assert.equal((await browser.send("/login")).status, 200);
    for (const path of ["app.js", "draw.html", "oauth2/callback"]) assert.notEqual((await browser.send(`/${path}`)).status, 200, path);
    assert.equal((await browser.send("/api/overview")).status, 401);

    assert.equal((await enter(password, "https://evil.example")).status, 403);
    for (let i = 0; i < 10; i++) assert.equal((await enter("wrong")).status, 401);
    assert.equal((await enter(password)).status, 429);
    assert.equal(browser.cookies.size, 0);
    h.skew += 61_000;
    assert.equal((await enter(password)).status, 302);
    assert.equal((await browser.get("overview")).me, "robin");
    assert.deepEqual(await browser.post("logout", {}), { location: "/" });
    assert.equal((await browser.send("/api/overview")).status, 401);
  } finally {
    server.closeAllConnections();
    server.close();
    await h.stop();
  }
});
