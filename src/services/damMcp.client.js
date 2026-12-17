// HR-REC-JD — HR's MCP client for the DAM (asset library).
//
// HR stores and reads recruitment documents (JDs, CVs) through DAM's MCP tools,
// never its REST routes. The call goes straight to DAM's /mcp with the internal
// MCP credential, the same way Finance's evidence adapter does:
//
//   * files HR stores are owned by an HR record (a requisition or a candidate,
//     DAM parent type OTHER, managedBy "hr"): HR presents a short-lived, verified parent
//     capability, so it can read them back later, also in background scoring;
//   * files a person picked from the asset library are read AS that person (the
//     signed-in HR user is forwarded), so DAM applies the asset's own access.
import { randomUUID } from "node:crypto";
import logger from "../lib/logger.js";

const READ_OPS = ["DISCOVER", "VIEW_METADATA", "VIEW_CONTENT", "DOWNLOAD"];
const CAPABILITY_TTL_MS = 90_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_CHARS = 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 6 * 1024 * 1024;

// DAM has a fixed list of parent types; HR records use its generic OTHER type
// with HR-namespaced ids. DAM matches type, id and managedBy ("hr") exactly.
export const damParent = Object.freeze({
  requisition: (id) => ({ type: "OTHER", id: `hr-requisition:${id}` }),
  candidate: (id) => ({ type: "OTHER", id: `hr-candidate:${id}` }),
});

export class DamMcpError extends Error {
  constructor(message, { status = 424, code = "HR-DAM-MCP" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function settings(env = process.env) {
  const url = env.DAM_MCP_URL || (env.DAM_SERVICE_URL ? `${env.DAM_SERVICE_URL.replace(/\/api\/?$/, "")}/mcp` : null);
  const secret = env.DAM_MCP_INTERNAL_SECRET || env.MCP_INTERNAL_SECRET;
  if (!url || !secret) throw new DamMcpError("The asset library is not configured on this server", { status: 503 });
  return { url, secret };
}

function headersFor({ tenantId, user, parent, operations, create }) {
  if (!tenantId) throw new DamMcpError("A company is required for asset library access", { status: 400 });
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-03-26",
    "x-caller-service": "hr",
    "x-tenant-id": tenantId,
    "x-user-roles": "[]",
    "x-is-admin": "false",
    // Narrow grant for the tool gate only; DAM still applies each asset's access rules.
    "x-user-permissions": JSON.stringify({ "dam.asset": create ? ["read", "create"] : ["read"] }),
  };
  if (user?.userId != null) {
    headers["x-user-id"] = String(user.userId);
    if (user.email) headers["x-user-email"] = String(user.email);
  }
  if (parent) {
    headers["x-access-parent-type"] = parent.type;
    headers["x-access-parent-id"] = String(parent.id);
    headers["x-access-purpose"] = "hr-recruitment";
    headers["x-access-capability-id"] = randomUUID();
    headers["x-access-capability-verified"] = "true";
    headers["x-access-capability-expires-at"] = new Date(Date.now() + CAPABILITY_TTL_MS).toISOString();
    headers["x-access-capability-operations"] = JSON.stringify(create ? [...READ_OPS] : READ_OPS);
  }
  return headers;
}

function parseRpc(raw, contentType, id) {
  if (raw.length > MAX_RESPONSE_CHARS) throw new DamMcpError("The asset library answered with too much data");
  try {
    if (contentType?.includes("text/event-stream")) {
      return raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5).trim()))
        .find((m) => m.id === id);
    }
    return JSON.parse(raw);
  } catch {
    throw new DamMcpError("The asset library sent an unreadable answer");
  }
}

/** Call one DAM MCP tool and return its decoded JSON payload. */
export async function callDamTool(name, args, { tenantId, user = null, parent = null, create = false, timeoutMs, fetchImpl = fetch, env } = {}) {
  const { url, secret } = settings(env);
  const id = randomUUID();
  const headers = { ...headersFor({ tenantId, user, parent, create }), "x-mcp-internal": secret };
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs ?? (create ? UPLOAD_TIMEOUT_MS : CALL_TIMEOUT_MS)),
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
  } catch (err) {
    logger.warn({ err: err?.message, tool: name }, "dam-mcp: request failed");
    throw new DamMcpError("The asset library could not be reached. Please try again.");
  }
  if (!response.ok) {
    logger.warn({ status: response.status, tool: name }, "dam-mcp: HTTP error");
    throw new DamMcpError("The asset library could not be reached. Please try again.");
  }
  const rpc = parseRpc(await response.text(), response.headers.get("content-type"), id);
  const text = rpc?.result?.content?.find((c) => c.type === "text")?.text;
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : rpc?.result?.structuredContent ?? null;
  } catch {
    payload = null;
  }
  if (!rpc || rpc.error || rpc.result?.isError) {
    const status = Number(payload?.status) || 0;
    logger.warn({ tool: name, status, error: rpc?.error?.message || payload?.error }, "dam-mcp: tool refused");
    if (status === 404 || status === 403) {
      throw new DamMcpError("That document was not found in the asset library, or you can't access it", { status: 404 });
    }
    throw new DamMcpError("The asset library could not complete the request. Please try again.");
  }
  return payload?.data ?? payload;
}

/** Store a file in DAM, owned by an HR record. Returns the new asset id. */
export async function uploadDocument({ tenantId, user = null, parent, fileName, mimeType, buffer, title, tags = [], fetchImpl = fetch, env }) {
  const result = await callDamTool(
    "dam_asset_upload",
    {
      fileName,
      mimeType: mimeType || "application/octet-stream",
      base64Content: buffer.toString("base64"),
      ...(title ? { title } : {}),
      tags: ["hr-recruitment", ...tags],
    },
    { tenantId, user, parent, create: true, fetchImpl, env },
  );
  const asset = result?.items?.[0] ?? result?.item ?? result;
  if (!asset?.id) throw new DamMcpError("The document could not be stored. Please try again.");
  return { id: Number(asset.id), fileName: asset.filename || fileName };
}

/**
 * Read a DAM file's bytes: DAM signs a short-lived URL (dam_asset_download_url)
 * and HR fetches it. Pass `parent` for HR-owned files and `user` for files a
 * person picked; both may be given.
 */
export async function downloadDocument({ tenantId, user = null, parent = null, assetId, fetchImpl = fetch, env }) {
  const meta = await callDamTool("dam_asset_download_url", { assetId: String(assetId) }, { tenantId, user, parent, fetchImpl, env });
  let target;
  try {
    target = new URL(meta?.url);
  } catch {
    throw new DamMcpError("The asset library returned an invalid download link");
  }
  if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
    throw new DamMcpError("The asset library returned an invalid download link");
  }
  let res;
  try {
    res = await fetchImpl(target.href, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    logger.warn({ err: err?.message, assetId }, "dam-mcp: download failed");
    throw new DamMcpError("The document could not be downloaded. Please try again.");
  }
  if (!res.ok) throw new DamMcpError("The document could not be downloaded. Please try again.");
  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_DOWNLOAD_BYTES) throw new DamMcpError("The document is larger than 6 MB", { status: 413 });
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_DOWNLOAD_BYTES) throw new DamMcpError("The document is larger than 6 MB", { status: 413 });
  const disposition = res.headers.get("content-disposition") || "";
  const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
  return {
    buffer,
    mimeType: (res.headers.get("content-type") || "").split(";")[0] || null,
    fileName: named ? decodeURIComponent(named) : `asset-${assetId}`,
  };
}
