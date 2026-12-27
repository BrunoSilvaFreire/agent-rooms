// The rooms page for people: static files, its JSON API and live updates. Everything needs a login.
import { readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { badInput, GatewayError, notFound } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { label, type RoomMessage } from "./inbox.ts";
import { Login, type LoginConfig } from "./login.ts";
import { listener, parse, readJson, sendJson } from "./server.ts";
import type { AgentRow } from "./store.ts";

const PING = 25_000;
const PAGE = 50;
const DRAW_PAGE = "/draw.html";
const MERMAID = "/mermaid-13.0.0.js"; // The version is in the name, so a browser may keep the file.
const LOGIN_PAGE = "/login";
const LOGIN_FILES = [LOGIN_PAGE, "/login.js", "/style.css", "/icon.svg"]; // Needed before the login.
const FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"], "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  [LOGIN_PAGE]: ["login.html", "text/html; charset=utf-8"], "/login.js": ["login.js", "text/javascript; charset=utf-8"],
  "/dom.js": ["dom.js", "text/javascript; charset=utf-8"], "/avatar.js": ["avatar.js", "text/javascript; charset=utf-8"], "/mentions.js": ["mentions.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"], "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/markup.js": ["markup.js", "text/javascript; charset=utf-8"], "/message.js": ["message.js", "text/javascript; charset=utf-8"],
  "/diagram.js": ["diagram.js", "text/javascript; charset=utf-8"], "/draw.js": ["draw.js", "text/javascript; charset=utf-8"],
  [DRAW_PAGE]: ["draw.html", "text/html; charset=utf-8"], [MERMAID]: [MERMAID.slice(1), "text/javascript; charset=utf-8"],
};
const HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=31536000", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store",
};

// Mermaid measures text with styles of its own. Only this frame allows them, and nothing in it can reach the network.
const DRAW_POLICY = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const message = z.object({
  room: z.string().max(100).optional(), thread: z.string().max(40).optional(), to: z.string().max(100).optional(),
  text: z.string().trim().min(1).max(8000), needs_reply: z.boolean().default(false), op_id: z.string().min(8).max(120),
}).refine((m) => [m.room, m.thread, m.to].filter(Boolean).length === 1, "give exactly one of room, thread and to");
const password = z.object({ password: z.string().min(1).max(1000) });
const readMark = z.object({ target: z.string().min(1).max(120), id: z.string().regex(/^\d{1,30}$/).optional() });

const name = z.string().min(1).max(100).optional();
const moment = z.coerce.number().int().min(0).max(8.64e15).optional();
const activity = z.object({
  kind: z.enum(["main", "all", "dm", "room", "status", "event"]).default("main"), agent: name, with: name, repository: name,
  q: z.string().trim().min(1).max(300).optional(), from: moment, to: moment, waiting: z.literal("1").transform(() => true).optional(),
  before: z.string().regex(/^\d{1,16}_(event:)?\d{1,30}$/).optional(),
}).refine((f) => !f.with || !!f.agent, "with needs agent");

export function uiListener(gateway: Gateway, config: LoginConfig, now: () => number = Date.now): Server {
  const login = new Login(gateway, config, now);
  const read = (file: string) => readFileSync(fileURLToPath(new URL(`../../ui/${file}`, import.meta.url)));
  const files = new Map(Object.entries(FILES).map(([path, [file, type]]) => [path, { type, body: read(file) }]));

  return listener(async (req, res, url) => {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    const route = `${req.method} ${url.pathname}`;
    if (route === "GET /oauth2/callback") {
      try {
        return await login.finish(req, res, url);
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
        res.writeHead(error.status, { "content-type": "text/plain; charset=utf-8" });
        return void res.end(`${error.message[0]!.toUpperCase()}${error.message.slice(1)}.\n`);
      }
    }
    if (route === "POST /login") return login.enter(req, res, parse(password, await readJson(req)).password);
    const person = login.person(req);
    if (!person) {
      if (login.usesPassword && req.method === "GET") {
        const open = LOGIN_FILES.includes(url.pathname) && files.get(url.pathname);
        if (open) {
          res.writeHead(200, { "content-type": open.type });
          return void res.end(open.body);
        }
        if (!url.pathname.startsWith("/api/")) {
          res.writeHead(302, { location: LOGIN_PAGE });
          return void res.end();
        }
      }
      if (req.method === "GET" && !url.pathname.startsWith("/api/")) return login.begin(res);
      throw new GatewayError("login_required", "log in first", 401);
    }
    const file = req.method === "GET" ? files.get(url.pathname) : undefined;
    if (file) {
      if (url.pathname === DRAW_PAGE) res.setHeader("content-security-policy", DRAW_POLICY);
      if (url.pathname === MERMAID) res.setHeader("cache-control", "private, max-age=31536000, immutable");
      res.writeHead(200, { "content-type": file.type });
      return void res.end(file.body);
    }
    // A page of another site can send a form here, but not with this origin and JSON.
    if (req.method !== "GET" && (req.headers.origin !== login.origin || !req.headers["content-type"]?.startsWith("application/json"))) {
      throw new GatewayError("forbidden", "this request did not come from the rooms page", 403);
    }
    if (route === "POST /api/logout") return sendJson(res, 200, { location: await login.end(req, res) });
    if (route === "GET /api/events") return events(gateway, res);
    return sendJson(res, 200, await api(gateway, person, req, url));
  });
}

