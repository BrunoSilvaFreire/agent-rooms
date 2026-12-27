// Login for the rooms page, then a session cookie. Either one password for one person, or OpenID Connect
// (code flow with PKCE) for several. The gateway does this itself and never trusts an identity header from a proxy.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as oidc from "openid-client";
import { sha256 } from "./config.ts";
import { GatewayError, nameUnavailable } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import type { AgentRow } from "./store.ts";

export interface OidcConfig {
  issuer: string; clientId: string; clientSecret: string; scope: string;
  /** The ID token must have a list with this name that contains the role. */
  rolesClaim: string; role: string;
  /** Allows an issuer on plain HTTP. Tests only. */
  insecure?: boolean;
}

export type LoginConfig = (OidcConfig | { password: string; name: string }) & {
  /** Address the browser uses, without a slash at the end. */
  publicUrl: string;
};

/** A role taken away at the login provider works until then at most. */
const SESSION = 8 * 3_600_000;
const LOGIN_TIME = 10 * 60;
/** Wrong passwords a minute, from everyone together. */
const GUESSES = 10;

export class Login {
  private readonly gateway: Gateway;
  private readonly config: LoginConfig;
  private readonly now: () => number;
  private discovered: Promise<oidc.Configuration> | undefined;
  private wrong: number[] = [];

  constructor(gateway: Gateway, config: LoginConfig, now: () => number) {
    this.gateway = gateway;
    this.config = config;
    this.now = now;
  }

  get origin(): string { return new URL(this.config.publicUrl).origin; }

  get usesPassword(): boolean { return "password" in this.config; }

  private get oidc(): OidcConfig {
    if ("password" in this.config) throw new GatewayError("not_found", "no such page", 404);
    return this.config;
  }

  /** The login provider may be away when the gateway starts, so its settings are read at the first login. */
  private provider(): Promise<oidc.Configuration> {
    this.discovered ??= oidc.discovery(new URL(this.oidc.issuer), this.oidc.clientId, undefined,
      oidc.ClientSecretPost(this.oidc.clientSecret), this.oidc.insecure ? { execute: [oidc.allowInsecureRequests] } : undefined)
      .catch((error: unknown) => {
        this.discovered = undefined;
        console.error("the login provider is unreachable:", (error as Error).message);
        throw new GatewayError("login_unavailable", "the login service is unavailable; try again in a minute", 503);
      });
    return this.discovered;
  }

  // ---- cookies ----

  /** Not every browser accepts Secure cookies from http://localhost. */
  private get plain(): boolean { return this.config.publicUrl.startsWith("http:"); }

