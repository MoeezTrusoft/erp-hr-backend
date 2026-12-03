// APPROVAL-EVIDENCE-01 — photos and videos on approval requests, for every approval type.
//
// Who may add: anyone taking part in the request on the employee's side or the reviewing side — the employee it is
// about, whoever filed it on their behalf, their line manager, and HR (or a named approver at a recommend/verify
// level). Management decides and views; it does not add. Evidence is added while the request is open, and each item
// records the server time, the round and the step it was added at. A file is removed only by the person who added
// it and only until someone else acts on the request; a removal is a mark, the record stays.
//
// The bytes go straight from the browser to storage (DAM upload session bound to the request); HR keeps the record
// and hands out short-lived signed links to the request's readers.
import { randomUUID } from "node:crypto";
import { withApprovalRequest } from "./service.js";
import * as defaultDam from "./evidence.dam.js";
import { getCtx } from "../../mcp/context.js";
import { identitiesByCode } from "../../lib/personIdentity.js";

let dam = defaultDam;
/** Tests replace the DAM client; production never calls this. */
export function useEvidenceDam(impl) {
  dam = impl ?? defaultDam;
}

export const EVIDENCE_LIMITS = Object.freeze({
  IMAGE: { maxBytes: 10 * 1024 * 1024, mimeTypes: ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"] },
  VIDEO: { maxBytes: 200 * 1024 * 1024, maxSeconds: 120, mimeTypes: ["video/mp4", "video/quicktime", "video/webm"] },
  perRequest: 10,
});
const CLOSED = ["APPROVED", "REJECTED", "WITHDRAWN"];
// An upload that never completed stops counting against the limit once its upload session has expired.
const STALE_UPLOAD_MS = 2 * 60 * 60 * 1000;

const fail = (message, status = 422) => {
  throw Object.assign(new Error(`HR-4200: ${message}`), { status, code: "HR-4200" });
};

const kindOf = (mimeType) =>
  EVIDENCE_LIMITS.IMAGE.mimeTypes.includes(mimeType) ? "IMAGE" : EVIDENCE_LIMITS.VIDEO.mimeTypes.includes(mimeType) ? "VIDEO" : null;

/** The caller's role for adding evidence to this request, or null (Management and everyone else). */
function uploaderRole({ env, row, subject, filer, permits, owns }) {
  if (owns(row.employeeCode)) return "EMPLOYEE";
  if ((filer && owns(filer) && !permits("verify")) || (permits("manager") && subject.managerId === env.who.id)) return "LINE_MANAGER";
  if (permits("verify")) return "HR";
  if (row.stage === "LEVEL" && env.identityCodes.some((c) => row.pendingCodes.includes(c))) {
    const action = row.route?.levels?.[row.level]?.action;
    if (action === "RECOMMEND") return "LINE_MANAGER";
    if (action === "VERIFY") return "HR";
  }
  return null;
}

const view = (e, { requestDay = null } = {}) => ({
  id: e.id,
  kind: e.kind,
  status: e.status,
  fileName: e.fileName,
  mimeType: e.mimeType,
  sizeBytes: Number(e.sizeBytes),
  durationSec: e.durationSec,
  caption: e.caption,
  capturedAt: e.capturedAt?.toISOString() ?? null,
  // A device-reported capture time on another day than the attendance day is worth a second look.
  capturedOffDay: Boolean(requestDay && e.capturedAt && e.capturedAt.toISOString().slice(0, 10) !== requestDay),
  uploadedAt: e.uploadedAt?.toISOString() ?? null,
  uploadedBy: e.uploadedByCode,
  uploadedByName: e.uploadedByName ?? e.uploadedByCode,
  uploadedByRole: e.uploadedByRole,
  canRemove: e.canRemove === true,
  round: e.round,
  stage: e.stage,
  level: e.level,
  scanStatus: e.scanStatus,
  removedAt: e.removedAt?.toISOString() ?? null,
  removedBy: e.removedByCode,
  removeReason: e.removeReason,
});

async function requestDayOf(tx, env, row) {
  if (row.kind !== "ATTENDANCE") return null;
  const id = Number(String(row.sourceRef).split("@")[0]);
  if (!Number.isInteger(id)) return null;
  const anomaly = await tx.attendanceAnomaly.findFirst({ where: { tenantId: env.tenantId, id }, select: { date: true } });
  return anomaly?.date?.toISOString().slice(0, 10) ?? null;
}

const live = (now) => ({
  OR: [{ status: "READY" }, { status: "UPLOADING", createdAt: { gt: new Date(+now - STALE_UPLOAD_MS) } }],
});

/** Validate and open an upload: returns the evidence id and the presigned parts the browser PUTs to. */
export async function startEvidenceUpload({ approvalRef, fileName, mimeType, sizeBytes, sha256, durationSec, capturedAt, caption }) {
  const kind = kindOf(mimeType);
  if (!kind) fail("Only photos (JPG, PNG, WEBP, HEIC) and videos (MP4, MOV, WEBM) can be added");
  const limits = EVIDENCE_LIMITS[kind];
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > limits.maxBytes)
    fail(kind === "IMAGE" ? "A photo can be at most 10 MB" : "A video can be at most 200 MB");
  if (kind === "VIDEO" && !(Number.isInteger(durationSec) && durationSec >= 1 && durationSec <= limits.maxSeconds))
    fail("A video can be at most 2 minutes long");
  const name = String(fileName ?? "").trim().slice(0, 255);
  if (!name) fail("The file needs a name");
  const captured = capturedAt ? new Date(capturedAt) : null;
  if (captured && (Number.isNaN(+captured) || +captured > Date.now() + 5 * 60 * 1000)) fail("The capture time is not valid");

  const pending = await withApprovalRequest(approvalRef, async (ctx) => {
    const { tx, env, row } = ctx;
    if (CLOSED.includes(row.stage)) fail("This request is closed; evidence can no longer be added", 409);
    const role = uploaderRole(ctx);
    if (!role) fail("Management can view the evidence on this request but not add to it", 403);
    const count = await tx.hrApprovalEvidence.count({ where: { tenantId: env.tenantId, approvalRef: row.id, ...live(env.now) } });
    if (count >= EVIDENCE_LIMITS.perRequest) fail(`A request can hold at most ${EVIDENCE_LIMITS.perRequest} photos and videos`, 409);
    return tx.hrApprovalEvidence.create({
      data: {
        id: randomUUID(), tenantId: env.tenantId, approvalRef: row.id, round: row.round, stage: row.stage, level: row.level,
        kind, mimeType, sizeBytes: BigInt(sizeBytes), sha256: sha256 || null, fileName: name,
        caption: caption ? String(caption).trim().slice(0, 500) || null : null,
        durationSec: kind === "VIDEO" ? durationSec : null, capturedAt: captured,
        uploadedByCode: env.who.employee_code, uploadedByRole: role,
      },
    });
  });

  let session;
  try {
    session = await dam.startUpload({
      tenantId: pending.tenantId, userId: callerUserId(), approvalRef: pending.approvalRef,
      fileName: pending.fileName, sizeBytes, mimeType, sha256,
    });
  } catch (err) {
    await markFailed(pending);
    throw err;
  }
  await withApprovalRequest(approvalRef, ({ tx, env }) =>
    tx.hrApprovalEvidence.updateMany({ where: { tenantId: env.tenantId, id: pending.id }, data: { uploadSessionId: session.sessionId } }));
  return { evidenceId: pending.id, sessionId: session.sessionId, partSize: session.partSize, parts: session.parts, expiresAt: session.expiresAt };
}

