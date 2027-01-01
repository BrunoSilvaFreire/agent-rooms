// Agent identity and the state machine: active, idle, retired. Nothing here calls a model or Relaycast.
// @doc-scout 2027-01-01 agent=opencode/deepseek-v4.1-flash session=opencode:ses_d2c8b4f1affejIJZIJ78xEJsxD issue=BrunoSilvaFreire/agent-rooms#1 task=kandev:21e38805-810b-43ab-81f8-0693d03a3359
import type { CountdownRules } from "./config.ts";
import { groupOf, handleOf, mergeProfile, pickName, type ProfileInput, readProfile } from "./identity.ts";
import type { Locks } from "./locks.ts";
import { skeleton } from "./names.ts";
import type { AgentRow, Store } from "./store.ts";

export interface TurnEvent {
  program: string;
  program_session_id: string;
  event: "turn_started" | "step" | "turn_ended";
  event_id?: string | undefined;
  turn_id?: string | undefined;
  outcome?: "completed" | "interrupted" | "failed" | undefined;
  background_tasks?: number | undefined;
  model?: string | undefined;
  at?: string | undefined;
}

export interface Presence {
  /** The handle to write after @. */
  name: string; display_name: string; /** Its role or workflow step. */ title?: string;
  id: string; host: string; program: string; online: boolean;
  state: "active" | "idle" | "retired"; detail?: "waiting" | "blocked"; confirmed: boolean;
  working_on: string; areas: string[]; branch: string; checkout: string; task?: string;
  last_signal_at: string;
  /** Kandev runs it and wakes it from idle for a message. A standalone agent reads it when someone prompts it next. */
  origin: "kandev" | "standalone"; model?: string;
  /** Present only when the agent's program has never reported a turn. */
  idle_detection?: "not working";
}

export interface ConnectionRow {
  id: string; host: string; program: string; session_id: string | null; last_request_at: number;
}

const MINUTE = 60_000;
export const SILENCE_LIMIT = 120 * MINUTE;
const RESTART_GRACE = MINUTE;
const RECONNECT_GRACE = MINUTE;
const ONLINE_AFTER_REQUEST = 5 * MINUTE;
const KANDEV_POLL_LIMIT = 90_000;

export class Agents {
  private readonly store: Store;
  private readonly rules: CountdownRules;
  private readonly locks: Locks;
  private readonly now: () => number;
  private readonly startedAt: number;
  /** Open event streams per connection, and when the last one closed. */
  private readonly streams = new Map<string, { open: number; closedAt: number | null }>();
  private readonly kandevSeen = new Map<string, number>();
  onIdle: (agent: AgentRow) => void = () => {};
  onReturn: (agent: AgentRow, retiredAt: number) => void = () => {};
  onChange: () => void = () => {};

  constructor(store: Store, rules: CountdownRules, locks: Locks, now: () => number) {
    this.store = store;
    this.rules = rules;
    this.locks = locks;
    this.now = now;
    this.startedAt = now();
  }

  byId(id: string): AgentRow | undefined {
    return this.store.get<AgentRow>("SELECT * FROM agents WHERE id = ?", id);
  }

  byName(name: string): AgentRow | undefined {
    let agent = this.store.get<AgentRow>("SELECT * FROM agents WHERE name = ?1 OR alias = ?1 ORDER BY name = ?1 DESC LIMIT 1", name.toLowerCase());
    while (agent?.merged_into) agent = this.byId(agent.merged_into);
    return agent;
  }

  /** What someone wrote after @: a handle, or the first word of the name of exactly one that is present. */
  byMention(name: string): AgentRow | undefined {
    const exact = this.byName(name);
    if (exact) return exact;
    const same = this.store.all<AgentRow>("SELECT * FROM agents WHERE state <> 'retired' AND lower(substr(display_name, 1, instr(display_name || ' ', ' ') - 1)) = ?", name.toLowerCase());
    return same.length === 1 ? same[0] : undefined;
  }

  // ---- names and profiles ----

  newName(): string {
    const taken = this.store.all<{ display_name: string }>("SELECT display_name FROM agents WHERE state <> 'retired' AND display_name IS NOT NULL");
    return pickName(new Set(taken.map((a) => a.display_name.split(" ")[0]!.toLowerCase())));
  }

  taken(handle: string): boolean {
    return !!groupOf(handle) || !!this.store.get("SELECT 1 FROM agents WHERE name = ?1 OR alias = ?1 OR skeleton = ?2", handle, skeleton(handle));
  }

