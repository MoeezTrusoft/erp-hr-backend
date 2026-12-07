// APPROVAL-EVIDENCE-01 — photos and videos on approval requests, against PostgreSQL with a fake DAM: who may add
// (employee, line manager, HR; not Management), the limits, time-stamped records per step, viewing only after the
// safety check, removal by the uploader until someone else acts, nothing added or removed once decided, and an
// append-only history.
import test from "node:test";
import assert from "node:assert/strict";
import { people, as, fixture, submit, act, recommend, setup, db } from "./fixtures.mjs";
const evidence = await import("../../src/services/approval/evidence.service.js");

const MB = 1024 * 1024;
const fake = (() => {
  let n = 0;
  const sessions = new Map(), scans = new Map(), calls = [];
  return {
    calls, scans,
    async startUpload(a) {
      const rec = { op: "start", ...a };
      calls.push(rec);
      const sessionId = `sess-${++n}`;
      sessions.set(sessionId, rec);
      return { sessionId, partSize: 8 * MB, parts: [{ partNumber: 1, url: `https://storage.test/${sessionId}/1` }], expiresAt: new Date(Date.now() + 3600e3).toISOString() };
    },
    async completeUpload(a) {
      calls.push({ op: "complete", ...a });
      const s = sessions.get(a.sessionId);
      const id = 1000 + n++;
      scans.set(id, "PENDING_SCAN");
      return { id, size: s.lie ? s.sizeBytes + 1 : s.sizeBytes, mimeType: s.mimeType, sha256: "a".repeat(64), scanStatus: "PENDING_SCAN" };
    },
    async scanStatus({ mediaId }) { return scans.get(mediaId); },
    async viewUrl(a) { calls.push({ op: "view", ...a }); return { url: `https://signed.test/${a.mediaId}`, expiresAt: new Date().toISOString() }; },
  };
})();
evidence.useEvidenceDam(fake);
await setup();

const add = (who, row, file = {}) =>
  as(who, async () => {
    const started = await evidence.startEvidenceUpload({ approvalRef: row.approvalRef, fileName: "proof.jpg", mimeType: "image/jpeg", sizeBytes: 2 * MB, ...file });
    return evidence.completeEvidenceUpload({ approvalRef: row.approvalRef, evidenceId: started.evidenceId, etags: [{ partNumber: 1, etag: "e1" }] });
  });
const list = (who, row) => as(who, () => evidence.listEvidence({ approvalRef: row.approvalRef }));

test("the employee, the line manager and HR add evidence, time-stamped at their step; Management only views", async () => {
  // A kind that still stops at the line manager (leave, overtime, claims and loans skip it since 2026-12-07).
  let row = await submit(await fixture("TIME_CREDIT"));
  assert.equal(row.stage, "LINE_MANAGER");

  const mine = await add("EMPLOYEE", row, { capturedAt: "2026-10-02T08:00:00.000Z", caption: "Doctor's note" });
  assert.equal(mine.status, "READY");
  assert.equal(mine.uploadedByRole, "EMPLOYEE");
  assert.equal(mine.stage, "LINE_MANAGER");
  assert.ok(Date.now() - Date.parse(mine.uploadedAt) < 60_000, "server time of the upload");
  assert.equal(mine.capturedAt, "2026-10-02T08:00:00.000Z", "the device time is kept as reported");

  const manager = await add("MANAGER", row, { fileName: "clip.mp4", mimeType: "video/mp4", sizeBytes: 150 * MB, durationSec: 90 });
  assert.equal(manager.uploadedByRole, "LINE_MANAGER");
  assert.equal(manager.kind, "VIDEO");

  row = await act("MANAGER", row, "RECOMMEND_APPROVAL");
  const hr = await add("HR", row);
  assert.equal(hr.uploadedByRole, "HR");
  assert.equal(hr.stage, "HR", "recorded at the step it was added");

  await assert.rejects(add("MANAGEMENT", row), /Management can view/);
  await assert.rejects(add("OTHER", row), /not found/i, "an unrelated employee does not see the request");

  // Every upload was bound to this request in the DAM.
  assert.ok(fake.calls.filter((c) => c.op === "start").every((c) => c.approvalRef === row.approvalRef));

  const seen = await list("MANAGEMENT", row);
  assert.deepEqual(seen.items.map((e) => e.uploadedByRole), ["EMPLOYEE", "LINE_MANAGER", "HR"]);
  assert.equal(seen.canAdd, false, "Management is told it cannot add");
  assert.equal((await list("EMPLOYEE", row)).canAdd, true);
});

test("only photos and videos within the limits, at most 10 per request", async () => {
  const row = await submit(await fixture("LEAVE"));
  await assert.rejects(add("EMPLOYEE", row, { mimeType: "application/pdf", fileName: "a.pdf" }), /Only photos/);
  await assert.rejects(add("EMPLOYEE", row, { sizeBytes: 11 * MB }), /at most 10 MB/);
  await assert.rejects(add("EMPLOYEE", row, { mimeType: "video/mp4", sizeBytes: 201 * MB, durationSec: 60 }), /at most 200 MB/);
  await assert.rejects(add("EMPLOYEE", row, { mimeType: "video/mp4", sizeBytes: 5 * MB, durationSec: 121 }), /2 minutes/);
  await assert.rejects(add("EMPLOYEE", row, { mimeType: "video/mp4", sizeBytes: 5 * MB }), /2 minutes/, "a video states its length");
  await assert.rejects(add("EMPLOYEE", row, { capturedAt: new Date(Date.now() + 3600e3).toISOString() }), /capture time/);
  for (let i = 0; i < 10; i++) await add("EMPLOYEE", row, { fileName: `p${i}.png`, mimeType: "image/png" });
  await assert.rejects(add("HR", row), /at most 10/);
});

