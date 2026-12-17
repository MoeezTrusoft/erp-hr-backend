/**
 * HR-REC-GUIDE B11 — Form F13 (test day record) and Form F14 (test approval).
 *
 * F13 Part 1 is reception's: the document checked (type and last four
 * characters only, never a copy), the PC, the times and what happened.
 * Part 2 is the recruiter's: the result band, the weak topics and the decision
 * the guide allows for that band (6.5). Interviewing a borderline candidate, or
 * one below the standard with a written reason, records the override that opens
 * the interview gate.
 *
 * F14 is signed before a test is used: the writer, a different reviewer (who
 * ticks the eight checks), then the hiring manager and HR. The reviewer's
 * signature covers this exact test: changing a question afterwards needs a new
 * review. Requisitions with F1 must-haves cannot publish a test without it.
 */
import prisma from "../lib/prisma.js";
import { logAction } from "../utils/logs.js";
import { getAttempt, getTest, overrideAttempt, cleanTopics } from "./preInterviewTest.service.js";
import {
  DOCUMENT_TYPES,
  RECEPTION_CHECKS,
  RECRUITER_CHECKS,
  RECRUITER_DECISIONS,
  APPROVAL_CHECKS,
  SIGN_ROLES,
  BAND_LABELS,
  bandOf,
  decisionsFor,
  questionsFingerprint,
  approvalState,
} from "./testGuideRules.js";

const fail = (message, status = 409, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const txt = (v, max) => String(v ?? "").trim().slice(0, max);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const who = (actor, now = new Date()) => ({
  employeeId: actor?.employeeId ?? null,
  userId: actor?.userId != null ? String(actor.userId) : null,
  name: actor?.name ?? null,
  at: now.toISOString(),
});
const samePerson = (a, b) =>
  Boolean((a?.userId && b?.userId && a.userId === b.userId) || (a?.employeeId && b?.employeeId && Number(a.employeeId) === Number(b.employeeId)));

const audit = (actor, tenantId, notes) =>
  logAction({ employeeId: actor?.employeeId ?? null, type: "UPDATE", module: "Pre-interview Test", result: "SUCCESS", notes, tenantId }).catch(() => {});

// ── Form F13 ────────────────────────────────────────────────────────────────

const time = (v, label) => {
  const s = txt(v, 5);
  if (s && !TIME.test(s)) throw fail(`${label}: use the 24-hour time, for example 09:45`, 422);
  return s || null;
};

function cleanReception(r = {}, now) {
  const documentType = String(r.documentType || "").toUpperCase();
  if (!DOCUMENT_TYPES.includes(documentType)) throw fail("Choose the type of document checked", 422);
  // Guide 6.4: record only the type and the last four characters. Never a copy.
  const last4 = txt(r.last4, 10).toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(last4)) throw fail("Record only the last four characters of the document", 422, "HR-REC-F13-LAST4");
  const checks = {};
  for (const c of RECEPTION_CHECKS) checks[c.key] = r.checks?.[c.key] === true;
  for (const key of ["faceMatches", "agreed", "phoneAway"])
    if (!checks[key]) throw fail(`Confirm before the test: ${RECEPTION_CHECKS.find((c) => c.key === key).label.toLowerCase()}`, 422);
  const fault = r.fault === true;
  const faultNote = txt(r.faultNote, 1000);
  if (fault && faultNote.length < 5) throw fail("Describe the technical fault", 422);
  const day = txt(r.date, 10) || now.toISOString().slice(0, 10);
  if (!DATE.test(day)) throw fail("Give the date as YYYY-MM-DD", 422);
  return {
    date: day,
    site: txt(r.site, 80) || null,
    arrivalTime: time(r.arrivalTime, "Arrival time"),
    documentType,
    last4,
    testPc: txt(r.testPc, 60) || null,
    codeGivenAt: time(r.codeGivenAt, "Time code was given"),
    startTime: time(r.startTime, "Start time"),
    finishTime: time(r.finishTime, "Finish time"),
    checks,
    fault,
    faultNote: fault ? faultNote : null,
    incidents: txt(r.incidents, 2000) || null,
  };
}

