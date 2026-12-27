// Puts the parts together and runs the five-second sweep.
import type { ServerResponse } from "node:http";
import { Agents } from "./agents.ts";
import type { Config } from "./config.ts";
import { GatewayError } from "./errors.ts";
import { Inbox } from "./inbox.ts";
import { Locks } from "./locks.ts";
import { Outbox } from "./outbox.ts";
import { Relay } from "./relay.ts";
import { Rooms } from "./rooms.ts";
import { Store } from "./store.ts";

const SWEEP = 5_000;
const DAY = 86_400_000;

export interface Wakeup { seq: number; agent: string; task: string | null; sessions: string[]; message_id: string; kind: string; from: string; text: string }

export class Gateway {
  readonly store: Store;
  readonly agents: Agents;
  readonly inbox: Inbox;
  readonly outbox: Outbox;
  readonly rooms: Rooms;
  readonly relay: Relay;
  private readonly now: () => number;
  private readonly wakeWaiters = new Set<() => void>();
  /** Open rooms pages, told about every change. */
  readonly watchers = new Set<() => void>();
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;

  constructor(config: Pick<Config, "databasePath" | "relayUrl" | "relayKey" | "tokenKey" | "hosts" | "countdown">, now: () => number = Date.now) {
    this.now = now;
    this.store = new Store(config.databasePath);
    this.store.tx(() => {
      this.store.run("DELETE FROM hosts");
      for (const [name, hash] of Object.entries(config.hosts)) this.store.run("INSERT INTO hosts (name, key_sha256) VALUES (?,?)", name, hash);
    });
    const locks = new Locks();
    this.relay = new Relay(config.relayUrl, config.relayKey);
    this.agents = new Agents(this.store, config.countdown, locks, now);
    this.inbox = new Inbox(this.store, this.agents, now);
    this.outbox = new Outbox(this.store, this.relay, this.agents, this.inbox, locks, config.tokenKey, now);
    this.rooms = new Rooms(this.store, this.relay, this.agents, this.inbox, this.outbox, locks, config.tokenKey, now);
    this.agents.onIdle = (agent) => this.inbox.wakeForUnseen(agent);
    this.agents.onReturn = (agent, retiredAt) => {
      this.rooms.returned(agent, retiredAt).catch(() => { /* the room is away; presence already shows the return */ });
    };
    this.agents.onChange = this.inbox.onMessage = () => this.watchers.forEach((notify) => notify());
    this.inbox.onWakeup = () => this.wakeWaiters.forEach((notify) => notify());
  }

  start(): void {
    this.agents.nameOldAgents();
    this.agents.linkOldMerges();
    this.timer = setInterval(() => void this.sweep(), SWEEP);
  }

  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.agents.sweep();
      this.inbox.remindOverdue();
      this.inbox.flushJoins();
      await this.outbox.settleOpen();
      this.store.run("DELETE FROM turn_events WHERE seen_at < ?", this.now() - DAY);
      this.store.run("DELETE FROM sessions WHERE agent_id IS NULL AND updated_at < ?", this.now() - 7 * DAY);
      this.store.run("DELETE FROM connections WHERE last_request_at < ?", this.now() - 30 * DAY);
    } catch (error) {
      console.error("sweep failed:", (error as Error).stack);
    } finally {
      this.sweeping = false;
    }
  }

  /** Wake-ups for one host's Kandev after a sequence number; holds the request until there is one. */
  async wakeups(host: string, after: number, waitMs: number, res: ServerResponse): Promise<Wakeup[]> {
    const read = () => this.store.all<{ seq: number; agent_id: string; name: string; task: string | null; message_id: string; kind: string; payload_json: string }>(
      `SELECT w.seq, w.agent_id, a.name, a.task, w.message_id, w.kind, d.payload_json FROM wakeups w
       JOIN agents a ON a.id = w.agent_id JOIN deliveries d ON d.agent_id = w.agent_id AND d.message_id = w.message_id
       WHERE a.host = ? AND w.seq > ? AND w.result IS NULL ORDER BY w.seq LIMIT 20`, host, after);
    let rows = read();
    if (rows.length === 0 && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.wakeWaiters.delete(done); resolve(); };
        const timer = setTimeout(done, waitMs);
        this.wakeWaiters.add(done);
        res.on("close", done);
      });
      rows = read();
    }
    return rows.map((row) => {
      const payload = JSON.parse(row.payload_json) as { from: string; text: string };
      return {
        seq: row.seq, agent: row.name, task: row.task, message_id: row.message_id, kind: row.kind, from: payload.from, text: payload.text,
        sessions: this.store.all<{ session_id: string }>("SELECT session_id FROM sessions WHERE agent_id = ? AND host = ?", row.agent_id, host).map((s) => s.session_id),
      };
    });
  }

  /** Kandev says what it did with a wake-up. The person who wrote is told when nothing was started. */
  wakeupResult(host: string, seq: number, status: "started" | "skipped", reason?: string): void {
    const row = this.store.get<{ agent_id: string; message_id: string; result: string | null; sender_id: string | null }>(
      `SELECT w.agent_id, w.message_id, w.result, m.sender_id FROM wakeups w JOIN agents a ON a.id = w.agent_id
       LEFT JOIN messages m ON m.id = w.message_id WHERE w.seq = ? AND a.host = ?`, seq, host);
    if (!row) throw new GatewayError("wakeup_not_found", `no wake-up ${seq}`, 404);
    if (row.result) return;
    this.store.run("UPDATE wakeups SET result = ? WHERE seq = ?", status === "started" ? "started" : `skipped: ${reason ?? ""}`, seq);
    const sender = row.sender_id ? this.agents.byId(row.sender_id) : undefined;
    if (status === "skipped" && sender) {
      const recipient = this.agents.byId(row.agent_id)!;
      this.inbox.notice(sender, `${recipient.name} was not woken for message ${row.message_id}: ${reason ?? "no reason given"}. The message waits in its inbox.`);
    }
  }

  close(): void {
    clearInterval(this.timer);
    this.store.close();
  }
}
