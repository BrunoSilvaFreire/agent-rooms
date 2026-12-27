// Sends. Each has an operation ID, so a lost answer or a restart never causes a silent repeat.
import type { Agents } from "./agents.ts";
import { sha256 } from "./config.ts";
import { decrypt } from "./crypto.ts";
import { GatewayError, opIdReused, RETIRED_TEXT } from "./errors.ts";
import { groupOf } from "./identity.ts";
import type { Inbox } from "./inbox.ts";
import type { Locks } from "./locks.ts";
import { mentions } from "./names.ts";
import { OutcomeUnknown, type Relay, RelayRefused } from "./relay.ts";
import type { AgentRow, Store } from "./store.ts";

export interface SendRequest {
  kind: "post" | "reply" | "dm";
  /** Room name, thread message ID or recipient agent ID. */
  target: string;
  text: string;
  needsReply: boolean;
  opId: string;
}

export interface SendResult {
  status: "sent" | "unknown";
  id?: string;
  not_notified: { agent: string; reason: "retired" }[];
  /** Written after @, but nobody has that name. */
  unknown_names?: string[];
  /** How many @here or @all reached. */
  group_size?: number;
  /** Agents that wrote here in the last minutes and therefore get this without being named. */
  followers?: string[];
  /** Idle agents that now start a turn to read it. */
  woken?: string[];
  /** Idle agents that read it when their next turn starts. */
  idle?: string[];
}

interface OutboxRow {
  agent_id: string; op_id: string; body_sha256: string; kind: SendRequest["kind"]; target: string; text: string;
  needs_reply: number; state: "sending" | "sent" | "unknown"; message_id: string | null; result_json: string | null; created_at: number;
}

export class Outbox {
  private readonly store: Store;
  private readonly relay: Relay;
  private readonly agents: Agents;
  private readonly inbox: Inbox;
  private readonly locks: Locks;
  private readonly tokenKey: Buffer;
  private readonly now: () => number;

  constructor(store: Store, relay: Relay, agents: Agents, inbox: Inbox, locks: Locks, tokenKey: Buffer, now: () => number) {
    this.store = store;
    this.relay = relay;
    this.agents = agents;
    this.inbox = inbox;
    this.locks = locks;
    this.tokenKey = tokenKey;
    this.now = now;
  }

  token(agent: AgentRow): string {
    return decrypt(this.tokenKey, agent.relay_token_enc);
  }

  send(sender: AgentRow, request: SendRequest): Promise<SendResult> {
    // A DM also holds the recipient's lock, so the recipient cannot retire halfway.
    const attempt = () => this.locks.run(`op:${sender.id}:${request.opId}`, () => this.attempt(sender, request));
    return request.kind === "dm" ? this.locks.run(request.target, attempt) : attempt();
  }

  private async attempt(sender: AgentRow, request: SendRequest): Promise<SendResult> {
    const body = sha256(JSON.stringify([request.kind, request.target, request.text, request.needsReply]));
    const earlier = this.row(sender.id, request.opId);
    if (earlier && earlier.body_sha256 !== body) throw opIdReused();
    if (earlier?.state === "sent") return JSON.parse(earlier.result_json!) as SendResult;
    if (!earlier) {
      this.refuseRetired(request);
      this.store.run(
        "INSERT INTO outbox (agent_id, op_id, body_sha256, kind, target, text, needs_reply, state, created_at) VALUES (?,?,?,?,?,?,?,'sending',?)",
        sender.id, request.opId, body, request.kind, request.target, request.text, request.needsReply ? 1 : 0, this.now());
      return this.transmit(this.row(sender.id, request.opId)!);
    }
    return this.settle(earlier);
  }

  private row(agentId: string, opId: string): OutboxRow | undefined {
    return this.store.get<OutboxRow>("SELECT * FROM outbox WHERE agent_id = ? AND op_id = ?", agentId, opId);
  }

  private refuseRetired(request: SendRequest): void {
    if (request.kind !== "dm") return;
    const recipient = this.agents.byId(request.target)!;
    if (recipient.state !== "retired") return;
    const active = this.store.all<{ name: string }>(
      "SELECT name FROM agents WHERE room = ? AND id <> ? AND in_room = 1 AND state <> 'retired' AND kind = 'agent' ORDER BY name", recipient.room, recipient.id);
    throw new GatewayError("agent_retired", RETIRED_TEXT, 409, { agent: recipient.name, active_in_room: active.map((a) => a.name) });
  }

  private async transmit(row: OutboxRow): Promise<SendResult> {
    const sender = this.agents.byId(row.agent_id)!;
    const token = this.token(sender);
    const plain = `${row.agent_id}:${row.op_id}`;
    // The key travels in a header, and Relaycast takes only visible ASCII there. A task like "issues 46/47" has a space.
    const key = /^[!-~]{1,200}$/.test(plain) ? plain : `${row.agent_id}:${sha256(plain)}`;
    let id: string;
    try {
      id = row.kind === "dm" ? await this.relay.dm(token, this.agents.byId(row.target)!.name, row.text, row.op_id, key)
        : row.kind === "reply" ? await this.relay.reply(token, row.target, row.text, row.op_id, key)
        : await this.relay.post(token, row.target, row.text, row.op_id, key);
    } catch (error) {
      if (error instanceof OutcomeUnknown) {
        this.store.run("UPDATE outbox SET state = 'unknown' WHERE agent_id = ? AND op_id = ?", row.agent_id, row.op_id);
        return { status: "unknown", not_notified: [] };
      }
      // Relaycast refused it or was never reached, so the operation ID is free again.
      this.store.run("DELETE FROM outbox WHERE agent_id = ? AND op_id = ?", row.agent_id, row.op_id);
      throw error;
    }
    return this.sent(row, id);
  }