export async function saveDayRecord({ tenantId, actor, attemptId, part, reception = null, recruiter = null, now = new Date() }) {
  const attempt = await prisma.preInterviewAttempt.findFirst({ where: { id: Number(attemptId), tenantId } });
  if (!attempt) throw fail("Attempt not found", 404);
  const record = obj(attempt.dayRecord);
  const which = String(part || "").toUpperCase();

  if (which === "RECEPTION") {
    if (attempt.status === "REVOKED") throw fail("This code was revoked", 409);
    record.reception = { ...cleanReception(obj(reception), now), by: who(actor, now) };
    await prisma.preInterviewAttempt.update({ where: { id: attempt.id }, data: { dayRecord: record } });
    await audit(actor, tenantId, `Form F13 reception part saved for test attempt "${attempt.id}".`);
    return getAttempt({ tenantId, attemptId: attempt.id });
  }

  if (which !== "RECRUITER") throw fail("Choose the reception or the recruiter part", 422);
  if (!["PASSED", "FAILED", "EXPIRED", "REVOKED"].includes(attempt.status))
    throw fail("The recruiter part is filled in once the test has a result", 409, "HR-REC-F13-NO-RESULT");

  const r = obj(recruiter);
  const test = await prisma.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId } });
  const band = bandOf(test, attempt);
  const allowed = decisionsFor(band, { fault: record.reception?.fault === true });
  const decision = String(r.decision || "").toUpperCase();
  if (record.recruiter?.decision && record.recruiter.decision !== decision)
    throw fail(`The decision "${RECRUITER_DECISIONS[record.recruiter.decision]}" is already recorded`, 409, "HR-REC-F13-LOCKED");
  if (!allowed.includes(decision))
    throw fail(
      `For a result of "${BAND_LABELS[band]}" choose: ${allowed.map((d) => RECRUITER_DECISIONS[d]).join(" or ")}`,
      422,
      "HR-REC-F13-DECISION",
    );
  const weakTopics = cleanTopics(r.weakTopics);
  if (decision === "INTERVIEW_WEAK" && !weakTopics.length)
    throw fail("Name the weak topics the interviewer must ask about", 422, "HR-REC-WEAK-TOPICS");
  const reason = txt(r.reason, 2000);
  if (band !== "PASSED" && reason.length < 10) throw fail("Give the reason for the decision (required unless passed)", 422, "HR-REC-F13-REASON");
  const replyDueOn = txt(r.replyDueOn, 10) || null;
  if (replyDueOn && !DATE.test(replyDueOn)) throw fail("Give the reply date as YYYY-MM-DD", 422);
  if (decision === "RELEASE" && !replyDueOn) throw fail("Give the date the written reply is due", 422);
  const checks = {};
  for (const c of RECRUITER_CHECKS) checks[c.key] = r.checks?.[c.key] === true;

  record.recruiter = {
    band,
    scorePct: attempt.scorePct ?? null,
    passMarkPct: test.passMarkPct,
    previousAttempt: record.issue?.previousAttempt ?? null,
    weakTopics,
    decision,
    reason: reason || null,
    checks,
    replyDueOn,
    by: who(actor, now),
  };
  if (weakTopics.length) record.weakTopics = weakTopics;
  await prisma.preInterviewAttempt.update({ where: { id: attempt.id }, data: { dayRecord: record } });

  // Interviewing below the pass mark is an override of the test gate (guide 6.5).
  if (["INTERVIEW_WEAK", "INTERVIEW_ANYWAY"].includes(decision) && !attempt.overrideAt) {
    const label = decision === "INTERVIEW_WEAK" ? `Borderline (${attempt.scorePct ?? "?"}%)` : "Interview anyway";
    await overrideAttempt({
      tenantId,
      actorEmployeeId: actor?.employeeId ?? null,
      attemptId: attempt.id,
      reason: `${label}: ${reason}`,
      weakTopics,
    });
  }
  await audit(actor, tenantId, `Form F13 recruiter decision "${decision}" for test attempt "${attempt.id}".`);
  return getAttempt({ tenantId, attemptId: attempt.id });
}

// ── Form F14 ────────────────────────────────────────────────────────────────

const count = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1000) throw fail("Counts must be whole numbers", 422);
  return n;
};

