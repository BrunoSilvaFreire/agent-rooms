// The room operations behind the MCP tools: enter, status, posts, reading and who is here.
// @doc-scout 2027-01-01 agent=opencode/deepseek-v4.1-flash session=opencode:ses_d2c8b4f1affejIJZIJ78xEJsxD issue=BrunoSilvaFreire/agent-rooms#1 task=kandev:21e38805-810b-43ab-81f8-0693d03a3359
import type { Agents, ConnectionRow, Presence } from "./agents.ts";
import { encrypt } from "./crypto.ts";
import { agentNotFound, badInput, GatewayError, hostMismatch, nameUnavailable, notEntered } from "./errors.ts";
import { groupOf, handleOf, type ProfileInput, readProfile } from "./identity.ts";
import { type Inbox, type InboxMessage, label, type Level, type RoomMessage } from "./inbox.ts";
import type { Locks } from "./locks.ts";
import { mentions, shortTask, skeleton, slug } from "./names.ts";
import type { Outbox, SendResult } from "./outbox.ts";
import type { Relay, RelayMessage } from "./relay.ts";
import type { AgentRow, Store } from "./store.ts";

export interface EnterInput {
  repository: string; host: string; checkout: string; branch: string; working_on: string;
  areas?: string[] | undefined; task?: string | undefined; dirty_files?: number | undefined;
  program_session_id?: string | undefined; role?: string | undefined;
}

/** Fields only the Kandev plugin sends, over HTTP. */
export interface KandevEntry { program: string; aliases: string[]; model?: string | undefined; profile?: ProfileInput | undefined }

export interface EnterResult {
  room: string; you: Presence; present: Presence[]; elsewhere: Presence[];
  open_threads: { id: string; title: string; replies: number }[]; messages: RoomMessage[]; notices: string[];
}

/** What the Activity view shows. Several filters narrow it together. */
export interface ActivityFilters {
  /** "main" leaves out the reports agents post by themselves about their status. */
  kind: "main" | "all" | "dm" | "room" | "status" | "event";
  agent?: string | undefined; /** Only direct messages between this one and agent. */ with?: string | undefined;
  repository?: string | undefined; q?: string | undefined; /** Milliseconds; to is not included. */ from?: number | undefined; to?: number | undefined;
  /** Only messages that asked for an answer someone still owes. */
  waiting?: boolean | undefined; /** The cursor of the oldest entry shown so far. */ before?: string | undefined;
}

export interface ActivityEntry extends RoomMessage {
  cursor: string; kind: "dm" | "room" | "status" | "event";
  event?: "entered" | "work" | "blocked" | "unblocked" | "retired"; to?: { name: string; display_name: string };
  /** How many were asked for an answer, how many still owe one, and when the last answer came. */
  asked: number; open: number; answered_at: string | null; /** Direct messages only. */ read_at: string | null;
}

/** Each agent with the one it was merged into, over any number of merges. */
const WHO = `who(id, root) AS (SELECT id, id FROM agents WHERE merged_into IS NULL
  UNION ALL SELECT a.id, w.root FROM agents a JOIN who w ON a.merged_into = w.id)`;

const HOST_NOTICE_AGE = 6 * 3_600_000;
const RECENT = 20;

export class Rooms {
  private readonly store: Store;
  private readonly relay: Relay;
  private readonly agents: Agents;
  private readonly inbox: Inbox;
  private readonly outbox: Outbox;
  private readonly locks: Locks;
  private readonly tokenKey: Buffer;
  private readonly now: () => number;

  constructor(store: Store, relay: Relay, agents: Agents, inbox: Inbox, outbox: Outbox, locks: Locks, tokenKey: Buffer, now: () => number) {
    this.store = store;
    this.relay = relay;
    this.agents = agents;
    this.inbox = inbox;
    this.outbox = outbox;
    this.locks = locks;
    this.tokenKey = tokenKey;
    this.now = now;
  }

  // ---- identity ----

  /** The agent behind a connection. Calling a room tool makes it active. */
  caller(connection: ConnectionRow, sessionId?: string): AgentRow {
    const agent = this.agents.bySession(connection.host, sessionId ?? this.agents.sessionOf(connection));
    if (!agent) throw notEntered();
    return this.agents.touch(agent);
  }

