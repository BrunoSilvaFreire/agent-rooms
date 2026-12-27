// A stand-in for a login provider: signs ID tokens for whatever person the test names.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Person { sub: string; preferred_username: string; agents_roles?: string[] }

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export class Issuer {
  person: Person = { sub: "u1", preferred_username: "robin", agents_roles: ["agents-user"] };
  /** Overrides claims of the next token. */
  tamper: Record<string, unknown> = {};
  url = "";
  private readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly codes = new Map<string, URLSearchParams>();
  readonly server: Server;

  constructor() {
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url!, this.url);
      const json = (body: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (url.pathname === "/.well-known/openid-configuration") {
        return json({
          issuer: this.url, authorization_endpoint: `${this.url}/auth`, token_endpoint: `${this.url}/token`, jwks_uri: `${this.url}/keys`,
          end_session_endpoint: `${this.url}/logout`, response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      if (url.pathname === "/keys") return json({ keys: [{ ...this.keys.publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }] });
      if (url.pathname === "/auth") {
        const code = randomBytes(8).toString("hex");
        this.codes.set(code, url.searchParams);
        res.writeHead(302, { location: `${url.searchParams.get("redirect_uri")}?code=${code}&state=${url.searchParams.get("state")}` });
        return void res.end();
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const asked = this.codes.get(form.get("code") ?? "");
      this.codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!asked || form.get("client_secret") !== "s" || challenge !== asked.get("code_challenge")) return json({ error: "invalid_grant" }, 400);
      const now = Math.floor(Date.now() / 1000);
      const body = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: this.url, aud: "agents", iat: now, exp: now + 60, nonce: asked.get("nonce"), ...this.person, ...this.tamper })}`;
      json({ access_token: "a", token_type: "Bearer", id_token: `${body}.${sign("sha256", Buffer.from(body), this.keys.privateKey).toString("base64url")}` });
    });
  }

  async start(port = 0): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
}
