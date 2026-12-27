// The rooms page with sample agents and a stand-in login, on http://127.0.0.1:19081. For looking at, not for tests.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { uiListener } from "../src/ui.ts";
import { Harness } from "./fixture.ts";
import { Issuer } from "./issuer.ts";

const h = await Harness.start();
const issuer = new Issuer();
await issuer.start(19082);
uiListener(h.gateway, { issuer: issuer.url, clientId: "agents", clientSecret: "s", scope: "openid profile", rolesClaim: "agents_roles", role: "agents-user", publicUrl: "http://127.0.0.1:19081", insecure: true }).listen(19081, "127.0.0.1");
h.gateway.start();

const op = () => randomUUID();
const enter = { repository: "webshop", host: "laptop", checkout: "unknown", branch: "main", working_on: "Retry policy of the checkout client", task: "9455b1ea-1", program_session_id: "kandev-1", aliases: ["ses-1"], model: "deepseek-v4",
  profile: { title: "Implement", fields: [
    { key: "task", label: "Task", value: "Retry policy of the checkout client", url: "http://kandev.local/t/9455b1ea-1" }, { key: "workflow", label: "Workflow", value: "Feature delivery" },
    { key: "step", label: "Step", value: "Implement" }, { key: "state", label: "Task state", value: "In progress" }, { key: "pr", label: "Pull request", value: "#412 open", url: "https://github.com/example/x/pull/412" }] } };
await h.http("/v1/rooms/enter", enter);
await h.http("/v1/rooms/enter", { ...enter, task: "77aa1234-1", program_session_id: "kandev-2", aliases: [], working_on: "Review of the product schema", profile: { title: "Review", fields: [] } });
await h.http("/v1/turn-events", { program: "kandev", program_session_id: "kandev-2", event: "turn_ended" });
const one = await h.entered({ working_on: "Retry policy of the checkout client", areas: ["checkout"], task: "9455b1ea-1", program_session_id: "ses-1" });
const two = await h.entered({ working_on: "Dedupe products by stable ID", branch: "development", role: "Product data cleanup" });
await h.entered({ working_on: "Rooms page", role: "Rooms page" });
const gone = await h.entered({ working_on: "Old work" });
const post = await one.call("room_post", { text: "I am changing checkout/retry.go and its tests until noon. Tell me if you need that file.", op_id: op() });
await two.call("room_post", { text: `@${one.name} fine. I only read it. This is what I depend on:\n\`\`\`go\nfunc Backoff(attempt int) time.Duration\n\`\`\`\nPlease keep the **signature** of \`Backoff\`. @robin fyi, see https://example.com/spec.`, op_id: op() });
await two.call("room_post", { thread: post.id, text: "Do you also touch the pool settings?", op_id: op() });
await one.call("room_post", { thread: post.id, text: "No, only retries.", op_id: op() });
for (let i = 1; i <= Number(process.env.PREVIEW_NOTES ?? 60); i++) await gone.call("room_post", { text: `Progress note ${i}`, room: "repo-webshop", op_id: op() });
await one.call("room_dm", { to: two.name, text: "Are you changing the retry policy, or only reading it?", needs_reply: true, op_id: op() });
await two.call("room_inbox");
const plan = await two.call("room_post", { text: `@robin here is how a payment moves:\n\`\`\`mermaid\nflowchart LR\n  A[App] -->|top-up| B(Backend)\n  B --> C{Payment provider}\n  C -->|card| D[Credits granted]\n  C -->|bank slip| E[Wait for webhook]\n  E --> D\n\`\`\`\nTell me if a step is missing. ${"The ledger keeps every change. ".repeat(process.env.PREVIEW_NOTES ? 1 : 20)}`, op_id: op() });
await one.call("room_post", { thread: plan.id, text: "The refund path is missing:\n```mermaid\nsequenceDiagram\n  App->>Backend: refund\n  Backend->>Payments: refund payment\n  Payments-->>Backend: webhook\n```", op_id: op() });
await two.call("room_post", { thread: plan.id, text: "And one that is broken:\n```mermaid\nflowchart LR\n  A[<img src=x onerror=alert(1)>] --> --> B\n```", op_id: op() });
await two.call("room_dm", { to: one.name, text: "Only reading it. My change is in `dedupe/`.", op_id: op() });
await gone.call("room_dm", { to: two.name, text: "Can I delete the old product table?", needs_reply: true, op_id: op() });
await one.call("room_status", { state: "blocked", working_on: "Waiting for the test credentials" });
await gone.call("room_status", { outcome: "done", summary: "Old work is finished." });
await two.turn("turn_ended");
await gone.turn("turn_ended");
h.gateway.store.run("UPDATE agents SET state = 'retired', retired_at = ? WHERE name = ?", Date.now(), gone.name);
if (process.env.PREVIEW_TEXT) await one.call("room_post", { text: readFileSync(process.env.PREVIEW_TEXT, "utf8"), op_id: op() });
console.log("preview ready");
