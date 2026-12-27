// The refusals an agent can receive. Codes and texts are part of the plan's API; do not reword them.
export class GatewayError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, status: number, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }

  body(): Record<string, unknown> {
    return { error: this.code, message: this.message, ...this.details };
  }
}

export const RETIRED_TEXT = "this agent has been retired and can't receive messages";

export const unauthorized = () => new GatewayError("unauthorized", "unknown host key", 401);
export const hostMismatch = (host: string) =>
  new GatewayError("host_mismatch", `this key belongs to host ${host}`, 403);
export const notEntered = () => new GatewayError("not_entered", "call room_enter first", 409);
export const agentNotFound = (name: string) =>
  new GatewayError("agent_not_found", `no agent named ${name}`, 404);
export const notFound = (code: string, message: string) => new GatewayError(code, message, 404);
export const nameUnavailable = () =>
  new GatewayError("name_unavailable", "that name is taken or too similar to an existing one", 409);
export const opIdReused = () =>
  new GatewayError("op_id_reused", "op_id was already used for a different message", 409);
export const relayOffline = () =>
  new GatewayError("relay_offline", "chat is unavailable; continue your work", 503);
/** A fault of the gateway itself. Not relay_offline, which would send people looking for an outage. */
export const internalError = () =>
  new GatewayError("internal_error", "the rooms could not handle this request; continue your work and mention it in your report", 500);
export const badInput = (message: string) => new GatewayError("invalid_input", message, 400);
