// The only code that calls Relaycast. Plain HTTP against the v12.15.0 API.
import { GatewayError, relayOffline } from "./errors.ts";

export interface RelayMessage {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  text: string;
  thread_id: string | null;
  created_at: string;
  metadata: Record<string, unknown>;
  reply_count: number;
}

/** The request may have reached Relaycast; only a later read can tell. */
export class OutcomeUnknown extends Error {}

/** Relaycast answered with an error. The request had no effect. */
export class RelayRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const PAGE = 100;

export class Relay {
  private readonly base: string;
  private readonly workspaceKey: string;
  private readonly timeoutMs: number;

  constructor(base: string, workspaceKey: string, timeoutMs = 1500) {
    this.base = base.replace(/\/$/, "");
    this.workspaceKey = workspaceKey;
    this.timeoutMs = timeoutMs;
  }

  private async call(method: string, path: string, token: string, body?: unknown, idempotencyKey?: string): Promise<any> {
    const response = await fetch(`${this.base}/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Relaycast sent ${response.status} without JSON`);
    }
    if (response.ok) return json.data ?? json;
    if (response.status >= 500) throw new Error(`Relaycast sent ${response.status}`);
    throw new RelayRefused(response.status, json.error?.code ?? "error", json.error?.message ?? `HTTP ${response.status}`);
  }

  /** A read or a repeatable write: any failure to reach Relaycast is "offline". */
  private async safe(method: string, path: string, token: string, body?: unknown): Promise<any> {
    try {
      return await this.call(method, path, token, body);
    } catch (error) {
      if (error instanceof RelayRefused) throw error;
      throw relayOffline();
    }
  }

  /** A send: a refused connection means nothing was sent, anything else is unknown. */
  private async send(path: string, token: string, body: unknown, key: string): Promise<string> {
    try {
      const data = await this.call("POST", path, token, body, key);
      return String(data.id);
    } catch (error) {
      if (error instanceof RelayRefused) throw error;
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      if (cause === "ECONNREFUSED" || cause === "ENOTFOUND" || cause === "EHOSTUNREACH" || cause === "UND_ERR_CONNECT_TIMEOUT") {
        throw relayOffline();
      }
      throw new OutcomeUnknown((error as Error).message);
    }
  }

  async register(name: string, type: "agent" | "human"): Promise<{ id: string; token: string }> {
    try {
      const data = await this.call("POST", "/agents", this.workspaceKey, { name, type, auto_join_general: false });
      return { id: String(data.id), token: String(data.token) };
    } catch (error) {
      if (error instanceof RelayRefused && error.status === 409) {
        throw new GatewayError("name_unavailable", "that name is taken or too similar to an existing one", 409);
      }
      if (error instanceof RelayRefused) throw error;
      throw relayOffline();
    }
  }

  async ensureRoom(token: string, room: string): Promise<void> {
    try {
      await this.safe("POST", "/channels", token, { name: room });
    } catch (error) {
      if (!(error instanceof RelayRefused && error.status === 409)) throw error;
    }
    await this.safe("POST", `/channels/${room}/join`, token, {});
  }

  post(token: string, room: string, text: string, opId: string, key: string): Promise<string> {
    return this.send(`/channels/${room}/messages`, token, { text, data: { op_id: opId } }, key);
  }

  reply(token: string, thread: string, text: string, opId: string, key: string): Promise<string> {
    return this.send(`/messages/${thread}/replies`, token, { text, data: { op_id: opId } }, key);
  }

  dm(token: string, to: string, text: string, opId: string, key: string): Promise<string> {
    return this.send("/dm", token, { to, text, data: { op_id: opId } }, key);
  }

  async roomMessages(token: string, room: string, limit = PAGE, before?: string): Promise<RelayMessage[]> {
    const rows = await this.safe("GET", `/channels/${room}/messages?limit=${limit}${before ? `&before=${before}` : ""}`, token);
    return list(rows);
  }

  async threadMessages(token: string, thread: string, limit = PAGE, before?: string): Promise<{ parent: RelayMessage; replies: RelayMessage[] }> {
    const data = await this.safe("GET", `/messages/${thread}/replies?limit=${limit}${before ? `&before=${before}` : ""}`, token);
    return { parent: normalize(data.parent), replies: list(data.replies) };
  }

  async search(token: string, query: string, room?: string, limit = 20): Promise<{ id: string; channel_name: string; agent_name: string; text: string; created_at: string }[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit), ...(room ? { channel: room } : {}) });
    return await this.safe("GET", `/search?${params}`, token);
  }

  /**
   * Looks for a message this agent sent with the operation ID, back to `since`.
   * Returns null only after a complete read; a failed read throws.
   */
  async findSent(token: string, where: { room: string } | { thread: string }, opId: string, agentId: string, since: number): Promise<string | null> {
    let before: string | undefined;
    for (;;) {
      const page = "room" in where
        ? await this.roomMessages(token, where.room, PAGE, before)
        : (await this.threadMessages(token, where.thread, PAGE, before)).replies;
      const hit = page.find((m) => m.agent_id === agentId && m.metadata.op_id === opId);
      if (hit) return hit.id;
      const oldest = page.reduce<RelayMessage | null>((a, m) => (!a || BigInt(m.id) < BigInt(a.id) ? m : a), null);
      // One minute of slack covers a clock difference between the two pods.
      if (page.length < PAGE || !oldest || Date.parse(oldest.created_at) < since - 60_000) return null;
      before = oldest.id;
    }
  }

  async healthy(): Promise<boolean> {
    try {
      return (await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(this.timeoutMs) })).ok;
    } catch {
      return false;
    }
  }
}

function list(rows: any): RelayMessage[] {
  return (Array.isArray(rows) ? rows : rows?.messages ?? []).map(normalize);
}

function normalize(row: any): RelayMessage {
  return {
    id: String(row.id),
    agent_id: row.agent_id ?? null,
    agent_name: row.agent_name ?? null,
    text: row.text ?? "",
    thread_id: row.thread_id ?? null,
    created_at: row.created_at,
    metadata: row.metadata ?? {},
    reply_count: Number(row.reply_count ?? 0),
  };
}
