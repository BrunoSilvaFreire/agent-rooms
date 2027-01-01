// SQLite schema and connection for the gateway. One writer: the Deployment runs a single replica.
// Sender state, inboxes and countdowns live here because Relaycast expires unread deliveries after
// one hour, and some agents stay idle for a day.
// @doc-scout 2027-01-01 agent=opencode/deepseek-v4.1-flash session=opencode:ses_d2c8b4f1affejIJZIJ78xEJsxD issue=BrunoSilvaFreire/agent-rooms#1 task=kandev:21e38805-810b-43ab-81f8-0693d03a3359
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hosts (name TEXT PRIMARY KEY, key_sha256 TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, skeleton TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent','human')),
  host TEXT NOT NULL, program TEXT NOT NULL, relay_token_enc TEXT NOT NULL,
  repository TEXT, room TEXT, task TEXT, checkout TEXT, branch TEXT, working_on TEXT,
  areas_json TEXT NOT NULL DEFAULT '[]', dirty_files INTEGER,
  state TEXT NOT NULL CHECK (state IN ('active','idle','retired')),
  confirmed INTEGER NOT NULL DEFAULT 1, detail TEXT, model TEXT, current_turn_id TEXT,
  turn_started_at INTEGER, last_signal_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  retire_at INTEGER, retired_at INTEGER, hook_seen INTEGER NOT NULL DEFAULT 0,
  in_room INTEGER NOT NULL DEFAULT 1, via_kandev INTEGER NOT NULL DEFAULT 0,
  empty_waits INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
-- One program session names one agent. A Kandev agent has two: Kandev's own and its program's.
CREATE TABLE IF NOT EXISTS sessions (
  host TEXT NOT NULL, session_id TEXT NOT NULL, program TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id), hook_seen_at INTEGER, model TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (host, session_id));
-- MCP connections outlive a gateway restart, so clients do not have to initialize again.
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY, host TEXT NOT NULL, program TEXT NOT NULL, session_id TEXT,
  last_request_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS turn_events (event_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS members (
  agent_id TEXT NOT NULL REFERENCES agents(id), room TEXT NOT NULL, PRIMARY KEY (agent_id, room));
CREATE TABLE IF NOT EXISTS task_threads (
  task TEXT PRIMARY KEY, room TEXT NOT NULL, message_id TEXT NOT NULL, title TEXT NOT NULL);
-- Keeps the text of every message for good: the Activity view and direct messages on the page read it here. Never clean it up.
CREATE TABLE IF NOT EXISTS outbox (
  agent_id TEXT NOT NULL REFERENCES agents(id), op_id TEXT NOT NULL, body_sha256 TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('post','reply','dm')), target TEXT NOT NULL,
  text TEXT NOT NULL, needs_reply INTEGER NOT NULL, reply_to TEXT,
  state TEXT NOT NULL CHECK (state IN ('sending','sent','unknown')),
  message_id TEXT, result_json TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (agent_id, op_id));
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, room TEXT, thread TEXT, sender_id TEXT NOT NULL, recipient_id TEXT,
  at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread);
CREATE INDEX IF NOT EXISTS messages_room ON messages(room, at);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dm','mention','thread_reply','post','join','notice')),
  payload_json TEXT NOT NULL, needs_reply INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  first_shown_at INTEGER, acked_at INTEGER, UNIQUE (agent_id, message_id));
CREATE INDEX IF NOT EXISTS deliveries_open ON deliveries(agent_id) WHERE acked_at IS NULL;
CREATE TABLE IF NOT EXISTS reply_requests (
  message_id TEXT NOT NULL, sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
  due_at INTEGER NOT NULL, answered_at INTEGER, notified_at INTEGER,
  PRIMARY KEY (message_id, recipient_id));
CREATE TABLE IF NOT EXISTS notification_settings (
  agent_id TEXT NOT NULL REFERENCES agents(id), target TEXT NOT NULL, level TEXT NOT NULL,
  snooze_until INTEGER, PRIMARY KEY (agent_id, target));
-- People who logged in on the rooms page, their browser sessions and how far they have read.
CREATE TABLE IF NOT EXISTS people (subject TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id));
CREATE TABLE IF NOT EXISTS ui_sessions (
  id_sha256 TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS read_marks (
  agent_id TEXT NOT NULL REFERENCES agents(id), target TEXT NOT NULL, message_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, target));
CREATE TABLE IF NOT EXISTS wakeups (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id),
  message_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('dm','mention','thread_reply')),
  created_at INTEGER NOT NULL, result TEXT, UNIQUE (agent_id, message_id));
-- What agents did apart from writing, for the Activity view. Leaving, finishing and returning post a message instead.
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, agent_id TEXT NOT NULL REFERENCES agents(id),
  kind TEXT NOT NULL CHECK (kind IN ('entered','work','blocked','unblocked','retired')), room TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
