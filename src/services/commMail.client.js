// HR-REC-INVITE — system emails from HR (interview invitations and
// confirmations) sent through Communication's tenant-level
// `communication_email_send` MCP tool. HR never talks to a mail server itself:
// Communication owns the SMTP transport and keeps a copy of every message.
// Service-to-service like the asset-library client: internal MCP secret plus
// HR's signed service token, acting for the request's company only, with the
// one permission the call needs.
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import logger from "../lib/logger.js";
import { signServiceJwtEdDSA } from "../lib/serviceJwt.js";

const CALL_TIMEOUT_MS = 15_000;

export class CommMailError extends Error {
  constructor(message, { status = 424 } = {}) {
    super(message);
    this.name = "CommMailError";
    this.status = status;
  }
}

function settings(env = process.env) {
  const base = env.COMMUNICATION_MCP_URL || (env.COMMUNICATION_URL ? `${env.COMMUNICATION_URL.replace(/\/+$/, "").replace(/\/api$/, "")}/mcp` : null);
  return { url: base, secret: env.MCP_INTERNAL_SECRET || env.INTERNAL_SERVICE_SECRET || null };
}

// Communication trusts HR as "erp-hr-backend". On the EdDSA plane HR's own key
// signs; where only the shared HS256 secret is configured (local), sign the
// same claims with it under that issuer. 60 s, one company.
function serviceToken(tenantId, env = process.env) {
  const eddsa = signServiceJwtEdDSA({ tid: tenantId });
  if (eddsa) return eddsa;
  if (!env.SERVICE_JWT_SECRET) return null;
  return jwt.sign({ sub: "erp-hr-backend", tid: tenantId }, env.SERVICE_JWT_SECRET, {
    issuer: "erp-hr-backend",
    audience: env.SERVICE_JWT_AUDIENCE || "erp-internal",
    expiresIn: "60s",
  });
}

function parse(text, contentType) {
  if (/text\/event-stream/i.test(contentType || "")) {
    const line = text.split(/\r?\n/).reverse().find((l) => l.startsWith("data:"));
    return line ? JSON.parse(line.slice(5)) : null;
  }
  return JSON.parse(text);
}

/** Send one email for `tenantId`. Throws CommMailError with an HR-readable message. */
export async function sendSystemEmail({ tenantId, to, subject, text, html, fetchImpl = fetch, env }) {
  const { url, secret } = settings(env);
  if (!url) throw new CommMailError("Email isn't set up: the Communication service address is missing.");
  const token = serviceToken(tenantId, env);
  const id = randomUUID();
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(secret ? { "x-mcp-internal": secret } : {}),
        ...(token ? { "x-service-authorization": `Bearer ${token}` } : {}),
        "x-tenant-id": tenantId,
        "x-user-permissions": JSON.stringify(["EMAIL_SEND"]),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "communication_email_send", arguments: { to, subject, text, html } },
      }),
    });
  } catch (err) {
    logger.warn({ err: err?.message }, "comm-mail: request failed");
    throw new CommMailError("The email service could not be reached.");
  }
  let rpc = null;
  try {
    rpc = parse(await response.text(), response.headers.get("content-type"));
  } catch {
    rpc = null;
  }
  if (!response.ok || !rpc || rpc.error || rpc.result?.isError) {
    logger.warn({ status: response.status, error: rpc?.error?.message }, "comm-mail: send refused");
    throw new CommMailError("The email could not be sent.");
  }
  return rpc.result?.structuredContent ?? null;
}