/** Finish an upload the caller started: the DAM stores the file, the record becomes READY with the server time. */
export async function completeEvidenceUpload({ approvalRef, evidenceId, etags }) {
  const ev = await withApprovalRequest(approvalRef, async ({ tx, env, row, owns }) => {
    const e = await tx.hrApprovalEvidence.findFirst({ where: { tenantId: env.tenantId, id: evidenceId, approvalRef: row.id } });
    if (!e) fail("Evidence not found", 404);
    if (!owns(e.uploadedByCode)) fail("Only the person who started this upload can finish it", 403);
    if (e.status === "READY") return { done: e };
    if (e.status !== "UPLOADING" || !e.uploadSessionId) fail("This upload is no longer open; add the file again", 409);
    if (CLOSED.includes(row.stage)) fail("This request is closed; evidence can no longer be added", 409);
    return { pending: e };
  });
  if (ev.done) return view(ev.done);
  const e = ev.pending;
  let asset;
  try {
    asset = await dam.completeUpload({ tenantId: e.tenantId, userId: callerUserId(), approvalRef: e.approvalRef, sessionId: e.uploadSessionId, etags });
  } catch (err) {
    await markFailed(e);
    throw err;
  }
  if (asset.size !== Number(e.sizeBytes) || (asset.mimeType && asset.mimeType !== e.mimeType)) {
    await markFailed(e);
    fail("The uploaded file does not match what was announced; add it again");
  }
  const saved = await withApprovalRequest(approvalRef, ({ tx, env }) =>
    tx.hrApprovalEvidence.update({
      where: { id: e.id },
      data: { status: "READY", mediaId: asset.id, sha256: asset.sha256 ?? e.sha256, scanStatus: asset.scanStatus ?? "PENDING_SCAN", uploadedAt: env.now },
    }));
  return view(saved);
}