  async enter(host: string, connection: ConnectionRow | null, input: EnterInput, kandev?: KandevEntry): Promise<EnterResult> {
    if (input.host !== host) throw hostMismatch(host);
    if (!slug(input.repository)) throw badInput("repository must name a repository");
    const program = kandev?.program ?? connection!.program;
    const session = input.program_session_id ?? (connection ? this.agents.sessionOf(connection) : undefined);
    if (!session) throw badInput("program_session_id is required");
    if (connection && input.program_session_id) this.agents.bindConnection(connection.id, input.program_session_id);

    // One at a time per host: the plugin and the program may enter for the same agent at once.
    return this.locks.run(`enter:${host}`, async () => {
      // The program's own session comes first: its agent already told others its name.
      const found = [...(kandev?.aliases ?? []), session].map((id) => this.agents.bySession(host, id)).filter((a) => !!a);
      const known = found[0];
      for (const other of found) if (other.id !== known!.id) this.merge(other, known!);
      const agent = known ?? await this.register(host, program);
      for (const id of [session, ...(kandev?.aliases ?? [])]) this.agents.linkSession(host, id, program, agent.id);
      // The plugin repeats its entry at every turn. It must not undo the room or the work the agent chose itself.
      const stays = kandev && known && agent.in_room === 1;
      if (stays) {
        input = {
          ...input, checkout: agent.checkout!, branch: agent.branch!, working_on: agent.working_on!,
          areas: JSON.parse(agent.areas_json) as string[], dirty_files: agent.dirty_files ?? undefined,
        };
      }
      const repository = stays ? agent.repository! : slug(input.repository);
      const room = `repo-${repository}-${host}`;
      const token = this.outbox.token(agent);
      const newcomer = !this.member(agent.id, room) || agent.in_room === 0;
      for (const name of [room, `repo-${repository}`, `host-${host}`]) await this.join(agent, token, name);
      this.store.run(
        `UPDATE agents SET repository = ?, room = ?, task = COALESCE(?, task), checkout = ?, branch = ?, working_on = ?,
         areas_json = ?, dirty_files = ?, via_kandev = MAX(via_kandev, ?), model = COALESCE(?, model) WHERE id = ?`,
        repository, room, input.task ?? null, input.checkout, input.branch, input.working_on, JSON.stringify(input.areas ?? []),
        input.dirty_files ?? null, kandev ? 1 : 0, kandev?.model ?? null, agent.id);
      if (!kandev) this.agents.setRole(agent, input.role);
      if (kandev?.profile) this.agents.enterProfile(this.agents.byId(agent.id)!, kandev.profile);
      // The plugin enters for a session that may not be running, so only a turn event makes it active.
      const you = kandev && known ? this.agents.byId(agent.id)! : this.agents.touch(this.agents.byId(agent.id)!);

      const messages = sorted(await this.relay.roomMessages(token, room, RECENT)).map((m) => this.message(m, room));
      const openThreads = this.openThreads(room);
      const notices = [...this.sameTask(you), ...await this.hostNotices(token, host, you)];
      if (input.task) await this.taskThread(you, input.task, room);
      if (newcomer) this.inbox.joined(room, you.name);
      const others = this.others(repository, you.id);
      return {
        room, you: this.agents.presence(you), present: others.filter((a) => a.room === room).map((a) => this.agents.presence(a)),
        elsewhere: others.filter((a) => a.room !== room).map((a) => this.agents.presence(a)),
        open_threads: openThreads, messages, notices,
      };
    });
  }

  /** Kandev learned the program's session ID only after both had entered. They are one agent. */
  private merge(from: AgentRow, into: AgentRow): void {
    this.store.tx(() => {
      this.store.run("UPDATE sessions SET agent_id = ? WHERE agent_id = ?", into.id, from.id);
      this.store.run("UPDATE OR IGNORE deliveries SET agent_id = ? WHERE agent_id = ? AND acked_at IS NULL", into.id, from.id);
      this.store.run("UPDATE agents SET state = 'retired', in_room = 0, retired_at = ?, retire_at = NULL, detail = NULL, merged_into = ? WHERE id = ?", this.now(), into.id, from.id);
      this.store.run("UPDATE agents SET hook_seen = max(hook_seen, ?) WHERE id = ?", from.hook_seen, into.id);
    });
    this.agents.onChange();
  }

  private async register(host: string, program: string): Promise<AgentRow> {
    for (let attempt = 1; attempt <= 50; attempt++) {
      const display = this.agents.newName();
      try {
        return await this.create(handleOf(display), "agent", host, program, display);
      } catch (error) {
        if (!(error instanceof GatewayError && error.code === "name_unavailable")) throw error;
      }
    }
    throw nameUnavailable();
  }

  /** Creates an agent under exactly this name, or refuses a used name and a lookalike. */
  async create(name: string, kind: "agent" | "human", host: string, program: string, display: string | null = null): Promise<AgentRow> {
    const shape = skeleton(name);
    return this.locks.run(`name:${shape}`, async () => {
      if (this.agents.taken(name.toLowerCase())) throw nameUnavailable();
      const { id, token } = await this.relay.register(name.toLowerCase(), kind);
      const now = this.now();
      this.store.run(
        `INSERT INTO agents (id, name, skeleton, kind, host, program, relay_token_enc, state, last_signal_at, last_seen_at, created_at, display_name)
         VALUES (?,?,?,?,?,?,?,'active',?,?,?,?)`, id, name.toLowerCase(), shape, kind, host, program, encrypt(this.tokenKey, token), now, now, now, display);
      return this.agents.byId(id)!;
    });
  }

