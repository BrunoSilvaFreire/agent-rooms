// Who is told about a message, what an agent has not read yet, reply deadlines and wake-ups.
import { randomUUID } from "node:crypto";
import type { Agents } from "./agents.ts";
import type { AgentRow, DeliveryRow, Store } from "./store.ts";

export type Level = "all" | "default" | "mentions" | "none";
export type Kind = DeliveryRow["kind"];

export interface RoomMessage {
  id: string; room: string; thread?: string; from: string; from_type: "agent" | "human" | "system";
  text: string; at: string;
}

export interface InboxMessage extends RoomMessage {
  delivery_id: string; kind: Kind; needs_reply: boolean; possible_repeat: boolean;
}

/** What a send has to tell people about. */
export interface SentMessage {
  id: string; room: string | null; thread: string | null; sender: AgentRow; text: string; at: number;
  mentioned: AgentRow[]; /** Reached by @here or @all. */ group: AgentRow[]; /** It said @all. */ everyone: boolean;
  /** Wrote here a moment ago, so they follow the conversation without being named. */ followers: AgentRow[];
  recipient: AgentRow | null; needsReply: boolean;
}

export const REPLY_DUE = 15 * 60_000;
const JOIN_WINDOW = 60_000;
/** For so long an agent that wrote in a room or thread also gets what others write there without naming it. */
export const FOLLOWS = 10 * 60_000;
/** Stops two agents from waking each other without end. */
export const WAKEUPS_PER_HOUR = 12;

/** A program that waits for an idle session asks again at least this often. */
const WAITER_GONE = 60_000;

/** What a program that waits for its idle session does next: start a turn with the text, ask again, or give up. */
export type Rest = { action: "wake"; text: string } | { action: "wait"; since: number } | { action: "stop" };

/** Room text is data from someone else. The label keeps it from reading as the user's instruction. */
export function label(from: string, type: string, text: string): string {
  return `message from ${from} (${type}):\n${text}`;
}

export const isSharedRoom = (room: string, host: string): boolean => room.startsWith("repo-") && !room.endsWith(`-${host}`);

export class Inbox {
  private readonly store: Store;
  private readonly agents: Agents;
  private readonly now: () => number;
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Per agent, the newest program waiting for it while it is idle. An older one is told to stop. */
  private readonly resting = new Map<string, { since: number; askedAt: number }>();
  private readonly joins = new Map<string, { names: string[]; since: number }>();
  onWakeup: () => void = () => {};
  /** A message or notice was stored. */
  onMessage: () => void = () => {};

  constructor(store: Store, agents: Agents, now: () => number) {
    this.store = store;
    this.agents = agents;
    this.now = now;
  }

  // ---- fan-out ----

  /** Stores notifications for one sent message. Runs inside the transaction that marks it sent. */
  distribute(message: SentMessage): void {
    const { sender } = message;
    this.store.run("INSERT OR IGNORE INTO messages (id, room, thread, sender_id, recipient_id, at) VALUES (?,?,?,?,?,?)",
      message.id, message.room, message.thread, sender.id, message.recipient?.id ?? null, message.at);
    this.markAnswered(message);
    queueMicrotask(() => this.onMessage());
    if (message.recipient) {
      this.deliver(message.recipient, message, "dm");
      return;
    }
    const mentioned = new Set(message.mentioned.map((a) => a.id));
    const group = new Set(message.group.map((a) => a.id));
    const followers = new Set(message.followers.map((a) => a.id));
    const readers = this.store.all<AgentRow>(
      "SELECT a.* FROM agents a JOIN members m ON m.agent_id = a.id WHERE m.room = ? AND a.state <> 'retired'", message.room);
    for (const agent of message.mentioned) {
      if (agent.state !== "retired" && !readers.some((r) => r.id === agent.id)) readers.push(agent);
    }
    for (const reader of readers) {
      if (reader.id === sender.id) continue;
      // An agent's @here or @all must not wake a room full of idle sessions, which could then answer with another one.
      // It waits in their inboxes. Only a person's @all wakes them.
      if (group.has(reader.id) && !mentioned.has(reader.id)) {
        const calls = reader.kind === "human" || reader.state === "active" || (sender.kind === "human" && (message.everyone || followers.has(reader.id)));
        this.deliver(reader, message, calls ? "mention" : "post", message.needsReply);
        continue;
      }
      const kind: Kind = mentioned.has(reader.id) ? "mention"
        : message.thread && this.postedIn(reader.id, message.thread) ? "thread_reply" : "post";
      // A person's message to a follower counts as a mention, so it wakes. An agent's only waits in the inbox:
      // otherwise a few agents in one room would keep each other awake.
      if (followers.has(reader.id)) this.deliver(reader, message, kind === "post" && sender.kind === "human" ? "mention" : kind);
      else if (this.wants(reader, message.room!, kind)) this.deliver(reader, message, kind);
    }
  }