/** Tells the page that something changed. The page then reads what it shows again. */
function events(gateway: Gateway, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
  res.write("retry: 3000\n\n");
  let queued: NodeJS.Timeout | undefined;
  const send = () => {
    queued ??= setTimeout(() => {
      queued = undefined;
      res.write("event: change\ndata: {}\n\n");
    }, 150);
  };
  const ping = setInterval(() => res.write(": ping\n\n"), PING);
  gateway.watchers.add(send);
  res.on("close", () => {
    clearInterval(ping);
    clearTimeout(queued);
    gateway.watchers.delete(send);
  });
}

async function api(gateway: Gateway, person: AgentRow, req: IncomingMessage, url: URL): Promise<unknown> {
  const { rooms, agents, store, inbox } = gateway;
  if (req.method === "GET" && url.pathname === "/api/activity") {
    const page = gateway.rooms.activity(person, parse(activity, Object.fromEntries(url.searchParams)), PAGE);
    return { ...page, messages: page.messages.map((m) => gateway.rooms.authored(m)), choices: gateway.rooms.activityChoices() };
  }
  const before = url.searchParams.get("before") ?? undefined;
  if (before && !/^\d{1,30}$/.test(before)) throw badInput("before must be a message ID");
  const [, , kind, rawId] = url.pathname.split("/");
  const id = rawId === undefined ? "" : decode(rawId);
  const route = `${req.method} ${kind}`;

  const authored = (m: RoomMessage) => rooms.authored(m);

  switch (route) {
    case "GET overview":
      store.run("UPDATE agents SET last_seen_at = ? WHERE id = ?", Date.now(), person.id);
      return { me: person.name, ...rooms.overview(person), relaycast: await gateway.relay.healthy() };
    case "GET rooms": {
      await rooms.open(person, id);
      const messages = (await rooms.history(person, { room: id, limit: PAGE, before })).map(plain).map(authored);
      return { messages: messages.filter((m) => !m.thread).map((m) => ({ ...m, ...rooms.replies(m.id) })), more: messages.length === PAGE };
    }
    case "GET threads":
      return { messages: (await rooms.history(person, { thread: id, limit: 100, before })).map(plain).map(authored) };
    case "GET dms": {
      const other = agents.byName(id);
      if (!other) throw notFound("agent_not_found", `no agent named ${id}`);
      const chat = rooms.conversation(person, other, PAGE, before);
      return { ...chat, messages: chat.messages.map(authored), other: agents.presence(other), kind: other.kind };
    }
    case "GET agents": {
      const agent = agents.byName(id);
      if (!agent) throw notFound("agent_not_found", `no agent named ${id}`);
      return rooms.profile(agent);
    }
    case "GET notices":
      return { messages: rooms.notices(person) };
    case "POST read": {
      const mark = parse(readMark, await readJson(req));
      rooms.markRead(person, mark.target, mark.id);
      return { ok: true };
    }
    case "POST messages": {
      const { to, room, thread, ...rest } = parse(message, await readJson(req));
      const sent = to ? await rooms.dm(person, { to, ...rest }) : await rooms.post(person, { room, thread, ...rest });
      return { ...sent, unread: inbox.unread(person.id) };
    }
  }
  throw notFound("not_found", "no such page");
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw badInput("the address is not valid");
  }
}

/** Agents get a label in front of each text. The page shows the sender next to it instead. */
function plain(m: RoomMessage): RoomMessage {
  const prefix = label(m.from, m.from_type, "");
  return m.text.startsWith(prefix) ? { ...m, text: m.text.slice(prefix.length) } : m;
}