  private member(agentId: string, room: string): boolean {
    return !!this.store.get("SELECT 1 FROM members WHERE agent_id = ? AND room = ?", agentId, room);
  }

  async join(agent: AgentRow, token: string, room: string): Promise<void> {
    if (this.member(agent.id, room)) return;
    await this.relay.ensureRoom(token, room);
    this.store.run("INSERT OR IGNORE INTO members (agent_id, room) VALUES (?,?)", agent.id, room);
  }

  private others(repository: string, except: string): AgentRow[] {
    return this.store.all<AgentRow>(
      "SELECT * FROM agents WHERE repository = ? AND id <> ? AND in_room = 1 AND state <> 'retired' AND kind = 'agent' ORDER BY name", repository, except);
  }

  private sameTask(agent: AgentRow): string[] {
    if (!agent.task) return [];
    const others = this.store.all<{ name: string }>(
      "SELECT name FROM agents WHERE task = ? AND id <> ? AND in_room = 1 AND state <> 'retired' ORDER BY name", agent.task, agent.id);
    return others.length ? [`${others.length + 1} sessions on this task: you and ${others.map((a) => a.name).join(", ")}`] : [];
  }

  private async hostNotices(token: string, host: string, you: AgentRow): Promise<string[]> {
    const room = `host-${host}`;
    return sorted(await this.relay.roomMessages(token, room, 10))
      .filter((m) => m.agent_id !== you.id && this.now() - Date.parse(m.created_at) < HOST_NOTICE_AGE)
      .map((m) => this.message(m, room).text);
  }

  // ---- task threads ----

  /** A task has one home thread, in the room where it was first entered. */
  async taskThread(agent: AgentRow, task: string, room: string): Promise<{ room: string; message_id: string }> {
    return this.locks.run(`task:${task}`, async () => {
      const known = this.store.get<{ room: string; message_id: string }>("SELECT room, message_id FROM task_threads WHERE task = ?", task);
      if (known) return known;
      const title = `Task ${shortTask(task)}: ${agent.working_on ?? ""}`.trim();
      const sent = await this.outbox.send(agent, { kind: "post", target: room, text: title, needsReply: false, opId: `task-thread:${task}` });
      if (!sent.id) return { room, message_id: "" };
      this.store.run("INSERT OR IGNORE INTO task_threads (task, room, message_id, title) VALUES (?,?,?,?)", task, room, sent.id, title);
      return { room, message_id: sent.id };
    });
  }

  private openThreads(room: string): EnterResult["open_threads"] {
    const rows = this.store.all<{ message_id: string; title: string; replies: number }>(
      `SELECT t.message_id, t.title, (SELECT count(*) FROM messages m WHERE m.thread = t.message_id) AS replies
       FROM task_threads t WHERE t.room = ? AND EXISTS (SELECT 1 FROM agents a WHERE a.task = t.task AND a.state <> 'retired')
       ORDER BY t.rowid DESC LIMIT 20`, room);
    return rows.map((r) => ({ id: r.message_id, title: r.title, replies: r.replies }));
  }

  // ---- status ----

  async status(agent: AgentRow, input: {
    state?: "working" | "blocked" | "waiting" | undefined; working_on?: string | undefined; areas?: string[] | undefined;
    branch?: string | undefined; role?: string | undefined; outcome?: "done" | "stopped" | undefined; summary?: string | undefined;
  }): Promise<void> {
    const detail = input.state === undefined ? (input.outcome ? null : agent.detail) : input.state === "working" ? null : input.state;
    this.store.run(
      "UPDATE agents SET detail = ?, working_on = COALESCE(?, working_on), areas_json = COALESCE(?, areas_json), branch = COALESCE(?, branch) WHERE id = ?",
      detail, input.working_on ?? null, input.areas ? JSON.stringify(input.areas) : null, input.branch ?? null, agent.id);
    this.agents.setRole(agent, input.role);
    this.agents.onChange();
    if (input.outcome || input.summary) {
      await this.report(agent, `${input.outcome === "stopped" ? "Stopped" : input.outcome === "done" ? "Done" : "Status"}: ${input.summary ?? agent.working_on ?? ""}`);
    }
  }

  async leave(agent: AgentRow, summary: string, backgroundWork: string[]): Promise<void> {
    await this.report(agent, `Left the room: ${summary}${backgroundWork.length ? `\nStill running: ${backgroundWork.join("; ")}` : ""}`);
    this.store.run("UPDATE agents SET in_room = 0 WHERE id = ?", agent.id);
    this.agents.onChange();
  }