test("a file opens only after it passes the safety check, for anyone who can read the request", async () => {
  const row = await submit(await fixture("LEAVE"));
  const e = await add("EMPLOYEE", row);
  await assert.rejects(as("MANAGEMENT", () => evidence.evidenceUrl({ approvalRef: row.approvalRef, evidenceId: e.id })), /still being checked/);
  const mediaId = fake.calls.filter((c) => c.op === "view").length; // no view yet
  assert.equal(mediaId, 0);
  for (const [id] of fake.scans) fake.scans.set(id, "CLEAN");
  const link = await as("MANAGEMENT", () => evidence.evidenceUrl({ approvalRef: row.approvalRef, evidenceId: e.id }));
  assert.match(link.url, /^https:\/\/signed\.test\//);
  assert.equal((await list("EMPLOYEE", row)).items[0].scanStatus, "CLEAN", "the record follows the check");

  const bad = await add("EMPLOYEE", row);
  for (const [id, s] of fake.scans) if (s === "PENDING_SCAN") fake.scans.set(id, "INFECTED");
  await assert.rejects(as("HR", () => evidence.evidenceUrl({ approvalRef: row.approvalRef, evidenceId: bad.id })), /failed the safety check/);
});

test("the uploader removes a file until someone else acts; the record keeps it as removed", async () => {
  let row = await submit(await fixture("LEAVE"));
  const first = await add("EMPLOYEE", row);
  const second = await add("EMPLOYEE", row);
  const remove = (who, e) => as(who, () => evidence.removeEvidence({ approvalRef: row.approvalRef, evidenceId: e.id, reason: "Wrong photo" }));
  await assert.rejects(remove("HR", first), /Only the person who added/);
  const before = (await list("EMPLOYEE", row)).items;
  assert.deepEqual(before.map((e) => e.canRemove), [true, true], "the uploader may remove both");
  assert.deepEqual((await list("HR", row)).items.map((e) => e.canRemove), [false, false], "nobody else may");
  const removed = await remove("EMPLOYEE", first);
  assert.equal(removed.status, "REMOVED");
  assert.equal(removed.removeReason, "Wrong photo");

  row = await act("HR", row, "VERIFY");
  await assert.rejects(remove("EMPLOYEE", second), /acted on the request since/);
  const items = (await list("HR", row)).items;
  assert.deepEqual(items.map((e) => e.status), ["REMOVED", "READY"], "the removed file stays in the record");
  assert.equal(items[1].canRemove, false, "the screen is told it can no longer be removed");
  assert.ok(items[1].uploadedByName, "the uploader's name is listed");
});

test("once the request is decided its evidence is kept as it was; the history cannot be deleted or rewritten", async () => {
  let row = await submit(await fixture("LEAVE"));
  const e = await add("EMPLOYEE", row);
  row = await recommend(row);
  row = await act("HR", row, "VERIFY");
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");
  await assert.rejects(add("EMPLOYEE", row), /closed/);
  await assert.rejects(as("EMPLOYEE", () => evidence.removeEvidence({ approvalRef: row.approvalRef, evidenceId: e.id, reason: "late change" })), /decided|acted/);
  await assert.rejects(db((tx) => tx.hrApprovalEvidence.delete({ where: { id: e.id } })), /Evidence is kept/);
  await assert.rejects(db((tx) => tx.hrApprovalEvidence.update({ where: { id: e.id }, data: { uploadedByCode: "SOMEONE" } })), /immutable/);
});

test("an upload is finished only by whoever started it, and a file that does not match is refused", async () => {
  const row = await submit(await fixture("LEAVE"));
  const started = await as("EMPLOYEE", () => evidence.startEvidenceUpload({ approvalRef: row.approvalRef, fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: MB }));
  await assert.rejects(as("HR", () => evidence.completeEvidenceUpload({ approvalRef: row.approvalRef, evidenceId: started.evidenceId, etags: [{ partNumber: 1, etag: "e" }] })), /Only the person who started/);
  const done = await as("EMPLOYEE", () => evidence.completeEvidenceUpload({ approvalRef: row.approvalRef, evidenceId: started.evidenceId, etags: [{ partNumber: 1, etag: "e" }] }));
  const again = await as("EMPLOYEE", () => evidence.completeEvidenceUpload({ approvalRef: row.approvalRef, evidenceId: started.evidenceId, etags: [{ partNumber: 1, etag: "e" }] }));
  assert.equal(again.id, done.id, "finishing twice is harmless");

  const lying = await as("EMPLOYEE", () => evidence.startEvidenceUpload({ approvalRef: row.approvalRef, fileName: "y.jpg", mimeType: "image/jpeg", sizeBytes: MB }));
  const session = fake.calls.findLast((c) => c.op === "start");
  session.lie = true;
  // The fake reports a size that differs from the one announced.
  const sessionsLie = fake.calls.filter((c) => c.op === "start" && c.lie);
  assert.equal(sessionsLie.length, 1);
  await assert.rejects(as("EMPLOYEE", () => evidence.completeEvidenceUpload({ approvalRef: row.approvalRef, evidenceId: lying.evidenceId, etags: [{ partNumber: 1, etag: "e" }] })), /does not match/);
  assert.equal((await db((tx) => tx.hrApprovalEvidence.findFirst({ where: { id: lying.evidenceId } }))).status, "FAILED");
});
