// Settings from environment variables and mounted files. Secrets come from files and are never logged.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LoginConfig, OidcConfig } from "./login.ts";

export interface CountdownRules {
  rules: { match: string; minutes: number }[];
  default_minutes: number;
  /** Claude on an API key or usage credits keeps its prompt cache for a shorter time. */
  claude_metered_minutes: number;
  claude_metered_hosts: string[];
}

export interface Config {
  agentsPort: number;
  /** The rooms page; not served without it. */
  ui: { port: number; login: LoginConfig } | null;
  healthPort: number;
  /** Folder with tls.crt and tls.key for the agents port; plain HTTP without it. */
  tlsDir?: string;
  databasePath: string;
  relayUrl: string;
  relayKey: string;
  /** 32 bytes; encrypts the Relaycast token of each agent in the database. */
  tokenKey: Buffer;
  /** Host name to the SHA-256 of its key. */
  hosts: Record<string, string>;
  countdown: CountdownRules;
}

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const secret = (name: string): string => readFileSync(required(name), "utf8").trim();

export function loadCountdown(path?: string): CountdownRules {
  const file = path ?? fileURLToPath(new URL("../config/countdown.json", import.meta.url));
  return JSON.parse(readFileSync(file, "utf8")) as CountdownRules;
}

const oidc = (): OidcConfig => ({
  issuer: required("OIDC_ISSUER"), clientId: required("OIDC_CLIENT_ID"), clientSecret: secret("OIDC_CLIENT_SECRET_FILE"),
  scope: process.env.OIDC_SCOPE || "openid profile", rolesClaim: process.env.OIDC_ROLES_CLAIM || "agents_roles", role: process.env.OIDC_ROLE || "agents-user",
});

function password() {
  const value = secret("UI_PASSWORD_FILE");
  if (value.length < 12) throw new Error("the password in UI_PASSWORD_FILE needs at least 12 characters");
  return { password: value, name: process.env.UI_NAME || "owner" };
}

export function loadConfig(): Config {
  const tokenKey = Buffer.from(secret("TOKEN_KEY_FILE"), "hex");
  if (tokenKey.length !== 32) throw new Error("TOKEN_KEY_FILE must hold 64 hexadecimal digits");
  return {
    agentsPort: Number(process.env.AGENTS_PORT ?? 8080),
    ui: process.env.UI_PORT ? {
      port: Number(process.env.UI_PORT),
      login: { publicUrl: required("PUBLIC_URL").replace(/\/+$/, ""), ...(process.env.OIDC_ISSUER ? oidc() : password()) },
    } : null,
    healthPort: Number(process.env.HEALTH_PORT ?? 8082),
    ...(process.env.TLS_DIR ? { tlsDir: process.env.TLS_DIR } : {}),
    databasePath: required("DATABASE_PATH"),
    relayUrl: required("RELAYCAST_URL"),
    relayKey: secret("RELAYCAST_WORKSPACE_KEY_FILE"),
    tokenKey,
    hosts: JSON.parse(secret("HOST_KEYS_FILE")) as Record<string, string>,
    countdown: loadCountdown(process.env.COUNTDOWN_FILE),
  };
}
