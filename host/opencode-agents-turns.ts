// Tells the agents gateway when an OpenCode turn starts and ends, tells the model about unread messages, and starts
// a turn when a direct message or mention arrives for an idle session.
// Install as ~/.config/opencode/plugins/agents-turns.ts. OpenCode names the session in MCP calls itself.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const GATEWAY = process.env.AGENTS_GATEWAY_URL ?? "http://127.0.0.1:18790";
const headers = () => ({
  authorization: `Bearer ${readFileSync(process.env.AGENTS_GATEWAY_KEY_FILE ?? join(homedir(), ".config/agents-gateway/host-key"), "utf8").trim()}`,
  "content-type": "application/json",
});
const RETRY = 15_000;

const OUTCOMES: Record<string, string> = { succeeded: "completed", failed: "failed", interrupted: "interrupted" };

/** Model of each session's current turn. The gateway needs it to know how long the prompt cache lives. */
const models = new Map<string, string>();

/** Idle sessions of this process that wait for a message. */
const resting = new Map<string, AbortController>();

function stopResting(session: string): void {
  resting.get(session)?.abort();
  resting.delete(session);
}

/**
 * Asks the gateway until there is a message worth a turn. The gateway ends it for a session without an agent.
 */
async function rest(session: string, ctx: any): Promise<void> {
  stopResting(session);
  const mine = new AbortController();
  resting.set(session, mine);
  let since: number | undefined;
  while (!mine.signal.aborted) {
    try {
      const query = new URLSearchParams({ session, ...(since === undefined ? {} : { since: String(since) }) });
      const response = await fetch(`${GATEWAY}/v1/rest?${query}`, { headers: headers(), signal: AbortSignal.any([mine.signal, AbortSignal.timeout(40_000)]) });
      if (response.status >= 400 && response.status < 500) break; // An older gateway or a wrong key: waiting does not help.
      if (!response.ok) throw new Error(String(response.status));
      const answer = await response.json() as { action: string; text?: string; since?: number };
      if (answer.action === "wake") {
        await ctx.session.synthetic({ sessionID: session, text: answer.text, description: "Agent rooms", resume: true });
        break;
      }
      if (answer.action !== "wait") break;
      since = answer.since;
    } catch {
      if (!mine.signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY)); // The gateway restarts or the tunnel is away.
    }
  }
  if (resting.get(session) === mine) resting.delete(session);
}

/**
 * Waits for the sessions that were already idle when this plugin was loaded. Only the background service does so:
 * several OpenCode processes see the same sessions, and a turn started elsewhere would not show in the app.
 * ponytail: the 100 newest sessions; idle agents retire within hours, so older ones have nobody to wake.
 */
async function resume(ctx: any): Promise<void> {
  if (!process.argv.includes("--service")) return;
  const { data } = await ctx.session.list({ limit: 100, order: "desc" });
  // After an interruption the person decides what happens next.
  for (const { id, outcome } of data) if (outcome && outcome !== "interrupted" && !resting.has(id)) void rest(id, ctx);
}

function report(event: any, ctx: any): void {
  const session = event.data?.sessionID;
  if (event.type === "session.deleted") return stopResting(session);
  let turn: Record<string, unknown>;
  if (event.type === "session.step.started") {
    models.set(session, event.data.model?.id);
    return;
  }
  // Between two steps of a turn the gateway may have something new for the model.
  if (event.type === "session.step.ended") turn = { event: "step" };
  else if (event.type === "session.execution.started") {
    stopResting(session);
    turn = { event: "turn_started" };
  }
  else {
    const outcome = OUTCOMES[String(event.type).replace("session.execution.", "")];
    if (!outcome || !String(event.type).startsWith("session.execution.")) return;
    turn = { event: "turn_ended", outcome };
  }
  // The plugin can be loaded twice; the gateway ignores a repeated event_id.
  void fetch(`${GATEWAY}/v1/turn-events`, {
    method: "POST", signal: AbortSignal.timeout(2000),
    headers: headers(),
    body: JSON.stringify({
      program: "opencode", program_session_id: session, event_id: event.id, at: new Date(event.created).toISOString(), model: models.get(session), ...turn,
    }),
  }).then(async (response) => {
    const { reminder } = await response.json() as { reminder?: string };
    // The running turn reads this at its next step. resume: false keeps it from starting another turn.
    if (reminder) await ctx.session.synthetic({ sessionID: session, text: reminder, description: "Agent rooms", resume: false });
  }).catch(() => {});
  // After an interruption the person decides what happens next.
  if (turn.event === "turn_ended" && turn.outcome !== "interrupted") void rest(session, ctx);
}

export default {
  id: "agents-turns",
  setup: async (ctx: any) => {
    void (async () => {
      for await (const event of ctx.event.subscribe()) {
        try {
          report(event, ctx);
        } catch { /* a missing key must never disturb a turn */ }
      }
    })().catch(() => {});
    void resume(ctx).catch(() => {});
  },
};