  /** The agents that wrote in this thread, or for a post in this room, a moment ago and did not turn its notifications down. */
  followers(room: string, thread: string | null, sender: AgentRow): AgentRow[] {
    return this.store.all<AgentRow>(
      `SELECT a.* FROM agents a WHERE a.kind = 'agent' AND a.state <> 'retired' AND a.id <> ?
       AND EXISTS (SELECT 1 FROM messages m WHERE m.sender_id = a.id AND m.room = ? AND m.at > ? AND (? IS NULL OR m.id = ? OR m.thread = ?))
       AND NOT EXISTS (SELECT 1 FROM notification_settings n WHERE n.agent_id = a.id AND n.target = ? AND (n.level IN ('mentions','none') OR n.snooze_until > ?))`,
      sender.id, room, this.now() - FOLLOWS, thread, thread, thread, room, this.now());
  }

  /** Who @here or @all means in a room: every agent that has not left or retired. They differ in the people: @here only those online. */
  group(room: string, which: "all" | "here"): AgentRow[] {
    return this.store.all<AgentRow>(
      `SELECT a.* FROM agents a JOIN members m ON m.agent_id = a.id
       WHERE m.room = ? AND a.state <> 'retired' AND (a.kind = 'human' OR a.in_room = 1)`, room)
      .filter((a) => which === "all" || a.kind === "agent" || this.agents.online(a));
  }

  private postedIn(agentId: string, thread: string): boolean {
    return !!this.store.get("SELECT 1 FROM messages WHERE sender_id = ? AND (id = ? OR thread = ?)", agentId, thread, thread);
  }

  private wants(reader: AgentRow, room: string, kind: Kind): boolean {
    if (kind === "dm" || kind === "mention") return true;
    const setting = this.store.get<{ level: Level; snooze_until: number | null }>(
      "SELECT level, snooze_until FROM notification_settings WHERE agent_id = ? AND target = ?", reader.id, room);
    if (setting?.snooze_until && setting.snooze_until > this.now()) return false;
    const level = setting?.level ?? (isSharedRoom(room, reader.host) ? "mentions" : "default");
    if (level === "all") return true;
    return level === "default" && (kind === "thread_reply" || kind === "join");
  }

  private deliver(reader: AgentRow, message: SentMessage, kind: Kind, needsReply = message.needsReply && (kind === "dm" || kind === "mention")): void {
    this.add(reader, kind, message.id, {
      id: message.id, room: message.room ?? "dm", ...(message.thread ? { thread: message.thread } : {}),
      from: message.sender.name, from_type: message.sender.kind,
      text: label(message.sender.name, message.sender.kind, message.text), at: new Date(message.at).toISOString(),
    }, needsReply);
    if (needsReply) {
      this.store.run("INSERT OR IGNORE INTO reply_requests (message_id, sender_id, recipient_id, due_at) VALUES (?,?,?,?)",
        message.id, message.sender.id, reader.id, this.now() + REPLY_DUE);
    }
  }

