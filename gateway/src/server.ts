// HTTP listeners. 8080: agents, their programs' plugins and hooks, and the Kandev plugin, by host key. 8082: health checks.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { ConnectionRow } from "./agents.ts";
import { sha256 } from "./config.ts";
import { badInput, GatewayError, unauthorized } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { profileSchema } from "./identity.ts";
import { buildServer, enterSchema, turnEventSchema } from "./tools.ts";

const BODY_LIMIT = 256 * 1024;
const PING = 25_000;

const turnEvent = z.object(turnEventSchema());
const kandevEnter = z.object({
  ...enterSchema(), program_session_id: z.string().min(1).max(200),
  aliases: z.array(z.string().min(1).max(200)).max(5).default([]), model: z.string().max(200).optional(),
  profile: profileSchema.optional(),
});
const taskProfile = profileSchema.extend({ task: z.string().min(1).max(100) });
const wakeupResult = z.object({ status: z.enum(["started", "skipped"]), reason: z.string().max(500).optional() });

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new GatewayError("too_large", "request is too large", 413);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw badInput("request body is not JSON");
  }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw badInput(z.prettifyError(result.error));
  return result.data;
}

export function sendJson(res: ServerResponse, status: number, body?: unknown): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

const CERTIFICATE_RELOAD = 60 * 60_000;

/** The certificate is replaced on disk before it expires, so it is read again every hour. */
function tlsServer(dir: string, handler: RequestListener): Server {
  const read = () => ({ cert: readFileSync(join(dir, "tls.crt")), key: readFileSync(join(dir, "tls.key")) });
  const server = createTlsServer(read(), handler);
  const timer = setInterval(() => {
    try {
      server.setSecureContext(read());
    } catch (error) {
      console.error("certificate not reloaded:", (error as Error).message);
    }
  }, CERTIFICATE_RELOAD);
  timer.unref();
  server.on("close", () => clearInterval(timer));
  return server as unknown as Server;
}

export function listener(route: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>, tlsDir?: string): Server {
  const handler: RequestListener = (req, res) => {
    route(req, res, new URL(req.url ?? "/", "http://gateway")).catch((error: unknown) => {
      if (error instanceof GatewayError) return sendJson(res, error.status, error.body());
      console.error("request failed:", (error as Error).stack);
      sendJson(res, 500, { error: "internal", message: "the gateway failed" });
    });
  };
  const server = tlsDir ? tlsServer(tlsDir, handler) : createServer(handler);
  server.requestTimeout = 0; // room_wait holds a request for up to 30 minutes.
  server.keepAliveTimeout = 5 * 60_000; // Connecting takes three round trips, so clients should reuse connections.
  return server;
}

function hostOf(gateway: Gateway, req: IncomingMessage): string {
  const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  const host = key && gateway.store.get<{ name: string }>("SELECT name FROM hosts WHERE key_sha256 = ?", sha256(key))?.name;
  if (!host) throw unauthorized();
  return host;
}

/** Keeps a silent stream open through proxies and clients that cut idle connections. */
function keepAlive(res: ServerResponse): void {
  const timer = setInterval(() => {
    if (res.headersSent && !res.writableEnded && String(res.getHeader("content-type") ?? "").includes("event-stream")) res.write(": ping\n\n");
  }, PING);
  res.on("close", () => clearInterval(timer));
}

/** OpenCode runs many sessions over one connection and names the session in each call. */
function nameSession(body: unknown): unknown {
  const params = (body as { method?: string; params?: { _meta?: Record<string, unknown>; arguments?: Record<string, unknown> } } | null)?.params;
  const session = params?._meta?.["ai.opencode/sessionID"];
  if (params && typeof session === "string") params.arguments = { ...params.arguments, program_session_id: session };
  return body;
}

const PROGRAMS: [RegExp, string][] = [[/claude/i, "claude"], [/codex/i, "codex"], [/opencode/i, "opencode"], [/antigravity|gemini|jetski/i, "antigravity"]];