/** The request's evidence, newest last, with removed items marked (the record is kept). */
export async function listEvidence({ approvalRef }) {
  const { items, requestDay, canAdd } = await withApprovalRequest(approvalRef, async (ctx) => {
    const { tx, env, row } = ctx;
    const rows = await tx.hrApprovalEvidence.findMany({
      where: { tenantId: env.tenantId, approvalRef: row.id, status: { in: ["READY", "REMOVED"] } },
      orderBy: [{ uploadedAt: "asc" }, { createdAt: "asc" }],
    });
    const open = !CLOSED.includes(row.stage);
    const audits = open
      ? await tx.hrApprovalAudit.findMany({ where: { tenantId: env.tenantId, approvalRef: row.id }, select: { actorCode: true, createdAt: true } })
      : [];
    const names = await identitiesByCode(tx, env.tenantId, rows.map((e) => e.uploadedByCode));
    for (const e of rows) {
      e.uploadedByName = names.get(e.uploadedByCode)?.name ?? e.uploadedByCode;
      const since = e.uploadedAt ?? e.createdAt;
      e.canRemove = open && e.status === "READY" && ctx.owns(e.uploadedByCode)
        && !audits.some((a) => a.createdAt > since && !ctx.owns(a.actorCode));
    }
    return { items: rows, requestDay: await requestDayOf(tx, env, row), canAdd: open && Boolean(uploaderRole(ctx)) };
  });
  // Refresh files still being checked, so the screen moves on from "checking" without a separate call.
  const refreshed = await Promise.all(items.map((e) => (e.status === "READY" && e.scanStatus === "PENDING_SCAN" ? refreshScan(e) : e)));
  return { items: refreshed.map((e) => view(e, { requestDay })), canAdd, limits: EVIDENCE_LIMITS };
}

/** A short-lived link to view one file, for anyone who can read the request (Management included). */
export async function evidenceUrl({ approvalRef, evidenceId }) {
  const e = await withApprovalRequest(approvalRef, async ({ tx, env, row }) => {
    const found = await tx.hrApprovalEvidence.findFirst({ where: { tenantId: env.tenantId, id: evidenceId, approvalRef: row.id } });
    if (!found || found.status !== "READY") fail("Evidence not found", 404);
    return found;
  });
  const checked = e.scanStatus === "CLEAN" ? e : await refreshScan(e);
  if (checked.scanStatus === "PENDING_SCAN" || !checked.scanStatus) fail("This file is still being checked; try again in a moment", 409);
  if (checked.scanStatus !== "CLEAN") fail("This file failed the safety check and cannot be opened", 409);
  return dam.viewUrl({ tenantId: e.tenantId, userId: callerUserId(), approvalRef: e.approvalRef, mediaId: e.mediaId });
}

/** Remove a file you added, while no one else has acted on the request since; the record keeps it as removed. */
export async function removeEvidence({ approvalRef, evidenceId, reason }) {
  const note = String(reason ?? "").trim();
  if (note.length < 3) fail("Say why the file is removed (at least 3 characters)");
  const saved = await withApprovalRequest(approvalRef, async ({ tx, env, row, owns }) => {
    const e = await tx.hrApprovalEvidence.findFirst({ where: { tenantId: env.tenantId, id: evidenceId, approvalRef: row.id } });
    if (!e || !["READY", "UPLOADING"].includes(e.status)) fail("Evidence not found", 404);
    if (!owns(e.uploadedByCode)) fail("Only the person who added a file can remove it", 403);
    if (CLOSED.includes(row.stage)) fail("This request is decided; its evidence is kept as it was", 409);
    const since = e.uploadedAt ?? e.createdAt;
    const actedSince = await tx.hrApprovalAudit.findMany({
      where: { tenantId: env.tenantId, approvalRef: row.id, createdAt: { gt: since } },
      select: { actorCode: true },
    });
    if (actedSince.some((a) => !owns(a.actorCode))) fail("Someone has acted on the request since this file was added; it can no longer be removed", 409);
    return tx.hrApprovalEvidence.update({
      where: { id: e.id },
      data: { status: "REMOVED", removedAt: env.now, removedByCode: env.who.employee_code, removeReason: note.slice(0, 500) },
    });
  });
  return view(saved);
}

async function refreshScan(e) {
  try {
    const status = await dam.scanStatus({ tenantId: e.tenantId, userId: callerUserId(), approvalRef: e.approvalRef, mediaId: e.mediaId });
    if (!status || status === e.scanStatus) return e;
    const saved = await withApprovalRequest(e.approvalRef, ({ tx }) => tx.hrApprovalEvidence.update({ where: { id: e.id }, data: { scanStatus: status } }));
    return { ...saved, uploadedByName: e.uploadedByName, canRemove: e.canRemove };
  } catch {
    return e; // the DAM being briefly unavailable never hides the list
  }
}

async function markFailed(e) {
  await withApprovalRequest(e.approvalRef, ({ tx, env }) =>
    tx.hrApprovalEvidence.updateMany({ where: { tenantId: env.tenantId, id: e.id, status: "UPLOADING" }, data: { status: "FAILED" } }),
  ).catch(() => {});
}

// The RBAC user id of the caller (the DAM records it as the acting user).
function callerUserId() {
  return getCtx()?.user?.userId ?? null;
}
