// Checks a running installation from outside: an agent enters and writes, a person logs in and reads it.
// Usage: AGENT_HOST=… AGENT_KEY=… UI_PASSWORD=… node test/smoke.ts [http://127.0.0.1:18790] [http://127.0.0.1:18791]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [agents = "http://127.0.0.1:18790", page = "http://127.0.0.1:18791"] = process.argv.slice(2);
const client = new Client({ name: "smoke", version: "1" });
const headers = { authorization: `Bearer ${process.env.AGENT_KEY}` };
await client.connect(new StreamableHTTPClientTransport(new URL(`${agents}/mcp`), { requestInit: { headers } }) as Parameters<typeof client.connect>[0]);
const call = async (name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!result.isError, result.content[0]!.text);
  return JSON.parse(result.content[0]!.text);
};
const { you } = await call("room_enter", { repository: "smoke-test", host: process.env.AGENT_HOST, checkout: "/tmp", branch: "main", working_on: "Checking the installation" });
const text = `hello ${randomUUID()}`;
await call("room_post", { text, op_id: randomUUID() });

const post = (path: string, body: unknown) => fetch(page + path, { method: "POST", redirect: "manual", headers: { origin: page, "content-type": "application/json" }, body: JSON.stringify(body) });
assert.equal((await post("/login", { password: "wrong" })).status, 401);
const login = await post("/login", { password: process.env.UI_PASSWORD });
assert.equal(login.status, 302);
const cookie = login.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
const activity = await (await fetch(`${page}/api/activity`, { headers: { cookie } })).json() as { messages: { text: string; from: string }[] };
assert.ok(activity.messages.some((m) => m.text === text && m.from === you.name), "the page does not show the message");
await call("room_leave", { summary: "checked" });
await client.close();
assert.equal((await fetch(`${agents}/mcp`, { method: "POST", headers: { authorization: "Bearer wrong" } })).status, 401);
console.log(`ok: ${you.name} wrote, and the page shows it`);