  /** Posts to the task's thread, or to the room when there is no task. */
  private async report(agent: AgentRow, text: string): Promise<void> {
    const opId = `status:${this.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const thread = agent.task ? (await this.taskThread(agent, agent.task, agent.room!)).message_id : "";
    await this.outbox.send(agent, thread
      ? { kind: "reply", target: thread, text, needsReply: false, opId }
      : { kind: "post", target: agent.room!, text, needsReply: false, opId });
  }

  /** Tells the room that a retired agent is back, and the agent what it missed. */
  async returned(agent: AgentRow, retiredAt: number): Promise<void> {
    if (!agent.room) return;
    const missed = this.store.get<{ n: number }>(
      "SELECT count(*) AS n FROM messages WHERE room = ? AND at > ? AND sender_id <> ?", agent.room, retiredAt, agent.id)!.n;
    if (missed) this.inbox.notice(agent, `${missed} posts were made in ${agent.room} while you were away. Read them with room_history.`);
    await this.outbox.send(agent, { kind: "post", target: agent.room, text: "Back in the room.", needsReply: false, opId: `back:${agent.id}:${retiredAt}` });
  }

  // ---- messages ----

  async post(agent: AgentRow, input: { text: string; room?: string | undefined; thread?: string | undefined; needs_reply?: boolean | undefined; op_id: string }): Promise<SendResult> {
    const base = { text: input.text, needsReply: input.needs_reply ?? false, opId: input.op_id };
    if (input.thread) {
      const parent = this.store.get<{ id: string; room: string | null; thread: string | null }>("SELECT id, room, thread FROM messages WHERE id = ?", input.thread);
      if (!parent?.room) throw new GatewayError("thread_not_found", `no message ${input.thread} in a room`, 404);
      await this.join(agent, this.outbox.token(agent), parent.room);
      return this.outbox.send(agent, { kind: "reply", target: parent.thread ?? parent.id, ...base });
    }
    const room = input.room ? this.knownRoom(input.room) : agent.room!;
    await this.join(agent, this.outbox.token(agent), room);
    return this.outbox.send(agent, { kind: "post", target: room, ...base });
  }

  async dm(agent: AgentRow, input: { to: string; text: string; needs_reply?: boolean | undefined; op_id: string }): Promise<SendResult> {
    const recipient = this.agents.byMention(input.to.replace(/^@/, ""));
    if (!recipient) throw agentNotFound(input.to);
    if (recipient.id === agent.id) throw badInput("you cannot send a message to yourself");
    return this.outbox.send(agent, { kind: "dm", target: recipient.id, text: input.text, needsReply: input.needs_reply ?? false, opId: input.op_id });
  }

  private knownRoom(name: string): string {
    const room = name.replace(/^#/, "");
    if (!this.store.get("SELECT 1 FROM members WHERE room = ?", room)) throw new GatewayError("room_not_found", `no room named ${room}`, 404);
    return room;
  }

  async history(agent: AgentRow, input: { room?: string | undefined; thread?: string | undefined; limit?: number | undefined; before?: string | undefined }): Promise<RoomMessage[]> {
    const token = this.outbox.token(agent);
    const limit = input.limit ?? RECENT;
    if (input.thread) {
      const room = this.store.get<{ room: string | null }>("SELECT room FROM messages WHERE id = ?", input.thread)?.room;
      if (!room) throw new GatewayError("thread_not_found", `no message ${input.thread} in a room`, 404);
      const { parent, replies } = await this.relay.threadMessages(token, input.thread, limit, input.before);
      return [...(input.before ? [] : [parent]), ...sorted(replies)].map((m) => this.message(m, room));
    }
    const room = input.room ? this.knownRoom(input.room) : agent.room!;
    return sorted(await this.relay.roomMessages(token, room, limit, input.before)).map((m) => this.message(m, room));
  }

  async search(agent: AgentRow, input: { query: string; room?: string | undefined; limit?: number | undefined }): Promise<RoomMessage[]> {
    const hits = await this.relay.search(this.outbox.token(agent), input.query, input.room ? this.knownRoom(input.room) : undefined, input.limit ?? RECENT);
    return hits.map((hit) => {
      const thread = this.store.get<{ thread: string | null }>("SELECT thread FROM messages WHERE id = ?", String(hit.id))?.thread;
      return this.format(String(hit.id), this.store.get("SELECT 1 FROM members WHERE room = ?", hit.channel_name) ? hit.channel_name : "dm",
        thread ?? null, hit.agent_name, hit.text, hit.created_at);
    });
  }

  private message(m: RelayMessage, room: string): RoomMessage {
    return this.format(m.id, room, m.thread_id, m.agent_name ?? "unknown", m.text, m.created_at);
  }

  private format(id: string, room: string, thread: string | null, from: string, text: string, at: string): RoomMessage {
    const type = this.agents.byName(from)?.kind ?? "agent";
    return { id, room, ...(thread ? { thread } : {}), from, from_type: type, text: label(from, type, text), at };
  }

  // ---- presence and settings ----

  who(agent: AgentRow, repository?: string): Presence[] {
    const name = repository ? slug(repository) : agent.repository!;
    return this.store.all<AgentRow>(
      "SELECT * FROM agents WHERE repository = ? AND in_room = 1 AND state <> 'retired' AND kind = 'agent' ORDER BY name", name)
      .map((a) => this.agents.presence(a));
  }

  notifications(agent: AgentRow, target: string, level: Level, snoozeMinutes?: number): void {
    const room = this.knownRoom(target);
    this.store.run(
      `INSERT INTO notification_settings (agent_id, target, level, snooze_until) VALUES (?,?,?,?)
       ON CONFLICT (agent_id, target) DO UPDATE SET level = excluded.level, snooze_until = excluded.snooze_until`,
      agent.id, room, level, snoozeMinutes ? this.now() + snoozeMinutes * 60_000 : null);
  }

  /** Waits for a message. The second empty wait in a row tells the agent to stop waiting. */
  async wait(agent: AgentRow, timeoutMs: number, signal: AbortSignal): Promise<{ messages: InboxMessage[]; stop_waiting: boolean }> {
    this.store.run("UPDATE agents SET detail = 'waiting' WHERE id = ?", agent.id);
    this.agents.onChange();
    await this.inbox.wait(agent.id, timeoutMs, signal);
    if (signal.aborted) return { messages: [], stop_waiting: true };
    this.agents.touch(this.agents.byId(agent.id)!);
    const messages = this.inbox.read(agent.id);
    const empty = messages.length === 0 ? this.agents.byId(agent.id)!.empty_waits + 1 : 0;
    this.store.run("UPDATE agents SET detail = NULL, empty_waits = ? WHERE id = ?", empty >= 2 ? 0 : empty, agent.id);
    this.agents.onChange();
    return { messages, stop_waiting: empty >= 2 };
  }

  // ---- rooms page ----

  /** Opening a room joins it, so its mentions and thread replies reach this person. */
  async open(person: AgentRow, room: string): Promise<void> {
    await this.join(person, this.outbox.token(person), this.knownRoom(room));
  }

  /** How many replies a message has, when the last one came and up to three who wrote them, newest first. */
  replies(id: string) {
    const { n, at } = this.store.get<{ n: number; at: number | null }>("SELECT count(*) AS n, max(at) AS at FROM messages WHERE thread = ?", id)!;
    if (!at) return { replies: n };
    return { replies: n, last_reply_at: new Date(at).toISOString(), repliers: this.store.all<{ id: string; name: string; display_name: string; kind: string }>(
      `SELECT a.id, a.name, COALESCE(a.display_name, a.name) AS display_name, a.kind FROM messages m JOIN agents s ON s.id = m.sender_id JOIN agents a ON a.id = COALESCE(s.merged_into, s.id)
       WHERE m.thread = ? GROUP BY a.id ORDER BY max(m.at) DESC LIMIT 3`, id) };
  }

  overview(person: AgentRow): {
    rooms: { name: string; here: number; unread: number; mentions: number; last_at: number | null }[];
    pairs: { a: string; a_name: string; b: string; b_name: string; messages: number; open: number; at: number }[];
    agents: (Presence & { room: string | null; retired: boolean })[];
    people: { name: string; display_name: string; id: string; online: boolean }[];
    dms: { name: string; display_name: string; id: string; kind: string; state: string; unread: number; at: number }[]; notices: number;
  } {
    const rooms = this.store.all<{ name: string; here: number; unread: number; mentions: number; last_at: number | null }>(
      `SELECT r.room AS name,
         (SELECT count(*) FROM agents a WHERE a.kind = 'agent' AND a.state <> 'retired' AND a.in_room = 1 AND (a.room = r.room OR 'repo-' || a.repository = r.room OR 'host-' || a.host = r.room)) AS here,
         (SELECT count(*) FROM messages m WHERE m.room = r.room AND m.sender_id <> ?1 AND CAST(m.id AS INTEGER) >
           COALESCE((SELECT message_id FROM read_marks WHERE agent_id = ?1 AND target = r.room), 0)) AS unread,
         (SELECT count(*) FROM deliveries d JOIN messages m ON m.id = d.message_id
           WHERE d.agent_id = ?1 AND d.kind = 'mention' AND d.acked_at IS NULL AND m.room = r.room) AS mentions,
         (SELECT max(at) FROM messages m WHERE m.room = r.room) AS last_at
       FROM (SELECT DISTINCT room FROM members) r ORDER BY last_at DESC, r.room`, person.id);
    // Direct messages between agents only: what a person writes or receives is nobody else's business.
    const pairs = this.store.all<{ a: string; a_name: string; b: string; b_name: string; messages: number; open: number; at: number }>(
      `WITH RECURSIVE ${WHO}, dms AS (
         SELECT min(s.root, r.root) AS a, max(s.root, r.root) AS b, m.at,
           EXISTS (SELECT 1 FROM reply_requests q WHERE q.message_id = m.id AND q.answered_at IS NULL) AS open
         FROM messages m JOIN who s ON s.id = m.sender_id JOIN who r ON r.id = m.recipient_id WHERE m.room IS NULL)
       SELECT a.name AS a, COALESCE(a.display_name, a.name) AS a_name, b.name AS b, COALESCE(b.display_name, b.name) AS b_name,
         count(*) AS messages, sum(d.open) AS open, max(d.at) AS at
       FROM dms d JOIN agents a ON a.id = d.a JOIN agents b ON b.id = d.b
       WHERE a.kind = 'agent' AND b.kind = 'agent' GROUP BY a.id, b.id ORDER BY at DESC LIMIT 20`);
    const agents = this.store.all<AgentRow>("SELECT * FROM agents WHERE kind = 'agent' AND merged_into IS NULL AND (state <> 'retired' OR retired_at > ?) ORDER BY state, name", this.now() - 86_400_000)
      .map((a) => ({ ...this.agents.presence(a), room: a.in_room ? a.room : null, retired: a.state === "retired" }));
    const people = this.store.all<AgentRow>("SELECT * FROM agents WHERE kind = 'human' ORDER BY name")
      .map((a) => ({ name: a.name, display_name: a.display_name ?? a.name, id: a.id, online: this.agents.online(a) }));
    const dms = this.store.all<{ name: string; display_name: string; id: string; kind: string; state: string; unread: number; at: number }>(
      `SELECT a.name, COALESCE(a.display_name, a.name) AS display_name, a.id, a.kind, a.state, max(m.at) AS at,
         sum(m.recipient_id = ?1 AND CAST(m.id AS INTEGER) > COALESCE((SELECT message_id FROM read_marks WHERE agent_id = ?1 AND target = 'dm:' || a.name), 0)) AS unread
       FROM messages m JOIN agents a ON a.id = CASE WHEN m.sender_id = ?1 THEN m.recipient_id ELSE m.sender_id END
       WHERE m.room IS NULL AND (m.sender_id = ?1 OR m.recipient_id = ?1) GROUP BY a.id ORDER BY at DESC LIMIT 50`, person.id);
    const notices = this.store.get<{ n: number }>("SELECT count(*) AS n FROM deliveries WHERE agent_id = ? AND kind = 'notice' AND acked_at IS NULL", person.id)!.n;
    return { rooms, pairs, agents, people, dms, notices };
  }

  /**
   * Messages of all rooms, direct messages and what agents did, newest page first and each page oldest first.
   * This is the only query behind the Activity view, so the rule on who may read a direct message stands here once:
   * those between agents are open to every person on the page, those with a person only to that person.
   */
  activity(person: AgentRow, filters: ActivityFilters, limit: number): { messages: ActivityEntry[]; more: boolean } {
    const id = (name: string | undefined) => {
      if (name === undefined) return null;
      const agent = this.agents.byName(name);
      if (!agent) throw agentNotFound(name);
      return agent.id;
    };
    const [, beforeAt, beforeId] = /^(\d+)_(.+)$/.exec(filters.before ?? "") ?? [];
    // ponytail: LIKE reads every text, and ignores case for A to Z only. Move to SQLite's FTS5 past some 100,000 messages.
    const like = filters.q ? `%${filters.q.replace(/[\\%_]/g, "\\$&")}%` : null;
    const rows = this.store.all<{
      id: string; at: number; kind: ActivityEntry["kind"]; event: ActivityEntry["event"] | null; room: string | null; thread: string | null; text: string | null;
      from_name: string; from_type: "agent" | "human"; to_name: string | null; to_display: string | null;
      asked: number; open: number; answered_at: number | null; read_at: number | null;
    }>(
      `WITH RECURSIVE ${WHO}, feed AS (
         SELECT m.id, m.at, CASE WHEN m.room IS NULL THEN 'dm' WHEN o.op_id LIKE 'status:%' OR o.op_id LIKE 'back:%' OR o.op_id LIKE 'task-thread:%' THEN 'status' ELSE 'room' END AS kind,
           NULL AS event, m.room, m.thread, o.text, s.root AS sender, r.root AS recipient, m.recipient_id
         FROM outbox o JOIN messages m ON m.id = o.message_id JOIN who s ON s.id = m.sender_id LEFT JOIN who r ON r.id = m.recipient_id
         UNION ALL
         SELECT 'event:' || e.seq, e.at, 'event', e.kind, e.room, NULL, e.detail, w.root, NULL, NULL FROM events e JOIN who w ON w.id = e.agent_id)
       SELECT f.id, f.at, f.kind, f.event, f.room, f.thread, f.text, a.name AS from_name, a.kind AS from_type, b.name AS to_name, COALESCE(b.display_name, b.name) AS to_display,
         (SELECT count(*) FROM reply_requests q WHERE q.message_id = f.id) AS asked,
         (SELECT count(*) FROM reply_requests q WHERE q.message_id = f.id AND q.answered_at IS NULL) AS open,
         (SELECT max(answered_at) FROM reply_requests q WHERE q.message_id = f.id) AS answered_at,
         (SELECT max(acked_at) FROM deliveries d WHERE f.kind = 'dm' AND d.message_id = f.id AND d.agent_id IN (f.recipient_id, f.recipient)) AS read_at
       FROM feed f JOIN agents a ON a.id = f.sender LEFT JOIN agents b ON b.id = f.recipient
       WHERE (f.kind <> 'dm' OR (a.kind = 'agent' AND b.kind = 'agent') OR a.id = :me OR b.id = :me)
         AND (:kind = 'all' OR f.kind = :kind OR (:kind = 'main' AND f.kind <> 'status'))
         AND (:agent IS NULL OR (:with IS NULL AND :agent IN (f.sender, f.recipient)) OR (f.sender = :agent AND f.recipient = :with) OR (f.sender = :with AND f.recipient = :agent))
         AND (:repository IS NULL OR f.room = 'repo-' || :repository OR f.room IN (SELECT 'repo-' || :repository || '-' || name FROM hosts)
           OR (f.kind = 'dm' AND :repository IN (a.repository, b.repository)))
         AND (:q IS NULL OR f.text LIKE :q ESCAPE '\\')
         AND (:from IS NULL OR f.at >= :from) AND (:to IS NULL OR f.at < :to)
         AND (:waiting = 0 OR open > 0)
         AND (:beforeAt IS NULL OR (f.at, f.id) < (:beforeAt, :beforeId))
       ORDER BY f.at DESC, f.id DESC LIMIT :limit`,
      {
        me: person.id, kind: filters.kind, agent: id(filters.agent), with: id(filters.with), repository: filters.repository ?? null, q: like,
        from: filters.from ?? null, to: filters.to ?? null, waiting: filters.waiting ? 1 : 0,
        beforeAt: beforeAt === undefined ? null : Number(beforeAt), beforeId: beforeId ?? null, limit: limit + 1,
      });
    const more = rows.length > limit;
    const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
    const messages = rows.slice(0, limit).reverse().map((row): ActivityEntry => ({
      id: row.id, cursor: `${row.at}_${row.id}`, kind: row.kind, ...(row.event ? { event: row.event } : {}), room: row.room ?? (row.kind === "dm" ? "dm" : ""),
      ...(row.thread ? { thread: row.thread } : {}), from: row.from_name, from_type: row.from_type,
      ...(row.to_name ? { to: { name: row.to_name, display_name: row.to_display! } } : {}), text: row.text ?? "", at: iso(row.at)!,
      asked: row.asked, open: row.open, answered_at: iso(row.answered_at), read_at: iso(row.read_at),
    }));
    return { messages, more };
  }

  /** What the Activity view can be narrowed to. Agents stay here after they retire. */
  activityChoices(): { agents: { name: string; display_name: string; retired: boolean }[]; repositories: string[] } {
    return {
      agents: this.store.all<{ name: string; display_name: string; retired: number }>(
        `SELECT name, COALESCE(display_name, name) AS display_name, state = 'retired' AS retired FROM agents
         WHERE kind = 'agent' AND merged_into IS NULL ORDER BY retired, last_seen_at DESC LIMIT 300`).map((a) => ({ ...a, retired: a.retired === 1 })),
      repositories: this.store.all<{ repository: string }>("SELECT DISTINCT repository FROM agents WHERE repository IS NOT NULL ORDER BY repository").map((r) => r.repository),
    };
  }

  /** Everything the page shows about one agent or person. */
  profile(agent: AgentRow) {
    const thread = agent.task ? this.store.get<{ room: string; message_id: string }>("SELECT room, message_id FROM task_threads WHERE task = ?", agent.task) : undefined;
    return {
      ...this.agents.presence(agent), kind: agent.kind, room: agent.in_room && agent.kind === "agent" ? agent.room : null, repository: agent.repository, model: agent.model,
      created_at: new Date(agent.created_at).toISOString(), retired_at: agent.retired_at ? new Date(agent.retired_at).toISOString() : null,
      messages: this.store.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE room IS NOT NULL AND sender_id IN (SELECT id FROM agents WHERE id = ?1 OR merged_into = ?1)", agent.id)!.n,
      thread: thread ? { room: thread.room, id: thread.message_id } : null,
      same_task: agent.task ? this.store.all<{ name: string; display_name: string; state: string }>(
        "SELECT name, COALESCE(display_name, name) AS display_name, state FROM agents WHERE task = ? AND id <> ? AND kind = 'agent' AND merged_into IS NULL ORDER BY created_at DESC LIMIT 10", agent.task, agent.id) : [],
      fields: readProfile(agent.profile_json).fields,
    };
  }

  /** Adds who wrote a message and whom it names, for the page. */
  authored<T extends RoomMessage>(m: T) {
    const from = this.agents.byName(m.from);
    const named: Record<string, { name: string; display_name: string }> = {};
    for (const word of mentions(m.text)) {
      const exact = this.agents.byName(word);
      const agent = exact ?? this.agents.byMention(word);
      // A first word means whichever agent has it now, so it says nothing about a message from before that agent.
      if (agent && (exact || agent.created_at <= Date.parse(m.at))) named[word] = { name: agent.name, display_name: agent.display_name ?? agent.name };
      else if (groupOf(word)) named[word] = { name: "", display_name: word };
    }
    // A merged agent wrote under its first name. It is shown as the one agent it is.
    return { ...m, ...(from ? { from: from.name } : {}), named, ...(from ? { author: { id: from.id, display_name: from.display_name ?? from.name, title: readProfile(from.profile_json).title,
      ...(from.kind === "agent" ? { model: from.model, host: from.host, program: from.program, origin: from.via_kandev ? "kandev" : "standalone" } : {}) } } : {}) };
  }

  /** Every direct message goes out through the outbox, which keeps its text. */
  conversation(person: AgentRow, other: AgentRow, limit: number, before?: string): { messages: RoomMessage[]; more: boolean } {
    const rows = this.store.all<{ id: string; agent_id: string; text: string; created_at: number }>(
      `SELECT message_id AS id, agent_id, text, created_at FROM outbox
       WHERE kind = 'dm' AND state = 'sent' AND ((agent_id = ?1 AND target = ?2) OR (agent_id = ?2 AND target = ?1))
         AND (?3 IS NULL OR CAST(message_id AS INTEGER) < CAST(?3 AS INTEGER))
       ORDER BY CAST(message_id AS INTEGER) DESC LIMIT ?4`, person.id, other.id, before ?? null, limit);
    const messages = rows.reverse().map((row) => {
      const from = row.agent_id === person.id ? person : other;
      return { id: row.id, room: "dm", from: from.name, from_type: from.kind, text: row.text, at: new Date(row.created_at).toISOString() };
    });
    return { messages, more: rows.length === limit };
  }

  notices(person: AgentRow): RoomMessage[] {
    return this.store.all<{ payload_json: string }>(
      "SELECT payload_json FROM deliveries WHERE agent_id = ? AND kind = 'notice' ORDER BY created_at DESC LIMIT 50", person.id)
      .reverse().map((row) => JSON.parse(row.payload_json) as RoomMessage);
  }

  /** target is a room, "dm:<name>" or "notices". */
  markRead(person: AgentRow, target: string, id?: string): void {
    const now = this.now();
    if (target === "notices") {
      this.store.run("UPDATE deliveries SET acked_at = ? WHERE agent_id = ? AND kind = 'notice' AND acked_at IS NULL", now, person.id);
      return;
    }
    if (!id) throw badInput("id is required");
    this.store.run(
      `INSERT INTO read_marks (agent_id, target, message_id) VALUES (?1,?2,CAST(?3 AS INTEGER))
       ON CONFLICT (agent_id, target) DO UPDATE SET message_id = max(message_id, excluded.message_id)`, person.id, target, id);
    const other = target.startsWith("dm:") ? this.agents.byName(target.slice(3))?.id ?? null : null;
    this.store.run(
      `UPDATE deliveries SET acked_at = ?1 WHERE agent_id = ?2 AND acked_at IS NULL AND kind <> 'notice' AND message_id IN
         (SELECT id FROM messages WHERE CAST(id AS INTEGER) <= CAST(?3 AS INTEGER) AND (room = ?4 OR (room IS NULL AND sender_id = ?5)))`,
      now, person.id, id, target, other);
  }

  // ---- Kandev plugin ----

  taskPresence(task: string): { sessions: Presence[]; home_thread: { room: string; id: string } | null; here: number; room: string | null } {
    const sessions = this.store.all<AgentRow>(
      "SELECT * FROM agents WHERE task = ? AND kind = 'agent' AND state <> 'retired' AND in_room = 1 ORDER BY name", task);
    const thread = this.store.get<{ room: string; message_id: string }>("SELECT room, message_id FROM task_threads WHERE task = ?", task);
    const room = sessions[0]?.room ?? null;
    const here = room ? this.store.get<{ n: number }>("SELECT count(*) AS n FROM agents WHERE room = ? AND kind = 'agent' AND state <> 'retired' AND in_room = 1", room)!.n : 0;
    return { sessions: sessions.map((a) => this.agents.presence(a)), home_thread: thread ? { room: thread.room, id: thread.message_id } : null, here, room };
  }

}

/** Relaycast returns pages newest first or oldest first, depending on the endpoint. */
function sorted(rows: RelayMessage[]): RelayMessage[] {
  return [...rows].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}