  private cookie(name: string, value: string, seconds: number): string {
    // The __Host- prefix keeps another site under the same domain from setting this cookie.
    return this.plain
      ? `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}`
      : `__Host-${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
  }

  private read(req: IncomingMessage, name: string): string | undefined {
    const wanted = `${this.plain ? "" : "__Host-"}${name}=`;
    return req.headers.cookie?.split("; ").find((part) => part.startsWith(wanted))?.slice(wanted.length);
  }

  // ---- flow ----

  /** The person behind a request, or undefined without a valid session. */
  person(req: IncomingMessage): AgentRow | undefined {
    const token = this.read(req, "agents_session");
    if (!token) return undefined;
    const row = this.gateway.store.get<{ agent_id: string }>(
      "SELECT agent_id FROM ui_sessions WHERE id_sha256 = ? AND expires_at > ?", sha256(token), this.now());
    return row && this.gateway.agents.byId(row.agent_id);
  }

  async begin(res: ServerResponse): Promise<void> {
    const provider = await this.provider();
    const [verifier, state, nonce] = [oidc.randomPKCECodeVerifier(), oidc.randomState(), oidc.randomNonce()];
    const target = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: `${this.config.publicUrl}/oauth2/callback`, scope: this.oidc.scope, state, nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
    });
    res.writeHead(302, { location: target.href, "set-cookie": this.cookie("agents_login", [verifier, state, nonce].join("."), LOGIN_TIME), "cache-control": "no-store" });
    res.end();
  }

  async finish(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const [verifier, state, nonce] = (this.read(req, "agents_login") ?? "").split(".");
    if (!verifier || !state || !nonce) return this.begin(res);
    const provider = await this.provider();
    let claims: oidc.IDToken;
    try {
      const tokens = await oidc.authorizationCodeGrant(provider, new URL(url.pathname + url.search, this.config.publicUrl), {
        pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true,
      });
      claims = tokens.claims()!;
    } catch (error) {
      console.error("login refused:", (error as Error).message);
      throw new GatewayError("login_failed", "the login did not succeed; open the page again", 401);
    }
    const roles = claims[this.oidc.rolesClaim];
    if (!Array.isArray(roles) || !roles.includes(this.oidc.role)) {
      throw new GatewayError("forbidden", `your account does not have the role ${this.oidc.role}`, 403);
    }
    const person = await this.enroll(`${claims.iss} ${claims.sub}`, String(claims.preferred_username ?? ""));
    const display = typeof claims.name === "string" ? claims.name.trim().slice(0, 60) : "";
    if (display) this.gateway.store.run("UPDATE agents SET display_name = ? WHERE id = ?", display, person.id);
    this.open(res, person);
  }

  /** Checks the password from the form of login.html. */
  async enter(req: IncomingMessage, res: ServerResponse, given: string): Promise<void> {
    this.open(res, await this.check(req, given));
  }

  private async check(req: IncomingMessage, given: string): Promise<AgentRow> {
    if (!("password" in this.config)) throw new GatewayError("not_found", "no such page", 404);
    if (req.headers.origin !== this.origin) throw new GatewayError("forbidden", `open this page at ${this.config.publicUrl}`, 403);
    this.wrong = this.wrong.filter((at) => at > this.now() - 60_000);
    if (this.wrong.length >= GUESSES) throw new GatewayError("too_many_attempts", "too many wrong passwords; wait a minute", 429);
    if (!timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(this.config.password)))) {
      this.wrong.push(this.now());
      throw new GatewayError("login_failed", "wrong password", 401);
    }
    return this.enroll("password", this.config.name);
  }

  private open(res: ServerResponse, person: AgentRow): void {
    const token = randomBytes(32).toString("base64url");
    this.gateway.store.run("DELETE FROM ui_sessions WHERE expires_at <= ?", this.now());
    this.gateway.store.run("INSERT INTO ui_sessions (id_sha256, agent_id, expires_at) VALUES (?,?,?)", sha256(token), person.id, this.now() + SESSION);
    res.writeHead(302, {
      location: "/", "cache-control": "no-store",
      "set-cookie": [this.cookie("agents_session", token, SESSION / 1000), this.cookie("agents_login", "", 0)],
    });
    res.end();
  }

  /** Ends the session here and returns the address that ends it at the login provider, if it has one. */
  async end(req: IncomingMessage, res: ServerResponse): Promise<string> {
    this.gateway.store.run("DELETE FROM ui_sessions WHERE id_sha256 = ?", sha256(this.read(req, "agents_session") ?? ""));
    res.setHeader("set-cookie", this.cookie("agents_session", "", 0));
    if (this.usesPassword) return "/";
    const provider = await this.provider();
    if (!provider.serverMetadata().end_session_endpoint) return "/";
    return oidc.buildEndSessionUrl(provider, { post_logout_redirect_uri: `${this.config.publicUrl}/` }).href;
  }

  /** One account is one person in the rooms, also after its username changes. */
  private async enroll(subject: string, username: string): Promise<AgentRow> {
    const known = this.gateway.store.get<{ agent_id: string }>("SELECT agent_id FROM people WHERE subject = ?", subject);
    if (known) return this.gateway.agents.byId(known.agent_id)!;
    const base = username.toLowerCase().split("@")[0]!.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "person";
    for (const name of [base, `${base}-person`, `person-${randomBytes(3).toString("hex")}`]) {
      try {
        const person = await this.gateway.rooms.create(name, "human", "web", "browser");
        this.gateway.store.run("INSERT INTO people (subject, agent_id) VALUES (?,?)", subject, person.id);
        return person;
      } catch (error) {
        if (!(error instanceof GatewayError && error.code === "name_unavailable")) throw error;
      }
    }
    throw nameUnavailable();
  }
}