`;

// A trigger sees every write to an agent, so no code path can forget to record one. It uses only what SQLite has
// built in: an older release that opens this database after a rollback has to be able to run it too.
// Turns starting and ending are left out, because they would bury the rest.
const EVENTS = `
DROP TRIGGER IF EXISTS agent_events;
CREATE TRIGGER agent_events AFTER UPDATE ON agents WHEN NEW.kind = 'agent' AND NEW.merged_into IS NULL BEGIN
  INSERT INTO events (at, agent_id, kind, room, detail) SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER), NEW.id, 'entered', NEW.room, NEW.working_on
    WHERE NEW.in_room = 1 AND NEW.room IS NOT NULL AND (OLD.in_room = 0 OR OLD.room IS NOT NEW.room);
  INSERT INTO events (at, agent_id, kind, room, detail) SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER), NEW.id, 'work', NEW.room, NEW.working_on
    WHERE NEW.in_room = 1 AND OLD.in_room = 1 AND OLD.room IS NEW.room AND OLD.working_on IS NOT NEW.working_on;
  INSERT INTO events (at, agent_id, kind, room, detail) SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER), NEW.id, 'blocked', NEW.room, NEW.working_on
    WHERE OLD.detail IS NOT 'blocked' AND NEW.detail IS 'blocked';
  INSERT INTO events (at, agent_id, kind, room) SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER), NEW.id, 'unblocked', NEW.room
    WHERE OLD.detail IS 'blocked' AND NEW.detail IS NOT 'blocked' AND NEW.state <> 'retired';
  INSERT INTO events (at, agent_id, kind, room) SELECT NEW.retired_at, NEW.id, 'retired', NEW.room
    WHERE OLD.state <> 'retired' AND NEW.state = 'retired' AND NEW.retired_at IS NOT NULL;
END;
`;

// What is known about agents from before events were recorded: when each first came and when it last retired.
// The first room is known only for an agent that never was in another repository. Fills an empty table only.
const EARLIER_EVENTS = `
INSERT INTO events (at, agent_id, kind, room)
SELECT at, id, kind, room FROM (
  SELECT created_at AS at, id, 'entered' AS kind,
    CASE WHEN (SELECT count(*) FROM members m WHERE m.agent_id = agents.id AND m.room LIKE 'repo-%-' || agents.host) = 1 THEN room END AS room
  FROM agents WHERE kind = 'agent' AND merged_into IS NULL AND room IS NOT NULL
  UNION ALL SELECT retired_at, id, 'retired', room FROM agents WHERE kind = 'agent' AND merged_into IS NULL AND state = 'retired' AND retired_at IS NOT NULL)
WHERE NOT EXISTS (SELECT 1 FROM events) ORDER BY at;
`;

export interface AgentRow {
  id: string; name: string; skeleton: string; kind: "agent" | "human"; host: string; program: string;
  relay_token_enc: string; repository: string | null; room: string | null; task: string | null;
  checkout: string | null; branch: string | null; working_on: string | null; areas_json: string;
  dirty_files: number | null; state: "active" | "idle" | "retired"; confirmed: number;
  detail: "waiting" | "blocked" | null; model: string | null; current_turn_id: string | null;
  turn_started_at: number | null; last_signal_at: number; last_seen_at: number;
  retire_at: number | null; retired_at: number | null; hook_seen: number; in_room: number;
  via_kandev: number; empty_waits: number; created_at: number;
  /** What people call it. The alias is this name as a handle; agents from before 0.3 also keep their old one in name. */
  /** Set when this entry turned out to be another agent. That agent answers to this name too. */
  merged_into: string | null;
  display_name: string | null; alias: string | null; profile_json: string;
  /** Profile this session entered with; the task-wide update restores it once another session of the task enters. */
  entry_profile_json: string | null;
}

export interface DeliveryRow {
  id: string; agent_id: string; message_id: string;
  kind: "dm" | "mention" | "thread_reply" | "post" | "join" | "notice";
  payload_json: string; needs_reply: number; created_at: number;
  first_shown_at: number | null; acked_at: number | null;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000;");
    this.db.exec(SCHEMA);
    this.addColumn("agents", "display_name", "TEXT");
    this.addColumn("agents", "alias", "TEXT");
    this.addColumn("agents", "merged_into", "TEXT");
    this.addColumn("agents", "profile_json", "TEXT NOT NULL DEFAULT '{}'");
    this.addColumn("agents", "entry_profile_json", "TEXT");
    this.addColumn("deliveries", "announced_at", "INTEGER");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS agents_alias ON agents(alias) WHERE alias IS NOT NULL");
    this.db.exec(EARLIER_EVENTS);
    this.db.exec(EVENTS);
  }

  /** Databases from before a release lack its columns. */
  private addColumn(table: string, column: string, type: string): void {
    if (!this.all<{ name: string }>(`PRAGMA table_info(${table})`).some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  /** Takes values for ?, or one object for names like :id. */
  all<T>(sql: string, ...args: SQLInputValue[] | [Record<string, SQLInputValue>]): T[] {
    return this.db.prepare(sql).all(...args as SQLInputValue[]) as T[];
  }

  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  /** Runs a write and returns the number of changed rows. */
  run(sql: string, ...args: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  /** Synchronous only: nothing may await between BEGIN and COMMIT. */
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