export function programOf(clientName: string | undefined): string {
  const known = PROGRAMS.find(([pattern]) => pattern.test(clientName ?? ""))?.[1];
  return known ?? ((clientName ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "agent");
}

async function mcp(gateway: Gateway, host: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { agents } = gateway;
  const id = req.headers["mcp-session-id"];
  let connection = typeof id === "string" ? agents.connection(id) : undefined;
  // A connection of another host, or one that was closed: the client starts a new one on 404.
  if (typeof id === "string" && connection?.host !== host) throw new GatewayError("session_not_found", "unknown MCP session", 404);

  if (req.method === "GET") {
    if (!connection) throw badInput("Mcp-Session-Id is missing");
    const { id: open } = connection;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "mcp-session-id": open });
    res.write(": open\n\n");
    keepAlive(res);
    agents.streamOpened(open);
    res.on("close", () => agents.streamClosed(open));
    return;
  }
  if (req.method === "DELETE") {
    if (connection) agents.closeConnection(connection.id);
    return sendJson(res, 200);
  }
  if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });

  const body = nameSession(await readJson(req));
  const first = (Array.isArray(body) ? body[0] : body) as { method?: string; params?: { clientInfo?: { name?: string } } };
  if (!connection) {
    if (first?.method !== "initialize") throw badInput("Mcp-Session-Id is missing");
    connection = { id: randomUUID(), host, program: programOf(first.params?.clientInfo?.name), session_id: null, last_request_at: 0 };
    agents.openConnection(connection.id, host, connection.program);
    res.setHeader("mcp-session-id", connection.id);
  }
  agents.touchConnection(connection.id);

  const gone = new AbortController();
  const written: (() => void)[] = [];
  res.on("finish", () => written.forEach((fn) => fn()));
  res.on("close", () => gone.abort());
  keepAlive(res);
  const server = buildServer(gateway, { connection: connection as ConnectionRow, aborted: gone.signal, onWritten: (fn) => written.push(fn) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => void server.close());
  await server.connect(transport as Parameters<typeof server.connect>[0]);
  await transport.handleRequest(req, res, body);
}

export function agentsListener(gateway: Gateway, tlsDir?: string): Server {
  return listener(async (req, res, url) => {
    const host = hostOf(gateway, req);
    if (url.pathname === "/mcp") return mcp(gateway, host, req, res);
    const route = `${req.method} ${url.pathname}`;
    if (route === "POST /v1/turn-events") {
      const event = parse(turnEvent, await readJson(req));
      // Antigravity's hook can hold the end of a turn, as Claude Code's does through the turn_event tool.
      const ending = event.event === "turn_ended" && event.outcome === "completed" && event.program === "antigravity";
      const held = ending ? gateway.inbox.reminder(gateway.agents.bySession(host, event.program_session_id), "turn_ended") : undefined;
      if (held) return sendJson(res, 202, { ok: true, reminder: held });
      const agent = gateway.agents.turnEvent(host, event);
      const reminder = event.event === "turn_ended" ? undefined : gateway.inbox.reminder(agent, event.event);
      return sendJson(res, 202, { ok: true, ...(reminder ? { reminder } : {}) });
    }
    if (route === "POST /v1/rooms/enter") {
      const { aliases, model, profile, ...input } = parse(kandevEnter, await readJson(req));
      gateway.agents.kandevPolled(host);
      return sendJson(res, 200, await gateway.rooms.enter(host, null, input, { program: "kandev", aliases, model, profile }));
    }
    if (route === "POST /v1/profiles") {
      const { task, ...change } = parse(taskProfile, await readJson(req));
      return sendJson(res, 200, { updated: gateway.agents.setTaskProfile(host, task, change) });
    }
    if (route === "GET /v1/presence") {
      const tasks = url.searchParams.getAll("task").slice(0, 300);
      return sendJson(res, 200, { tasks: Object.fromEntries(tasks.map((task) => [task, gateway.rooms.taskPresence(task)])) });
    }
    if (route === "GET /v1/rest") {
      const [session, since] = [url.searchParams.get("session") ?? "", Number(url.searchParams.get("since") ?? NaN)];
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const wait = Math.min(Number(url.searchParams.get("wait") ?? 25), 25);
      return sendJson(res, 200, await gateway.inbox.rest(gateway.agents.bySession(host, session), Number.isSafeInteger(since) ? since : undefined, wait * 1000, gone.signal));
    }
    if (route === "GET /v1/wakeups") {
      gateway.agents.kandevPolled(host);
      const after = Number(url.searchParams.get("after") ?? 0);
      const wait = Math.min(Number(url.searchParams.get("wait") ?? 25), 25);
      return sendJson(res, 200, { wakeups: await gateway.wakeups(host, Number.isSafeInteger(after) ? after : 0, wait * 1000, res) });
    }
    const result = /^POST \/v1\/wakeups\/(\d+)\/result$/.exec(route);
    if (result) {
      const { status, reason } = parse(wakeupResult, await readJson(req));
      gateway.wakeupResult(host, Number(result[1]), status, reason);
      return sendJson(res, 200, { ok: true });
    }
    sendJson(res, 404, { error: "not_found" });
  }, tlsDir);
}

export function healthListener(gateway: Gateway): Server {
  return listener(async (_req, res, url) => {
    if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });
    // Relaycast may be away while signals are still recorded, so it does not decide readiness.
    if (url.pathname === "/readyz") return sendJson(res, 200, { ok: true, relaycast: await gateway.relay.healthy() });
    sendJson(res, 404, { error: "not_found" });
  });
}