  /** Marks a message sent and tells its readers, in one transaction. */
  private sent(row: OutboxRow, id: string): SendResult {
    const sender = this.agents.byId(row.agent_id)!;
    const words = row.kind === "dm" ? [] : mentions(row.text);
    const groups = words.map(groupOf).filter((g) => !!g);
    const mentioned = new Map<string, AgentRow>();
    const unknown: string[] = [];
    for (const word of words.filter((w) => !groupOf(w))) {
      const agent = this.agents.byMention(word);
      if (!agent) unknown.push(word); else if (agent.id !== sender.id) mentioned.set(agent.id, agent);
    }
    const thread = row.kind === "reply" ? row.target : null;
    const room = row.kind === "post" ? row.target
      : thread ? this.store.get<{ room: string }>("SELECT room FROM messages WHERE id = ?", thread)!.room : null;
    const group = groups.length ? this.inbox.group(room!, groups.includes("all") ? "all" : "here").filter((a) => a.id !== sender.id) : [];
    const everyone = groups.includes("all");
    // Leaving, finishing and coming back are posted too, but are no part of a conversation.
    const followers = room && !/^(status|back|task-thread):/.test(row.op_id) ? this.inbox.followers(room, thread, sender) : [];
    const recipient = row.kind === "dm" ? this.agents.byId(row.target)! : null;
    const named = recipient ? [recipient] : [...mentioned.values()];
    const asleep = [...new Map([...group, ...named, ...followers].map((a) => [a.id, a])).values()].filter((a) => a.kind === "agent" && a.state === "idle");
    const wakes = (a: AgentRow) => (named.some((n) => n.id === a.id) || (sender.kind === "human" && (everyone || followers.some((f) => f.id === a.id)))) && this.inbox.willWake(a);
    const [woken, idle] = [asleep.filter(wakes), asleep.filter((a) => !wakes(a))];
    const result: SendResult = {
      status: "sent", id,
      not_notified: [...mentioned.values()].filter((a) => a.state === "retired").map((a) => ({ agent: a.name, reason: "retired" as const })),
      ...(unknown.length ? { unknown_names: unknown } : {}),
      ...(groups.length ? { group_size: group.length } : {}),
      ...(followers.length ? { followers: followers.map((a) => a.name) } : {}),
      ...(woken.length ? { woken: woken.map((a) => a.name) } : {}),
      ...(idle.length ? { idle: idle.map((a) => a.name) } : {}),
    };
    this.store.tx(() => {
      this.store.run("UPDATE outbox SET state = 'sent', message_id = ?, result_json = ? WHERE agent_id = ? AND op_id = ?",
        id, JSON.stringify(result), row.agent_id, row.op_id);
      this.inbox.distribute({
        id, room, thread, sender, text: row.text, at: this.now(), mentioned: [...mentioned.values()], group, everyone, followers,
        recipient, needsReply: row.needs_reply === 1,
      });
    });
    return result;
  }

  /** Finds out what happened to a send without an answer. Sends again only when it surely did not arrive. */
  private async settle(row: OutboxRow): Promise<SendResult> {
    const sender = this.agents.byId(row.agent_id)!;
    if (row.kind !== "dm") {
      let found: string | null;
      try {
        found = await this.relay.findSent(this.token(sender), row.kind === "reply" ? { thread: row.target } : { room: row.target }, row.op_id, sender.id, row.created_at);
      } catch {
        this.store.run("UPDATE outbox SET state = 'unknown' WHERE agent_id = ? AND op_id = ?", row.agent_id, row.op_id);
        return { status: "unknown", not_notified: [] };
      }
      if (found) return this.sent(row, found);
    }
    // Relaycast keeps the idempotency key of a DM in its database, so repeating a DM is safe.
    return this.transmit(row);
  }

  /** Settles what a crash or an outage left open. The senders were told "unknown", so they get a notice. */
  async settleOpen(minimumAge = 5_000): Promise<void> {
    for (const row of this.store.all<OutboxRow>("SELECT * FROM outbox WHERE state <> 'sent' AND created_at <= ?", this.now() - minimumAge)) {
      const settle = () => this.locks.run(`op:${row.agent_id}:${row.op_id}`, async () => {
        const current = this.row(row.agent_id, row.op_id);
        if (!current || current.state === "sent") return;
        const result = await this.settle(current);
        if (result.status === "sent") {
          const recipient = row.kind === "dm" ? this.agents.byId(row.target)! : null;
          this.inbox.notice(this.agents.byId(row.agent_id)!, `Your message with op_id ${row.op_id} was sent as ${result.id}. It was reported as unknown before.${
            recipient?.state === "retired" ? ` ${recipient.name} has retired since and reads it only if it returns.` : ""}`);
        }
      });
      try {
        await (row.kind === "dm" ? this.locks.run(row.target, settle) : settle());
      } catch (error) {
        if (!(error instanceof RelayRefused)) return; // Relaycast is away; the next sweep tries again.
        this.inbox.notice(this.agents.byId(row.agent_id)!, `Your message with op_id ${row.op_id} was not sent: ${error.message}`);
      }
    }
  }
}