function cleanApprovalForm(a = {}) {
  const topics = (Array.isArray(a.topics) ? a.topics : [])
    .map((t) => ({ topic: txt(t?.topic, 120), mustHave: txt(t?.mustHave, 200), easy: count(t?.easy), medium: count(t?.medium), hard: count(t?.hard) }))
    .filter((t) => t.topic)
    .slice(0, 20);
  const checks = {};
  for (const c of APPROVAL_CHECKS) checks[c.key] = a.checks?.[c.key] === true;
  return {
    version: txt(a.version, 40) || null,
    bankSize: count(a.bankSize),
    topics,
    checks,
    changesRequested: txt(a.changesRequested, 2000) || null,
  };
}

const formOnly = (a) => {
  const { signoffs, ...rest } = obj(a);
  return JSON.stringify(cleanApprovalForm(rest));
};

export async function saveTestApproval({ tenantId, actor, testId, action = "SAVE", role = null, approval = null, now = new Date() }) {
  const test = await prisma.preInterviewTest.findFirst({ where: { id: Number(testId), tenantId }, include: { questions: true } });
  if (!test) throw fail("Test not found", 404);
  if (test.status !== "DRAFT") throw fail("Form F14 is fixed once the test is published", 409, "HR-REC-F14-FIXED");
  const current = obj(test.approval);
  const signoffs = { ...obj(current.signoffs) };
  const act = String(action || "SAVE").toUpperCase();
  let next;
  let note;

  if (act === "SAVE") {
    const form = cleanApprovalForm(obj(approval));
    // Changing the form after anyone signed means signing again.
    const changed = JSON.stringify(form) !== formOnly(current);
    next = { ...form, signoffs: changed ? {} : signoffs };
    note = changed && Object.keys(signoffs).length ? "Form F14 changed; signatures cleared" : "Form F14 saved";
  } else if (act === "REOPEN") {
    next = { ...current, signoffs: {} };
    note = "Form F14 reopened; signatures cleared";
  } else if (act === "SIGN") {
    const r = String(role || "").toUpperCase();
    if (!SIGN_ROLES[r]) throw fail("Choose who is signing: writer, reviewer, hiring manager or HR", 422);
    if (signoffs[r]) throw fail(`${SIGN_ROLES[r]} has already signed`, 409);
    const form = cleanApprovalForm(current);
    if (!form.topics.length) throw fail("List the topics and the must-have each one checks before signing", 409, "HR-REC-F14-INCOMPLETE");
    const me = who(actor, now);
    if (r === "WRITER" && signoffs.REVIEWER) throw fail("The writer signs before the reviewer", 409);
    if (r === "REVIEWER") {
      if (!signoffs.WRITER) throw fail("The writer signs first", 409, "HR-REC-F14-ORDER");
      if (samePerson(me, signoffs.WRITER))
        throw fail("A different person must review the test, not the writer (guide 6.3)", 403, "HR-REC-F14-SAME-PERSON");
      const unticked = APPROVAL_CHECKS.filter((c) => !form.checks[c.key]);
      if (unticked.length)
        throw fail(`Tick every check before signing: ${unticked.map((c) => c.label.toLowerCase()).join("; ")}`, 409, "HR-REC-F14-CHECKS");
      me.fingerprint = questionsFingerprint(test);
    }
    if (r === "HIRING_MANAGER" || r === "HR") {
      if (!signoffs.REVIEWER) throw fail("The reviewer signs before the hiring manager and HR", 409, "HR-REC-F14-ORDER");
      if (approvalState(test).stale) throw fail("The test changed after the review. Reopen Form F14 for a new review.", 409, "HR-REC-F14-STALE");
    }
    signoffs[r] = me;
    next = { ...current, signoffs };
    note = `Form F14 signed by the ${SIGN_ROLES[r].toLowerCase()}`;
  } else {
    throw fail("Choose save, sign or reopen", 422);
  }

  await prisma.preInterviewTest.update({ where: { id: test.id }, data: { approval: next } });
  await audit(actor, tenantId, `${note} for test "${test.id}".`);
  return getTest({ tenantId, testId: test.id });
}

export const TEST_GUIDE_OPTIONS = Object.freeze({
  documentTypes: DOCUMENT_TYPES,
  receptionChecks: RECEPTION_CHECKS,
  recruiterChecks: RECRUITER_CHECKS,
  recruiterDecisions: RECRUITER_DECISIONS,
  bands: BAND_LABELS,
  approvalChecks: APPROVAL_CHECKS,
  signRoles: SIGN_ROLES,
});