  /** Before 0.3.3 a merge left no trace but an entry without sessions. The agent it became is the one of its task created next to it. */
  linkOldMerges(): void {
    this.store.run(
      `UPDATE agents SET state = 'retired', in_room = 0, retire_at = NULL, retired_at = COALESCE(retired_at, ?), merged_into =
         (SELECT b.id FROM agents b WHERE b.task = agents.task AND b.host = agents.host AND EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = b.id)
          ORDER BY abs(b.created_at - agents.created_at) LIMIT 1)
       WHERE kind = 'agent' AND merged_into IS NULL AND task IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = agents.id)
         AND EXISTS (SELECT 1 FROM agents b JOIN sessions s ON s.agent_id = b.id WHERE b.task = agents.task AND b.host = agents.host)`, this.now());
  }

  /** Agents from before 0.3 get a name. Their old handle keeps working. */
  nameOldAgents(): void {
    for (const { id } of this.store.all<{ id: string }>("SELECT id FROM agents WHERE kind = 'agent' AND display_name IS NULL ORDER BY state = 'retired', created_at")) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const display = this.newName();
        if (this.taken(handleOf(display))) continue;
        this.store.run("UPDATE agents SET display_name = ?, alias = ? WHERE id = ?", display, handleOf(display), id);
        break;
      }
    }
  }

  setProfile(agent: AgentRow, change: ProfileInput): void {
    const next = JSON.stringify(mergeProfile(readProfile(agent.profile_json), change));
    if (this.store.run("UPDATE agents SET profile_json = ?1 WHERE id = ?2 AND profile_json <> ?1", next, agent.id)) this.onChange();
  }

  /** What a standalone agent says it is for. For a Kandev agent the workflow step says it. */
  setRole(agent: AgentRow, role: string | undefined): void {
    if (role !== undefined && !agent.via_kandev) this.setProfile(agent, { title: role, fields: [] });
  }

  /**
   * Kandev describes a task. Only its newest session shows that; an earlier session keeps the step it ran under.
   * Fixes BrunoSilvaFreire/agent-rooms#1.
   */
  setTaskProfile(host: string, task: string, change: ProfileInput): number {
    const rows = this.store.all<AgentRow>(
      `SELECT * FROM agents WHERE host = ? AND task = ? AND via_kandev = 1 AND state <> 'retired'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`, host, task);
    for (const agent of rows) this.setProfile(agent, change);
    return rows.length;
  }

  /**
   * A Kandev session entered under this profile. Remember it, and put the task's other sessions back on the
   * profile they entered with: Kandev announces a step change before the next session exists, so the update may
   * have landed on the session that just finished. Fixes BrunoSilvaFreire/agent-rooms#1.
   */
  enterProfile(agent: AgentRow, change: ProfileInput): void {
    this.setProfile(agent, change);
    this.store.run("UPDATE agents SET entry_profile_json = profile_json WHERE id = ?", agent.id);
    if (!agent.task) return;
    const restored = this.store.run(
      `UPDATE agents SET profile_json = entry_profile_json
       WHERE host = ? AND task = ? AND via_kandev = 1 AND id <> ?
         AND entry_profile_json IS NOT NULL AND profile_json <> entry_profile_json`,
      agent.host, agent.task, agent.id);
    if (restored) this.onChange();
  }

  bySession(host: string, sessionId: string): AgentRow | undefined {
    return this.store.get<AgentRow>(
      "SELECT a.* FROM agents a JOIN sessions s ON s.agent_id = a.id WHERE s.host = ? AND s.session_id = ?", host, sessionId);
  }

  // ---- connections ----

  connection(id: string): ConnectionRow | undefined {
    return this.store.get<ConnectionRow>("SELECT * FROM connections WHERE id = ?", id);
  }

  openConnection(id: string, host: string, program: string): void {
    this.store.run("INSERT INTO connections (id, host, program, last_request_at) VALUES (?,?,?,?)", id, host, program, this.now());
  }

  closeConnection(id: string): void {
    this.store.run("DELETE FROM connections WHERE id = ?", id);
    this.streams.delete(id);
  }

  touchConnection(id: string): void {
    this.store.run("UPDATE connections SET last_request_at = ? WHERE id = ?", this.now(), id);
  }

  streamOpened(id: string): void {
    const stream = this.streams.get(id) ?? { open: 0, closedAt: null };
    this.streams.set(id, { open: stream.open + 1, closedAt: null });
    this.onChange();
  }

  streamClosed(id: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    stream.open -= 1;
    if (stream.open <= 0) stream.closedAt = this.now();
    this.onChange();
  }

  kandevPolled(host: string): void {
    this.kandevSeen.set(host, this.now());
  }

  /** The program session a connection speaks for; a made-up one until the program names it. */
  sessionOf(connection: ConnectionRow): string {
    return connection.session_id ?? `conn:${connection.id}`;
  }

  /** Records which program session a connection belongs to and moves an agent entered before that. */
  bindConnection(connectionId: string, sessionId: string): void {
    const connection = this.connection(connectionId);
    if (!connection || connection.session_id === sessionId) return;
    const provisional = connection.session_id ? undefined : this.bySession(connection.host, `conn:${connectionId}`);
    if (provisional && !this.bySession(connection.host, sessionId)) {
      this.linkSession(connection.host, sessionId, connection.program, provisional.id);
    }
    this.store.run("UPDATE connections SET session_id = ? WHERE id = ?", sessionId, connectionId);
  }

  linkSession(host: string, sessionId: string, program: string, agentId: string): void {
    this.store.run(
      `INSERT INTO sessions (host, session_id, program, agent_id, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT (host, session_id) DO UPDATE SET agent_id = excluded.agent_id, updated_at = excluded.updated_at`,
      host, sessionId, program, agentId, this.now());
    // The program may have reported turns before the agent entered a room.
    this.store.run(
      `UPDATE agents SET hook_seen = 1, model = COALESCE((SELECT model FROM sessions WHERE host = ? AND session_id = ?), model)
       WHERE id = ? AND EXISTS (SELECT 1 FROM sessions WHERE host = ? AND session_id = ? AND hook_seen_at IS NOT NULL)`,
      host, sessionId, agentId, host, sessionId);
  }

  // ---- signals ----

  /** A room tool call proves that a turn is running. */
  touch(agent: AgentRow): AgentRow {
    const now = this.now();
    this.store.run(
      `UPDATE agents SET state = 'active', confirmed = 1, retire_at = NULL, retired_at = NULL, in_room = 1,
       last_signal_at = ?, last_seen_at = ?, detail = CASE WHEN state = 'active' THEN detail ELSE NULL END WHERE id = ?`,
      now, now, agent.id);
    this.changed(agent);
    return this.byId(agent.id)!;
  }

  /** Applies a turn signal. Repeated, late and out-of-order signals change nothing. */
  /** Returns the agent, or undefined when it has none or the event is a repeat. */
  turnEvent(host: string, event: TurnEvent): AgentRow | undefined {
    const now = this.now();
    if (event.event_id && this.store.run("INSERT OR IGNORE INTO turn_events (event_id, seen_at) VALUES (?,?)", `${host}:${event.event_id}`, now) === 0) return undefined;
    this.store.run(
      `INSERT INTO sessions (host, session_id, program, hook_seen_at, model, updated_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT (host, session_id) DO UPDATE SET hook_seen_at = excluded.hook_seen_at,
         model = COALESCE(excluded.model, model), updated_at = excluded.updated_at`,
      host, event.program_session_id, event.program, now, event.model ?? null, now);
    const agent = this.bySession(host, event.program_session_id);
    if (!agent) return undefined;
    this.store.run("UPDATE agents SET hook_seen = 1, model = COALESCE(?, model), last_seen_at = ? WHERE id = ?", event.model ?? null, now, agent.id);
    const parsed = event.at ? Date.parse(event.at) : NaN;
    const at = Number.isNaN(parsed) ? now : Math.min(parsed, now);
    if (event.event === "step") {
      this.store.run("UPDATE agents SET last_signal_at = ? WHERE id = ? AND state = 'active'", now, agent.id);
      return this.byId(agent.id);
    }
    if (event.event === "turn_started") {
      this.store.run(
        `UPDATE agents SET state = 'active', confirmed = 1, detail = CASE WHEN state = 'active' THEN detail ELSE NULL END,
         current_turn_id = COALESCE(?, CASE WHEN state = 'active' THEN current_turn_id END), turn_started_at = ?,
         last_signal_at = ?, retire_at = NULL, retired_at = NULL WHERE id = ?`,
        event.turn_id ?? null, at, now, agent.id);
    } else {
      this.endTurn(agent, event, at);
    }
    this.changed(agent);
    return this.byId(agent.id);
  }

  private endTurn(agent: AgentRow, event: TurnEvent, at: number): void {
    if (agent.state !== "active") return;
    if (event.turn_id && agent.current_turn_id && event.turn_id !== agent.current_turn_id) return;
    if (!event.turn_id && agent.turn_started_at !== null && agent.turn_started_at > at) return;
    const detail = (event.background_tasks ?? 0) > 0 ? "waiting" : agent.detail === "blocked" ? "blocked" : null;
    this.store.run(
      `UPDATE agents SET state = 'idle', confirmed = 1, detail = ?, current_turn_id = NULL, last_signal_at = ?, retire_at = ? WHERE id = ?`,
      detail, this.now(), at + this.countdown(this.byId(agent.id)!), agent.id);
  }

  countdown(agent: AgentRow): number {
    const model = (agent.model ?? agent.program).toLowerCase();
    if (model.includes("claude") && this.rules.claude_metered_hosts.includes(agent.host)) {
      return this.rules.claude_metered_minutes * MINUTE;
    }
    const rule = this.rules.rules.find((r) => new RegExp(r.match).test(model));
    return (rule?.minutes ?? this.rules.default_minutes) * MINUTE;
  }

  // ---- time ----

  async sweep(): Promise<void> {
    const now = this.now();
    for (const agent of this.store.all<AgentRow>("SELECT * FROM agents WHERE state = 'active' AND kind = 'agent'")) {
      const dropped = this.droppedAt(agent);
      if (dropped !== null && dropped >= agent.last_signal_at && now - dropped >= RECONNECT_GRACE) {
        this.unconfirmed(agent, agent.last_signal_at + this.countdown(agent));
      } else if (now - agent.last_signal_at >= SILENCE_LIMIT) {
        this.unconfirmed(agent, now + this.countdown(agent));
      }
    }
    // Signals missed while the gateway was down get a minute to arrive first.
    if (now - this.startedAt < RESTART_GRACE) return;
    for (const { id } of this.store.all<{ id: string }>("SELECT id FROM agents WHERE state = 'idle' AND kind = 'agent' AND retire_at <= ?", now)) {
      await this.locks.run(id, () => {
        const agent = this.byId(id)!;
        // Without a confirmed end, a connected program may still be in a long turn.
        if (!agent.confirmed && this.online(agent)) return;
        const changed = this.store.run(
          "UPDATE agents SET state = 'retired', retired_at = ?, retire_at = NULL, detail = NULL WHERE id = ? AND state = 'idle' AND retire_at <= ?",
          this.now(), id, this.now());
        if (changed) this.onChange();
      });
    }
  }

  private unconfirmed(agent: AgentRow, retireAt: number): void {
    this.store.run("UPDATE agents SET state = 'idle', confirmed = 0, retire_at = ? WHERE id = ? AND state = 'active'", retireAt, agent.id);
    this.changed(agent);
  }

  /** When the agent's last event stream closed; null while one is open or none ever was. */
  private droppedAt(agent: AgentRow): number | null {
    let latest: number | null = null;
    for (const { id } of this.connectionsOf(agent)) {
      const stream = this.streams.get(id);
      if (!stream) continue;
      if (stream.open > 0) return null;
      latest = Math.max(latest ?? 0, stream.closedAt ?? 0);
    }
    return latest;
  }

  private connectionsOf(agent: AgentRow): { id: string; last_request_at: number }[] {
    return this.store.all(
      `SELECT c.id, c.last_request_at FROM connections c JOIN sessions s
       ON s.host = c.host AND s.session_id = COALESCE(c.session_id, 'conn:' || c.id) WHERE s.agent_id = ?`, agent.id);
  }

  online(agent: AgentRow): boolean {
    const now = this.now();
    if (agent.kind === "human") return now - agent.last_seen_at < ONLINE_AFTER_REQUEST;
    if (agent.via_kandev && now - (this.kandevSeen.get(agent.host) ?? 0) < KANDEV_POLL_LIMIT) return true;
    if (now - agent.last_seen_at < ONLINE_AFTER_REQUEST) return true;
    return this.connectionsOf(agent).some((c) => (this.streams.get(c.id)?.open ?? 0) > 0 || now - c.last_request_at < ONLINE_AFTER_REQUEST);
  }

  presence(agent: AgentRow): Presence {
    const { title } = readProfile(agent.profile_json);
    return {
      name: agent.name, display_name: agent.display_name ?? agent.name, ...(title ? { title } : {}), id: agent.id, host: agent.host, program: agent.program,
      online: agent.state !== "retired" && this.online(agent), state: agent.state,
      ...(agent.detail ? { detail: agent.detail } : {}), confirmed: agent.confirmed === 1,
      working_on: agent.working_on ?? "", areas: JSON.parse(agent.areas_json) as string[],
      branch: agent.branch ?? "", checkout: agent.checkout ?? "", ...(agent.task ? { task: agent.task } : {}),
      last_signal_at: new Date(agent.last_signal_at).toISOString(),
      origin: agent.via_kandev ? "kandev" as const : "standalone" as const, ...(agent.model ? { model: agent.model } : {}),
      ...(agent.kind === "agent" && !agent.hook_seen ? { idle_detection: "not working" as const } : {}),
    };
  }

  /** Compares with the row from before the write and reports what the change means to others. */
  private changed(before: AgentRow): void {
    const after = this.byId(before.id)!;
    if (before.state === "retired" && after.state === "active") this.onReturn(after, before.retired_at ?? after.last_signal_at);
    if (before.state === "active" && after.state === "idle") this.onIdle(after);
    this.onChange();
  }
}
