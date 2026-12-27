// Test fixture: a gateway in this process, a real Relaycast v12.15.0, a proxy that can fail between
// them, and MCP clients for two hosts. Set RELAYCAST_TEST_URL to the pinned engine.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadCountdown, sha256 } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { agentsListener } from "../src/server.ts";

const RELAY = process.env.RELAYCAST_TEST_URL ?? "http://127.0.0.1:8787";
export const KEYS = { laptop: "laptop-test-key", desktop: "desktop-test-key" };
export type Host = keyof typeof KEYS;
export const MIN = 60_000;

export type Fault = "none" | "refuse" | "hang" | "drop-answer";

/** Forwards to Relaycast. "drop-answer" lets Relaycast act and then cuts the connection. */
export class FaultProxy {
  fault: Fault = "none";
  /** Only requests whose path matches are affected. */
  match = /./;
  readonly requests: string[] = [];
  readonly server: Server;

  constructor() {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      this.requests.push(`${req.method} ${req.url}`);
      const fault = this.match.test(`${req.method} ${req.url}`) ? this.fault : "none";
      if (fault === "refuse") return void res.destroy();
      if (fault === "hang") return;
      const headers = { ...req.headers } as Record<string, string>;
      delete headers.host;
      delete headers["content-length"];
      delete headers.connection;
      const answer = await fetch(RELAY + req.url, { method: req.method!, headers, ...(body.length ? { body } : {}) });
      const text = await answer.text();
      if (fault === "drop-answer") return void res.destroy();
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(text);
    });
  }
}

const listen = (server: Server, port = 0) => new Promise<number>((resolve) => server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

async function workspace(): Promise<string> {
  const response = await fetch(`${RELAY}/v1/workspaces`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `test-${randomBytes(6).toString("hex")}` }),
  });
  const json = await response.json() as { data?: Record<string, string> };
  const key = json.data?.api_key ?? json.data?.workspace_key;
  if (!key) throw new Error(`no test workspace: ${JSON.stringify(json).slice(0, 300)}`);
  return key;
}

export class Harness {
  readonly dir = mkdtempSync(join(tmpdir(), "gateway-"));
  readonly proxy = new FaultProxy();
  /** Added to the real clock. */
  skew = 0;
  gateway!: Gateway;
  port = 0;
  private server!: Server;
  private relayKey = "";
  private relayPort = 0;
  private readonly tokenKey = randomBytes(32);
  private readonly clients: Client[] = [];

  static async start(): Promise<Harness> {
    const h = new Harness();
    h.relayKey = await workspace();
    h.relayPort = await listen(h.proxy.server);
    await h.boot();
    return h;
  }

  async boot(): Promise<void> {
    this.gateway = new Gateway({
      databasePath: join(this.dir, "gateway.db"), relayUrl: `http://127.0.0.1:${this.relayPort}`, relayKey: this.relayKey,
      tokenKey: this.tokenKey, hosts: { laptop: sha256(KEYS.laptop), desktop: sha256(KEYS.desktop) }, countdown: loadCountdown(),
    }, () => Date.now() + this.skew);
    this.server = agentsListener(this.gateway);
    this.port = await listen(this.server, this.port);
  }

  async halt(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
    this.gateway.close();
  }

  /** Moves the clock and runs the sweep. */
  async pass(ms: number): Promise<void> {
    this.skew += ms;
    await this.gateway.sweep();
  }

  async stop(): Promise<void> {
    for (const client of this.clients) await client.close().catch(() => {});
    await this.halt().catch(() => {});
    this.proxy.server.closeAllConnections();
    this.proxy.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  http(path: string, body?: unknown, host: Host | "nobody" = "laptop"): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${host === "nobody" ? "wrong" : KEYS[host]}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async agent(host: Host = "laptop", program = "claude-code"): Promise<TestAgent> {
    const client = new Client({ name: program, version: "1" });
    this.clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${this.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${KEYS[host]}` } } });
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    return new TestAgent(this, client, transport, host);
  }

  /** An agent that has entered a room. */
  async entered(input: Record<string, unknown> = {}, host: Host = "laptop"): Promise<TestAgent> {
    const agent = await this.agent(host);
    const result = await agent.enter(input);
    agent.name = result.you.name;
    return agent;
  }
}

export class TestAgent {
  name = "";
  readonly session = randomBytes(8).toString("hex");
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
  readonly host: Host;
  private readonly harness: Harness;

  constructor(harness: Harness, client: Client, transport: StreamableHTTPClientTransport, host: Host) {
    this.harness = harness;
    this.client = client;
    this.transport = transport;
    this.host = host;
  }

  async call(name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>): Promise<any> {
    const result = await this.client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, { timeout: 60_000 }) as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]?.text;
    try {
      return text === undefined ? null : JSON.parse(text);
    } catch {
      return text;
    }
  }

  enter(input: Record<string, unknown> = {}): Promise<any> {
    return this.call("room_enter", {
      repository: "webshop", host: this.host, checkout: "projects/webshop", branch: "development",
      working_on: "checkout fix", program_session_id: this.session, ...input,
    });
  }

  turn(event: "turn_started" | "turn_ended", extra: Record<string, unknown> = {}): Promise<Response> {
    return this.harness.http("/v1/turn-events", { program: "claude", program_session_id: this.session, event, ...extra }, this.host);
  }

  row() {
    return this.harness.gateway.agents.byName(this.name)!;
  }
}