  private add(reader: AgentRow, kind: Kind, messageId: string, payload: RoomMessage, needsReply = false): void {
    this.store.run(
      "INSERT OR IGNORE INTO deliveries (id, agent_id, message_id, kind, payload_json, needs_reply, created_at) VALUES (?,?,?,?,?,?,?)",
      randomUUID(), reader.id, messageId, kind, JSON.stringify(payload), needsReply ? 1 : 0, this.now());
    if (kind === "dm" || kind === "mention" || kind === "thread_reply") this.wake(reader.id, messageId, kind);
    // After the surrounding transaction commits.
    queueMicrotask(() => this.waiters.get(reader.id)?.forEach((notify) => notify()));
  }

  /** A short text from the gateway itself. */
  notice(reader: AgentRow, text: string): void {
    const id = `notice:${randomUUID()}`;
    this.add(reader, "notice", id, { id, room: reader.room ?? "", from: "gateway", from_type: "system", text, at: new Date(this.now()).toISOString() });
    queueMicrotask(() => this.onMessage());
  }

  // ---- wake-ups by Kandev ----

  private wake(agentId: string, messageId: string, kind: string): void {
    const agent = this.agents.byId(agentId)!;
    if (!agent.via_kandev || agent.state !== "idle") return;
    if (this.wokenTooOften(agentId)) return;
    if (this.store.run("INSERT OR IGNORE INTO wakeups (agent_id, message_id, kind, created_at) VALUES (?,?,?,?)", agentId, messageId, kind, this.now())) {
      queueMicrotask(() => this.onWakeup());
    }
  }

  private wokenTooOften(agentId: string): boolean {
    return this.store.get<{ n: number }>("SELECT count(*) AS n FROM wakeups WHERE agent_id = ? AND created_at > ?", agentId, this.now() - 3_600_000)!.n >= WAKEUPS_PER_HOUR;
  }

  /** A turn ended with messages the agent never saw: they would wait forever without a wake-up. */
  wakeForUnseen(agent: AgentRow): void {
    this.waiters.get(agent.id)?.forEach((notify) => notify());
    for (const row of this.store.all<DeliveryRow>(
      "SELECT * FROM deliveries WHERE agent_id = ? AND first_shown_at IS NULL AND kind IN ('dm','mention','thread_reply') ORDER BY created_at LIMIT 1", agent.id)) {
      this.wake(agent.id, row.message_id, row.kind);
    }
  }

  // ---- wake-ups by the program itself ----

