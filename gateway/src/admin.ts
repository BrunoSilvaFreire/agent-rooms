// Commands for whoever runs the gateway: creates its secrets, and gives each machine a key.
// Uses the same settings as main.ts, so it runs inside the gateway's container.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { sha256 } from "./config.ts";
import { Store } from "./store.ts";

const USAGE = `node src/admin.ts setup               create missing secrets and the message workspace
node src/admin.ts add-host NAME       print a new key for a machine; replaces its old key
node src/admin.ts remove-host NAME    refuse a machine from now on
node src/admin.ts hosts               list the machines
node src/admin.ts password            print the password of the page`;

function path(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Never leaves half a file behind. */
function save(file: string, text: string): void {
  writeFileSync(`${file}.new`, text, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

const hosts = () => JSON.parse(readFileSync(path("HOST_KEYS_FILE"), "utf8")) as Record<string, string>;

/** Asks until Relaycast has started, for up to a minute. */
async function workspace(): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(`${path("RELAYCAST_URL")}/v1/workspaces`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "agent-rooms" }), signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      if (attempt === 30) throw new Error(`Relaycast does not answer: ${(error as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    const { data } = await response.json().catch(() => ({})) as { data?: Record<string, string> };
    const key = data?.api_key ?? data?.workspace_key;
    if (!key) throw new Error(`Relaycast created no workspace (status ${response.status})`);
    return key;
  }
}

async function setup(): Promise<void> {
  const missing = (name: string) => process.env[name] && !existsSync(path(name));
  if (missing("TOKEN_KEY_FILE")) save(path("TOKEN_KEY_FILE"), randomBytes(32).toString("hex"));
  if (missing("HOST_KEYS_FILE")) save(path("HOST_KEYS_FILE"), "{}");
  if (missing("UI_PASSWORD_FILE")) save(path("UI_PASSWORD_FILE"), randomBytes(18).toString("base64url"));
  if (missing("RELAYCAST_WORKSPACE_KEY_FILE")) save(path("RELAYCAST_WORKSPACE_KEY_FILE"), await workspace());
}

/** The file is read when the gateway starts. The running gateway looks into its database, so both change. */
function setHost(name: string | undefined, key?: string): void {
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) throw new Error("give the machine's name, as `hostname` prints it");
  const all = hosts();
  if (!key && !Object.hasOwn(all, name)) throw new Error(`no machine named ${name}`);
  delete all[name];
  if (key) all[name] = sha256(key);
  save(path("HOST_KEYS_FILE"), JSON.stringify(all, null, 2));
  const store = new Store(path("DATABASE_PATH"));
  store.tx(() => {
    store.run("DELETE FROM hosts WHERE name = ?", name);
    if (key) store.run("INSERT INTO hosts (name, key_sha256) VALUES (?,?)", name, sha256(key));
  });
  store.db.close();
}

const [command, name] = process.argv.slice(2);
try {
  if (command === "setup") await setup();
  else if (command === "add-host") {
    const key = randomBytes(32).toString("base64url");
    setHost(name, key);
    console.log(key);
  } else if (command === "remove-host") setHost(name);
  else if (command === "hosts") console.log(Object.keys(hosts()).join("\n") || "no machines yet");
  else if (command === "password") console.log(readFileSync(path("UI_PASSWORD_FILE"), "utf8").trim());
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
