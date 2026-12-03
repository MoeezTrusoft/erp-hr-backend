// APPROVAL-EVIDENCE-01 — the DAM side of approval evidence. Every call carries an HR service token with a parent
// capability: the file is bound to one approval request (parentType CASE, parentId = approvalRef, managed by HR) and
// readable only through HR. Bytes never pass through HR: the browser PUTs the parts straight to storage on the
// presigned URLs of a DAM upload session (F-11), and reads through short-lived signed links.
import axios from "axios";
import { randomUUID } from "node:crypto";
import { signServiceJwtEdDSA } from "../../lib/serviceJwt.js";

const TIMEOUT = Number(process.env.DAM_HTTP_TIMEOUT_MS) || 10000;
const PURPOSE = "HR_APPROVAL_EVIDENCE";

// DAM_SERVICE_URL points at the DAM's /api; upload sessions live at the service root (/v1/uploads).
const apiBase = () => (process.env.DAM_SERVICE_URL || "http://localhost:3002/api").replace(/\/+$/, "");
const rootBase = () => apiBase().replace(/\/api$/, "");

function damError(err, fallback) {
  const status = err?.response?.status;
  const message = err?.response?.data?.error?.message || err?.response?.data?.message || fallback;
  return Object.assign(new Error(message), { status: status && status < 500 ? 422 : 502 });
}

function headers({ tenantId, userId, approvalRef, operations }) {
  const token = signServiceJwtEdDSA({
    tid: tenantId,
    userId: String(userId),
    parentType: "CASE",
    parentId: String(approvalRef),
    purpose: PURPOSE,
    operations,
    capabilityId: randomUUID(),
    capabilityVerified: true,
    capabilityExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    accessStrategy: "INHERITED",
  });
  if (!token) throw Object.assign(new Error("Media uploads are not available: service signing is not configured"), { status: 503 });
  return {
    "X-Service-Authorization": `Bearer ${token}`,
    "X-Tenant-Id": tenantId,
    ...(process.env.INTERNAL_SERVICE_SECRET ? { "X-Internal-Secret": process.env.INTERNAL_SERVICE_SECRET } : {}),
  };
}

/** Open a presigned multipart upload bound to the request. Returns { sessionId, partSize, parts:[{partNumber,url}], expiresAt }. */
export async function startUpload({ tenantId, userId, approvalRef, fileName, sizeBytes, mimeType, sha256 }) {
  try {
    const res = await axios.post(
      `${rootBase()}/v1/uploads`,
      { filename: fileName, size: sizeBytes, mime: mimeType, ...(sha256 ? { sha256 } : {}), accessStrategy: "INHERITED" },
      { timeout: TIMEOUT, headers: headers({ tenantId, userId, approvalRef, operations: ["CREATE_VERSION"] }) },
    );
    const data = res.data?.data ?? res.data;
    if (!data?.sessionId || !Array.isArray(data.parts)) throw new Error("malformed upload session");
    return { sessionId: data.sessionId, partSize: data.partSize, parts: data.parts, expiresAt: data.expiresAt };
  } catch (err) {
    throw damError(err, "The file could not be prepared for upload");
  }
}

/** Finish the upload. Returns the stored asset { id, size, mimeType, sha256, scanStatus }. */
export async function completeUpload({ tenantId, userId, approvalRef, sessionId, etags }) {
  try {
    const res = await axios.post(
      `${rootBase()}/v1/uploads/${encodeURIComponent(sessionId)}/complete`,
      { etags },
      { timeout: 30000, headers: { ...headers({ tenantId, userId, approvalRef, operations: ["CREATE_VERSION"] }), "Idempotency-Key": sessionId } },
    );
    const data = res.data?.data ?? res.data;
    const asset = data?.asset ?? data;
    if (!Number.isInteger(Number(asset?.id))) throw new Error("malformed completion");
    return { id: Number(asset.id), size: Number(asset.size), mimeType: asset.mimeType, sha256: asset.sha256 ?? null, scanStatus: asset.scanStatus ?? null };
  } catch (err) {
    throw damError(err, "The upload could not be completed");
  }
}

/** The current scan status of a stored asset. */
export async function scanStatus({ tenantId, userId, approvalRef, mediaId }) {
  try {
    const res = await axios.get(`${apiBase()}/assets/${mediaId}`, {
      timeout: TIMEOUT, headers: headers({ tenantId, userId, approvalRef, operations: ["VIEW_METADATA"] }),
    });
    const media = res.data?.data ?? res.data?.media ?? res.data;
    return media?.assetScan?.status ?? media?.scanStatus ?? null;
  } catch (err) {
    throw damError(err, "The file's check status is unavailable");
  }
}

/** A short-lived signed link to view the file (the DAM answers with a redirect to it). */
export async function viewUrl({ tenantId, userId, approvalRef, mediaId, ttlSec = 300 }) {
  try {
    const res = await axios.get(`${apiBase()}/assets/video-stream/${mediaId}?ttlSec=${ttlSec}`, {
      timeout: TIMEOUT, maxRedirects: 0, validateStatus: (s) => s === 302 || s === 200,
      headers: headers({ tenantId, userId, approvalRef, operations: ["VIEW_CONTENT"] }),
    });
    const url = res.status === 302 ? res.headers.location : res.data?.url ?? res.data?.data?.url;
    if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new Error("no signed link");
    return { url, expiresAt: new Date(Date.now() + ttlSec * 1000).toISOString() };
  } catch (err) {
    throw damError(err, "The file is unavailable; try again later");
  }
}