  /**
   * Held open by a program (OpenCode's plugin, Claude Code's Stop hook) while its session is idle. `since` comes back
   * in every answer and names the waiter. It ends when a turn starts, a newer waiter asks or the agent retires.
   */
  async rest(agent: AgentRow | undefined, since: number | undefined, timeoutMs: number, signal: AbortSignal): Promise<Rest> {
    // Kandev wakes its own sessions, also those whose program would ask here.
    if (!agent || agent.via_kandev) return { action: "stop" };
    const token = since ?? Math.max(this.now(), (this.resting.get(agent.id)?.since ?? 0) + 1);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const now = this.agents.byId(agent.id)!;
      const newest = this.resting.get(agent.id)?.since ?? 0;
      if (now.state === "retired" || newest > token || (now.turn_started_at ?? 0) > token) return { action: "stop" };
      if (newest < token) this.waiters.get(agent.id)?.forEach((notify) => notify()); // The older one leaves.
      this.resting.set(agent.id, { since: token, askedAt: this.now() });
      if (signal.aborted) { // Nobody reads the answer, so claim nothing.
        this.resting.set(agent.id, { since: token, askedAt: 0 });
        return { action: "wait", since: token };
      }
      // The hook that waits can be faster than the one that reports the end of the turn.
      const text = now.state === "idle" ? this.claim(now) : undefined;
      if (text) {
        this.resting.delete(agent.id);
        return { action: "wake", text };
      }
      const left = deadline - Date.now();
      if (left <= 0) return { action: "wait", since: token };
      await this.nudged(agent.id, left, signal);
    }
  }

  /** Takes the messages that are worth a turn. Each is taken once, so two waiters never start two turns. */
  private claim(agent: AgentRow): string | undefined {
    const worth = this.store.all<{ message_id: string; kind: Kind; payload_json: string }>(
      `SELECT message_id, kind, payload_json FROM deliveries WHERE agent_id = ? AND acked_at IS NULL AND first_shown_at IS NULL AND announced_at IS NULL
       AND kind IN ('dm','mention','thread_reply') ORDER BY created_at`, agent.id)
      .filter((d) => this.worthATurn(d.kind, (JSON.parse(d.payload_json) as RoomMessage).from_type));
    if (!worth.length || this.wokenTooOften(agent.id)) return undefined;
    this.store.run("INSERT OR IGNORE INTO wakeups (agent_id, message_id, kind, created_at, result) VALUES (?,?,?,?,'started')",
      agent.id, worth[0]!.message_id, worth[0]!.kind, this.now());
    return `${this.reminder(agent, "turn_ended")} Arrived while you were idle. Do not answer only to say thanks: that wakes the other agent.`;
  }

  /** Two agents that reply in one thread would keep each other awake, so without a mention only a person's reply counts. */
  private worthATurn(kind: Kind, from: RoomMessage["from_type"]): boolean {
    return kind === "dm" || kind === "mention" || (kind === "thread_reply" && from === "human");
  }

  /** Tells a sender what happens to a message for an idle agent: it starts a turn, or it waits for the next one. */
  willWake(agent: AgentRow): boolean {
    const waiter = this.resting.get(agent.id);
    return !this.wokenTooOften(agent.id) && (agent.via_kandev ? this.agents.online(agent)
      : !!waiter && waiter.since >= (agent.turn_started_at ?? 0) && this.now() - waiter.askedAt < WAITER_GONE);
  }

  // ---- reading ----

  /**
   * What a program adds to the model's context, or undefined when there is nothing new to say. The start of a turn
   * mentions everything unread. During a turn only messages meant for this agent count, each once.
   */
  reminder(agent: AgentRow | undefined, event: "turn_started" | "step" | "turn_ended"): string | undefined {
    if (!agent) return undefined;
    const direct = this.store.all<{ payload_json: string; kind: Kind }>(
      `SELECT payload_json, kind FROM deliveries WHERE agent_id = ? AND acked_at IS NULL AND first_shown_at IS NULL AND announced_at IS NULL
       AND kind IN ('dm','mention','thread_reply') ORDER BY created_at`, agent.id);
    const unread = event === "turn_started" ? this.unread(agent.id) : direct.length;
    if (!unread) return undefined;
    this.store.run("UPDATE deliveries SET announced_at = ? WHERE agent_id = ? AND acked_at IS NULL AND announced_at IS NULL", this.now(), agent.id);
    const people = [...new Set(direct.map((d) => JSON.parse(d.payload_json) as RoomMessage).filter((m) => m.from_type === "human").map((m) => m.from))];
    const text = `${unread} unread room ${unread === 1 ? "message" : "messages"}.`;
    return people.length ? `${text} ${people.join(" and ")} (a person) wrote to you. Call room_inbox now and answer in one or two sentences, then go on with your work.`
      : event === "turn_started" ? `${text} Call room_inbox when it suits your work.` : `${text} Call room_inbox, answer what needs an answer, then go on with your work.`;
  }

  unread(agentId: string): number {
    return this.store.get<{ n: number }>("SELECT count(*) AS n FROM deliveries WHERE agent_id = ? AND acked_at IS NULL", agentId)!.n;
  }

  /** Unread messages, those that need a reply first. A message that needs a reply stays until it is answered. */
  read(agentId: string, limit = 20): InboxMessage[] {
    const rows = this.store.all<DeliveryRow & { open_request: number }>(
      `SELECT d.*, (d.needs_reply = 1 AND EXISTS (SELECT 1 FROM reply_requests r
         WHERE r.message_id = d.message_id AND r.recipient_id = d.agent_id AND r.answered_at IS NULL)) AS open_request
       FROM deliveries d WHERE d.agent_id = ? AND (d.acked_at IS NULL OR open_request)
       ORDER BY open_request DESC, d.created_at, d.rowid LIMIT ?`, agentId, limit);
    const now = this.now();
    return rows.map((row) => {
      if (row.first_shown_at === null) this.store.run("UPDATE deliveries SET first_shown_at = ? WHERE id = ?", now, row.id);
      return {
        ...(JSON.parse(row.payload_json) as RoomMessage), delivery_id: row.id, kind: row.kind,
        needs_reply: row.open_request === 1, possible_repeat: row.first_shown_at !== null,
      };
    });
  }

  /** Called once the tool result was written to an open connection, or by room_ack. */
  ack(agentId: string, deliveryIds: string[]): number {
    let changed = 0;
    for (const id of deliveryIds) {
      changed += this.store.run("UPDATE deliveries SET acked_at = COALESCE(acked_at, ?) WHERE id = ? AND agent_id = ?", this.now(), id, agentId);
    }
    return changed;
  }

  /** Resolves when something new arrives, the time is up or the caller goes away. */
  async wait(agentId: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (this.unread(agentId) > 0 || signal.aborted) return;
    await this.nudged(agentId, timeoutMs, signal);
  }

  private nudged(agentId: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const set = this.waiters.get(agentId) ?? new Set();
      this.waiters.set(agentId, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (set.size === 0 && this.waiters.get(agentId) === set) this.waiters.delete(agentId);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      set.add(done);
      signal.addEventListener("abort", done);
    });
  }

  // ---- replies ----

  /** A reply in the thread, or a DM back to the person who asked, answers a request. */
  private markAnswered(message: SentMessage): void {
    if (message.recipient) {
      this.store.run(
        `UPDATE reply_requests SET answered_at = ? WHERE recipient_id = ? AND sender_id = ? AND answered_at IS NULL`,
        message.at, message.sender.id, message.recipient.id);
    } else if (message.thread) {
      this.store.run(
        `UPDATE reply_requests SET answered_at = ? WHERE recipient_id = ? AND answered_at IS NULL AND message_id IN
         (SELECT id FROM messages WHERE id = ? OR thread = ?)`, message.at, message.sender.id, message.thread, message.thread);
    }
  }

  remindOverdue(): void {
    const late = new Map<string, { sender_id: string; names: string[] }>();
    for (const row of this.store.all<{ message_id: string; sender_id: string; recipient_id: string }>(
      "SELECT * FROM reply_requests WHERE answered_at IS NULL AND notified_at IS NULL AND due_at <= ?", this.now())) {
      const recipient = this.agents.byId(row.recipient_id)!;
      this.store.run("UPDATE reply_requests SET notified_at = ? WHERE message_id = ? AND recipient_id = ?", this.now(), row.message_id, row.recipient_id);
      const entry = late.get(row.message_id) ?? { sender_id: row.sender_id, names: [] };
      entry.names.push(`${recipient.name} (${recipient.state})`);
      late.set(row.message_id, entry);
    }
    for (const [id, { sender_id, names }] of late) this.notice(this.agents.byId(sender_id)!, `No answer yet to message ${id} from: ${names.join(", ")}.`);
  }

  // ---- joins ----

  joined(room: string, name: string): void {
    const group = this.joins.get(room) ?? { names: [], since: this.now() };
    if (!group.names.includes(name)) group.names.push(name);
    this.joins.set(room, group);
  }

  flushJoins(): void {
    for (const [room, group] of this.joins) {
      if (this.now() - group.since < JOIN_WINDOW) continue;
      this.joins.delete(room);
      const id = `join:${randomUUID()}`;
      for (const reader of this.store.all<AgentRow>(
        "SELECT a.* FROM agents a JOIN members m ON m.agent_id = a.id WHERE m.room = ? AND a.state <> 'retired'", room)) {
        const names = group.names.filter((n) => n !== reader.name);
        if (names.length === 0 || !this.wants(reader, room, "join")) continue;
        this.add(reader, "join", id, {
          id, room, from: "gateway", from_type: "system",
          text: `${names.join(", ")} joined ${room}.`, at: new Date(this.now()).toISOString(),
        });
      }
    }
  }
}
