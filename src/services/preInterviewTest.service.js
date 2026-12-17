// src/services/preInterviewTest.service.js
//
// HR-REC-KIOSK — pre-interview tests.
//
//   HR side  : build a test for a job requisition (multiple-choice + written
//              questions), publish it, issue a one-time kiosk access code or a
//              one-time remote link per application, score written answers,
//              and — when a candidate fails — record an override if the
//              interview should go ahead anyway.
//   Candidate: opens the test with the code/link, starts the timer, saves
//              answers as they go and submits. The candidate never sees a score
//              or the correct answers.
//   Gate     : while a requisition has a PUBLISHED test, an application may not
//              move to interview until one of its attempts PASSED or carries an
//              HR override (assertInterviewGate, called by interview scheduling
//              and the pipeline stage move).
//
// Credentials: the raw code / link token is returned to HR exactly once and only
// its HMAC is stored. The candidate tools find the attempt by that HMAC under a
// SYSTEM read (the tenant is not known yet), then do all further work inside the
// attempt's own tenant context.

import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma.js";
import { mcpCtx } from "../mcp/context.js";
import { tenantTransaction } from "../lib/rlsTenant.js";

export const TEST_STATUSES = ["DRAFT", "PUBLISHED", "ARCHIVED"];
export const ATTEMPT_STATUSES = ["ISSUED", "IN_PROGRESS", "AWAITING_REVIEW", "PASSED", "FAILED", "EXPIRED", "REVOKED"];
const LIVE_ATTEMPT = ["ISSUED", "IN_PROGRESS"];
const FINAL_ATTEMPT = ["AWAITING_REVIEW", "PASSED", "FAILED", "EXPIRED", "REVOKED"];

// How long a code / link stays usable before the candidate starts.
export const CREDENTIAL_TTL_HOURS = { KIOSK: 24, REMOTE: 72 };
// A late network round-trip must not lose the last answer.
const DEADLINE_GRACE_MS = 30 * 1000;
// Unambiguous characters (no 0/O, 1/I/L) so a code read off a slip is typed right.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

const fail = (message, status = 409) => Object.assign(new Error(message), { status });
// One message for every credential problem, so a probe learns nothing about
// which codes exist, belong to which company, or were used.
const INVALID_CREDENTIAL = "This code or link is not valid or has expired. Please ask the HR team for a new one.";

// ─── position policy ────────────────────────────────────────────────────────

// Set on the position (Position management): REQUIRED — the requisition must
// have a published test and it gates the interview; OPTIONAL — HR may add one,
// it does not gate; NOT_REQUIRED — no test. A requisition without a position
// counts as OPTIONAL.
export const KIOSK_POLICIES = ["REQUIRED", "OPTIONAL", "NOT_REQUIRED"];
const DEFAULT_POLICY = "OPTIONAL";

export async function policiesForRequisitions(db, tenantId, requisitionIds) {
  const ids = [...new Set((requisitionIds || []).map(Number).filter(Boolean))];
  const out = new Map(ids.map((id) => [id, DEFAULT_POLICY]));
  if (!ids.length) return out;
  const reqs = await db.jobRequisition.findMany({
    where: { id: { in: ids }, tenantId },
    select: { id: true, positionId: true },
  });
  const positionIds = [...new Set(reqs.map((r) => r.positionId).filter(Boolean))];
  const positions = positionIds.length
    ? await db.position.findMany({ where: { id: { in: positionIds } }, select: { id: true, kioskTestPolicy: true } })
    : [];
  const policyById = new Map(positions.map((p) => [p.id, p.kioskTestPolicy]));
  for (const r of reqs) {
    const policy = policyById.get(r.positionId);
    out.set(r.id, KIOSK_POLICIES.includes(policy) ? policy : DEFAULT_POLICY);
  }
  return out;
}

const policyFor = async (db, tenantId, requisitionId) =>
  (await policiesForRequisitions(db, tenantId, [requisitionId])).get(Number(requisitionId)) ?? DEFAULT_POLICY;

const NO_TEST_FOR_POSITION =
  "This position does not use a pre-interview test. Set it to mandatory or optional in Position management to add one.";

// ─── credentials ────────────────────────────────────────────────────────────

function credentialSecret() {
  const secret = process.env.HR_KIOSK_CREDENTIAL_SECRET || process.env.INTERNAL_SERVICE_SECRET;
  if (!secret) throw fail("Pre-interview test credentials are not configured on this server", 500);
  return secret;
}

// Codes are typed by people: normalise case, spaces and dashes before hashing.
export const normaliseCredential = (value) =>
  String(value || "").trim().replace(/[\s-]+/g, "").toUpperCase().slice(0, 128);

export const hashCredential = (value) =>
  crypto.createHmac("sha256", credentialSecret()).update(normaliseCredential(value)).digest("hex");

function newKioskCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let code = "";
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

// Remote tokens are base64url, which is case-sensitive — but normaliseCredential
// upper-cases. Use hex (case-insensitive) so a token survives the same path.
const newRemoteToken = () => crypto.randomBytes(24).toString("hex").toUpperCase();

// Printed as ABCD-EFGH for readability; the dash is ignored when typed back.
const formatKioskCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

// ─── shapes ─────────────────────────────────────────────────────────────────

const candidateName = (c) => [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || "Candidate";

function normaliseOptions(options) {
  if (!Array.isArray(options)) return [];
  return options
    .map((o, i) => ({
      id: String(o?.id ?? `o${i + 1}`).slice(0, 40),
      text: String(o?.text ?? "").trim().slice(0, 1000),
    }))
    .filter((o) => o.text);
}

function testView(test, { withAnswers = true } = {}) {
  const questions = [...(test.questions || [])].sort((a, b) => a.position - b.position);
  return {
    id: test.id,
    jobRequisitionId: test.jobRequisitionId,
    title: test.title,
    instructions: test.instructions,
    durationMinutes: test.durationMinutes,
    passMarkPct: test.passMarkPct,
    sections: sectionsOf(test),
    minCorrect: test.minCorrect ?? null,
    passRule: passRuleOf(test),
    status: test.status,
    publishedAt: test.publishedAt,
    createdAt: test.createdAt,
    updatedAt: test.updatedAt,
    totalPoints: questions.reduce((s, q) => s + q.points, 0),
    questions: questions.map((q) => ({
      id: q.id,
      position: q.position,
      kind: q.kind,
      prompt: q.prompt,
      points: q.points,
      sectionKey: q.sectionKey ?? null,
      options: q.kind === "MCQ" ? normaliseOptions(q.options) : undefined,
      ...(withAnswers && q.kind === "MCQ" ? { correctOptionId: q.correctOptionId } : {}),
    })),
  };
}

// What HR sees about an attempt (never the credential).
function attemptView(a, extra = {}) {
  return {
    id: a.id,
    testId: a.testId,
    applicationId: a.applicationId,
    channel: a.channel,
    status: a.status,
    expiresAt: a.expiresAt,
    startedAt: a.startedAt,
    deadlineAt: a.deadlineAt,
    submittedAt: a.submittedAt,
    autoScore: a.autoScore,
    autoMax: a.autoMax,
    writtenScore: a.writtenScore,
    writtenMax: a.writtenMax,
    scorePct: a.scorePct,
    correctCount: a.correctCount ?? null,
    sectionResults: Array.isArray(a.sectionResults) ? a.sectionResults : null,
    reviewedAt: a.reviewedAt,
    reviewNotes: a.reviewNotes,
    overrideAt: a.overrideAt,
    overrideReason: a.overrideReason,
    createdAt: a.createdAt,
    ...extra,
  };
}

// ─── HR: tests ──────────────────────────────────────────────────────────────

function validateQuestions(questions) {
  if (!Array.isArray(questions)) throw fail("questions must be a list", 422);
  if (questions.length > 100) throw fail("A test can have at most 100 questions", 422);
  return questions.map((q, i) => {
    const kind = String(q?.kind || "").toUpperCase();
    if (!["MCQ", "WRITTEN"].includes(kind)) throw fail(`Question ${i + 1}: choose multiple choice or written`, 422);
    const prompt = String(q?.prompt || "").trim();
    if (prompt.length < 3) throw fail(`Question ${i + 1}: write the question`, 422);
    const points = Number(q?.points ?? 1);
    if (!Number.isInteger(points) || points < 1 || points > 100)
      throw fail(`Question ${i + 1}: points must be a whole number from 1 to 100`, 422);
    // Prisma.DbNull, not null: a JS null in a Json column is stored as JSON
    // `null`, which the table's "written questions have no options" check rejects.
    const sectionKey = q?.sectionKey == null || q.sectionKey === "" ? null : String(q.sectionKey).slice(0, 40);
    if (kind === "WRITTEN")
      return { position: i + 1, kind, prompt, points, options: Prisma.DbNull, correctOptionId: null, sectionKey };
    const options = normaliseOptions(q?.options);
    const ids = new Set(options.map((o) => o.id));
    if (ids.size !== options.length) throw fail(`Question ${i + 1}: answer choices must be distinct`, 422);
    const correct = q?.correctOptionId == null || q.correctOptionId === "" ? null : String(q.correctOptionId);
    if (correct && !ids.has(correct)) throw fail(`Question ${i + 1}: the correct answer must be one of the choices`, 422);
    return { position: i + 1, kind, prompt, points, options, correctOptionId: correct, sectionKey };
  });
}

// ─── sections and the pass rule ─────────────────────────────────────────────
//
// A test is either split into sections or not.
//   Sections : each has a name, an optional answer quota (the candidate answers
//              any answerCount of its questions) and minCorrect, how many of its
//              questions must be correct. The candidate passes when every
//              section's minCorrect is met.
//   No sections: minCorrect questions of the whole test must be correct.
//   Older tests with neither pass on the percentage score (passMarkPct).
// Counts are questions, not points. A typed (written) answer counts as correct
// when HR awards at least half of its points.

const MAX_SECTIONS = 20;

function sectionsOf(test) {
  return Array.isArray(test?.sections) ? test.sections : [];
}

export function passRuleOf(test) {
  if (sectionsOf(test).length) return "SECTIONS";
  if (test?.minCorrect != null) return "COUNT";
  return "PERCENT";
}

/** A short label for how a test is passed, for lists and status cards. */
export function passLabelOf(test) {
  const rule = passRuleOf(test);
  if (rule === "SECTIONS") return "Every section";
  if (rule === "COUNT") return `${test.minCorrect} correct`;
  return `${test?.passMarkPct ?? 60}%`;
}

const wholeNumber = (value) => (value == null || value === "" ? null : Number(value));

// Shape checks that apply to drafts too; completeness is checked on publish.
function cleanRules({ sections, minCorrect }, rows) {
  const list = Array.isArray(sections) ? sections : [];
  if (list.length > MAX_SECTIONS) throw fail(`A test can have at most ${MAX_SECTIONS} sections`, 422);
  const keys = new Set();
  const cleanSections = list.map((s, i) => {
    const key = String(s?.key ?? `s${i + 1}`).trim().slice(0, 40) || `s${i + 1}`;
    if (keys.has(key)) throw fail(`Section ${i + 1}: two sections share the same key`, 422);
    keys.add(key);
    const name = String(s?.name ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (!name) throw fail(`Section ${i + 1}: give the section a name`, 422);
    const answerCount = wholeNumber(s?.answerCount);
    if (answerCount != null && (!Number.isInteger(answerCount) || answerCount < 1))
      throw fail(`${name}: the number of questions to answer must be a whole number of at least 1`, 422);
    const min = wholeNumber(s?.minCorrect) ?? 0;
    if (!Number.isInteger(min) || min < 0) throw fail(`${name}: the number that must be correct must be 0 or more`, 422);
    return { key, name, answerCount, minCorrect: min };
  });
  for (const r of rows) {
    if (!cleanSections.length) r.sectionKey = null;
    else if (!keys.has(r.sectionKey)) throw fail(`Question ${r.position}: put it in one of the sections`, 422);
  }
  const testMin = cleanSections.length ? null : wholeNumber(minCorrect);
  if (testMin != null && (!Number.isInteger(testMin) || testMin < 1))
    throw fail("The number of questions that must be correct must be a whole number of at least 1", 422);
  return { sections: cleanSections, minCorrect: testMin };
}

// A published test must say how a candidate passes, and its numbers must fit.
function assertRulesPublishable(test) {
  const qs = test.questions || [];
  const sections = sectionsOf(test);
  if (sections.length) {
    for (const s of sections) {
      const count = qs.filter((q) => q.sectionKey === s.key).length;
      if (!count) throw fail(`${s.name}: add at least one question to the section`, 422);
      if (s.answerCount != null && s.answerCount > count)
        throw fail(`${s.name}: candidates can't answer ${s.answerCount} of only ${count} questions`, 422);
      const answerable = s.answerCount ?? count;
      if (s.minCorrect > answerable)
        throw fail(`${s.name}: ${s.minCorrect} correct is more than the ${answerable} questions a candidate answers`, 422);
    }
    if (!sections.some((s) => s.minCorrect > 0))
      throw fail("Set how many questions must be correct in at least one section", 422);
    return;
  }
  if (test.minCorrect == null) throw fail("Set how many questions must be correct to pass", 422);
  if (test.minCorrect > qs.length)
    throw fail(`${test.minCorrect} correct is more than the ${qs.length} questions in the test`, 422);
}

/** Whether one answer is correct: the right choice, or at least half the points from HR. */
function answerCorrect(q, ans) {
  if (!ans) return false;
  if (q.kind === "MCQ") return Boolean(ans.selectedOptionId) && ans.selectedOptionId === q.correctOptionId;
  return ans.awardedPoints != null && ans.awardedPoints * 2 >= q.points;
}

const answered = (ans) => Boolean(ans && (ans.selectedOptionId || (ans.text && ans.text.trim())));

/**
 * Pass or fail an attempt whose answers are all marked. Returns the counts kept
 * on the attempt; scorePct is reported either way.
 */
export function decideAttempt(test, answers, scorePct) {
  const qs = test.questions || [];
  const byQ = new Map(answers.map((a) => [a.questionId, a]));
  const correctCount = qs.filter((q) => answerCorrect(q, byQ.get(q.id))).length;
  const rule = passRuleOf(test);
  if (rule === "SECTIONS") {
    const sectionResults = sectionsOf(test).map((s) => {
      const inSection = qs.filter((q) => q.sectionKey === s.key);
      const correct = inSection.filter((q) => answerCorrect(q, byQ.get(q.id))).length;
      return {
        key: s.key,
        name: s.name,
        total: inSection.length,
        answerCount: s.answerCount ?? null,
        answered: inSection.filter((q) => answered(byQ.get(q.id))).length,
        correct,
        minCorrect: s.minCorrect,
        met: correct >= s.minCorrect,
      };
    });
    return { correctCount, sectionResults, passed: sectionResults.every((r) => r.met) };
  }
  if (rule === "COUNT") return { correctCount, sectionResults: Prisma.DbNull, passed: correctCount >= test.minCorrect };
  return { correctCount, sectionResults: Prisma.DbNull, passed: scorePct >= test.passMarkPct };
}

// Drafts may be incomplete; publishing requires a test that can actually be taken and scored.
function assertPublishable(test) {
  const qs = test.questions || [];
  if (!qs.length) throw fail("Add at least one question before publishing", 422);
  qs.forEach((q, i) => {
    if (q.kind !== "MCQ") return;
    const options = normaliseOptions(q.options);
    if (options.length < 2) throw fail(`Question ${i + 1}: give at least two answer choices`, 422);
    if (!q.correctOptionId || !options.some((o) => o.id === q.correctOptionId))
      throw fail(`Question ${i + 1}: mark the correct answer`, 422);
  });
  assertRulesPublishable(test);
}

async function loadRequisition(db, tenantId, jobRequisitionId) {
  const req = await db.jobRequisition.findFirst({
    where: { id: Number(jobRequisitionId), tenantId },
    select: { id: true, title: true, status: true },
  });
  if (!req) throw fail("Job requisition not found", 404);
  return req;
}

export async function listTests({ tenantId, jobRequisitionId, status }) {
  const where = { tenantId };
  if (jobRequisitionId) where.jobRequisitionId = Number(jobRequisitionId);
  if (status) where.status = String(status).toUpperCase();
  const tests = await prisma.preInterviewTest.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }],
    include: { questions: { select: { id: true, kind: true, points: true } } },
  });
  const reqIds = [...new Set(tests.map((t) => t.jobRequisitionId))];
  const [reqs, counts] = await Promise.all([
    reqIds.length
      ? prisma.jobRequisition.findMany({ where: { id: { in: reqIds }, tenantId }, select: { id: true, title: true, status: true } })
      : [],
    tests.length
      ? prisma.preInterviewAttempt.groupBy({
          by: ["testId", "status"],
          where: { tenantId, testId: { in: tests.map((t) => t.id) } },
          _count: { _all: true },
        })
      : [],
  ]);
  const reqById = new Map(reqs.map((r) => [r.id, r]));
  return tests.map((t) => {
    const byStatus = {};
    for (const c of counts) if (c.testId === t.id) byStatus[c.status] = c._count._all;
    return {
      id: t.id,
      title: t.title,
      status: t.status,
      jobRequisitionId: t.jobRequisitionId,
      requisitionTitle: reqById.get(t.jobRequisitionId)?.title ?? null,
      requisitionStatus: reqById.get(t.jobRequisitionId)?.status ?? null,
      durationMinutes: t.durationMinutes,
      passMarkPct: t.passMarkPct,
      passRule: passRuleOf(t),
      passLabel: passLabelOf(t),
      questionCount: t.questions.length,
      mcqCount: t.questions.filter((q) => q.kind === "MCQ").length,
      writtenCount: t.questions.filter((q) => q.kind === "WRITTEN").length,
      totalPoints: t.questions.reduce((s, q) => s + q.points, 0),
      attempts: byStatus,
      publishedAt: t.publishedAt,
      updatedAt: t.updatedAt,
    };
  });
}

export async function getTest({ tenantId, testId }) {
  const test = await prisma.preInterviewTest.findFirst({
    where: { id: Number(testId), tenantId },
    include: { questions: true },
  });
  if (!test) throw fail("Test not found", 404);
  const req = await prisma.jobRequisition.findFirst({
    where: { id: test.jobRequisitionId, tenantId },
    select: { title: true, status: true },
  });
  return { ...testView(test), requisitionTitle: req?.title ?? null, requisitionStatus: req?.status ?? null };
}

// Create a draft, or replace a draft's details and questions. Published and
// archived tests are read-only: their attempts were scored against them.
function cleanDetails({ title, instructions, durationMinutes, passMarkPct }) {
  const cleanTitle = String(title || "").trim();
  if (cleanTitle.length < 3) throw fail("Give the test a title", 422);
  const duration = Number(durationMinutes ?? 30);
  if (!Number.isInteger(duration) || duration < 5 || duration > 240) throw fail("Time limit must be 5 to 240 minutes", 422);
  const passMark = Number(passMarkPct ?? 60);
  if (!Number.isInteger(passMark) || passMark < 1 || passMark > 100) throw fail("Pass mark must be 1 to 100%", 422);
  return {
    title: cleanTitle.slice(0, 200),
    instructions: instructions ? String(instructions).trim().slice(0, 4000) : null,
    durationMinutes: duration,
    passMarkPct: passMark,
  };
}

/**
 * A test kept outside the test tables (on a JD template): the same checks as a
 * draft, stored as plain JSON. Requisitions started from the template copy it
 * into a real test.
 */
export function cleanTestContent(test) {
  const details = cleanDetails(test || {});
  const rows = validateQuestions(test?.questions ?? []);
  const rules = cleanRules(test || {}, rows);
  const questions = rows.map(({ kind, prompt, points, options, correctOptionId, sectionKey }) => ({
    kind,
    prompt,
    points,
    ...(kind === "MCQ" ? { options, correctOptionId } : {}),
    ...(sectionKey ? { sectionKey } : {}),
  }));
  return { ...details, sections: rules.sections, minCorrect: rules.minCorrect, questions };
}

export async function saveTest({ tenantId, actorEmployeeId, testId, jobRequisitionId, title, instructions, durationMinutes, passMarkPct, questions, sections, minCorrect }) {
  const rows = validateQuestions(questions ?? []);
  const rules = cleanRules({ sections, minCorrect }, rows);
  const details = {
    ...cleanDetails({ title, instructions, durationMinutes, passMarkPct }),
    sections: rules.sections.length ? rules.sections : Prisma.DbNull,
    minCorrect: rules.minCorrect,
  };

  const id = await tenantTransaction(prisma, async (tx) => {
    let test;
    if (testId) {
      test = await tx.preInterviewTest.findFirst({ where: { id: Number(testId), tenantId } });
      if (!test) throw fail("Test not found", 404);
      if (test.status !== "DRAFT") throw fail("Only a draft can be edited. Duplicate a published test to change it.", 409);
      await tx.preInterviewTest.update({ where: { id: test.id }, data: details });
      await tx.preInterviewQuestion.deleteMany({ where: { testId: test.id, tenantId } });
    } else {
      await loadRequisition(tx, tenantId, jobRequisitionId);
      if ((await policyFor(tx, tenantId, jobRequisitionId)) === "NOT_REQUIRED") throw fail(NO_TEST_FOR_POSITION, 409);
      test = await tx.preInterviewTest.create({
        data: { ...details, tenantId, jobRequisitionId: Number(jobRequisitionId), createdById: actorEmployeeId ?? null },
      });
    }
    if (rows.length)
      await tx.preInterviewQuestion.createMany({ data: rows.map((r) => ({ ...r, tenantId, testId: test.id })) });
    return test.id;
  });
  return getTest({ tenantId, testId: id });
}

export async function duplicateTest({ tenantId, actorEmployeeId, testId }) {
  const src = await getTest({ tenantId, testId });
  return saveTest({
    tenantId,
    actorEmployeeId,
    jobRequisitionId: src.jobRequisitionId,
    title: `${src.title} (copy)`.slice(0, 200),
    instructions: src.instructions,
    durationMinutes: src.durationMinutes,
    passMarkPct: src.passMarkPct,
    sections: src.sections,
    minCorrect: src.minCorrect,
    questions: src.questions,
  });
}

export async function publishTest({ tenantId, testId }) {
  await tenantTransaction(prisma, async (tx) => {
    const test = await tx.preInterviewTest.findFirst({ where: { id: Number(testId), tenantId }, include: { questions: true } });
    if (!test) throw fail("Test not found", 404);
    if (test.status === "PUBLISHED") return;
    if (test.status !== "DRAFT") throw fail("An archived test cannot be published again. Duplicate it instead.", 409);
    assertPublishable(test);
    const req = await loadRequisition(tx, tenantId, test.jobRequisitionId);
    if ((await policyFor(tx, tenantId, test.jobRequisitionId)) === "NOT_REQUIRED") throw fail(NO_TEST_FOR_POSITION, 409);
    if (["CLOSED", "CANCELLED", "REJECTED"].includes(String(req.status)))
      throw fail("This requisition is closed, so its test cannot be published", 409);
    const live = await tx.preInterviewTest.findFirst({
      where: { tenantId, jobRequisitionId: test.jobRequisitionId, status: "PUBLISHED" },
      select: { id: true, title: true },
    });
    if (live) throw fail(`"${live.title}" is already the live test for this requisition. Archive it first.`, 409);
    await tx.preInterviewTest.update({ where: { id: test.id }, data: { status: "PUBLISHED", publishedAt: new Date() } });
  });
  return getTest({ tenantId, testId });
}

// Archiving retires the test: no new codes, and the interview gate lifts for its
// requisition. Codes already handed out stop working.
export async function archiveTest({ tenantId, testId }) {
  await tenantTransaction(prisma, async (tx) => {
    const test = await tx.preInterviewTest.findFirst({ where: { id: Number(testId), tenantId } });
    if (!test) throw fail("Test not found", 404);
    if (test.status === "ARCHIVED") return;
    await tx.preInterviewAttempt.updateMany({
      where: { tenantId, testId: test.id, status: "ISSUED" },
      data: { status: "REVOKED" },
    });
    await tx.preInterviewTest.update({ where: { id: test.id }, data: { status: "ARCHIVED" } });
  });
  return getTest({ tenantId, testId });
}

export async function deleteDraftTest({ tenantId, testId }) {
  const test = await prisma.preInterviewTest.findFirst({ where: { id: Number(testId), tenantId } });
  if (!test) throw fail("Test not found", 404);
  if (test.status !== "DRAFT") throw fail("Only a draft can be deleted; archive a published test instead", 409);
  await prisma.preInterviewTest.delete({ where: { id: test.id } });
  return { deleted: true, id: test.id };
}

// ─── HR: attempts ───────────────────────────────────────────────────────────

// An attempt whose clock ran out is closed with whatever was saved. Called
// lazily wherever attempts are read, so no background job is needed.
async function settleIfOverdue(tx, attempt, now = new Date()) {
  if (attempt.status === "IN_PROGRESS" && attempt.deadlineAt && now.getTime() > attempt.deadlineAt.getTime() + DEADLINE_GRACE_MS)
    return finaliseAttempt(tx, attempt, now);
  if (attempt.status === "ISSUED" && now > attempt.expiresAt)
    return tx.preInterviewAttempt.update({ where: { id: attempt.id }, data: { status: "EXPIRED" } });
  return attempt;
}

async function settleOverdue(tenantId) {
  const now = new Date();
  const due = await prisma.preInterviewAttempt.findMany({
    where: {
      tenantId,
      OR: [
        { status: "IN_PROGRESS", deadlineAt: { lt: new Date(now.getTime() - DEADLINE_GRACE_MS) } },
        { status: "ISSUED", expiresAt: { lt: now } },
      ],
    },
  });
  for (const a of due) await tenantTransaction(prisma, (tx) => settleIfOverdue(tx, a, now));
}

async function applicationContext(db, tenantId, applicationIds) {
  if (!applicationIds.length) return new Map();
  const apps = await db.application.findMany({
    where: { id: { in: applicationIds }, tenantId },
    select: {
      id: true,
      stage: true,
      status: true,
      jobRequisitionId: true,
      candidate: { select: { firstName: true, lastName: true, email: true } },
      jobRequisition: { select: { title: true } },
    },
  });
  return new Map(apps.map((a) => [a.id, a]));
}

export async function issueAttempt({ tenantId, actorEmployeeId, applicationId, channel }) {
  const ch = String(channel || "").toUpperCase();
  if (!["KIOSK", "REMOTE"].includes(ch)) throw fail("Choose the on-site kiosk or a remote link", 422);
  const raw = ch === "KIOSK" ? newKioskCode() : newRemoteToken();
  const expiresAt = new Date(Date.now() + CREDENTIAL_TTL_HOURS[ch] * 3600 * 1000);

  const attempt = await tenantTransaction(prisma, async (tx) => {
    const app = (await applicationContext(tx, tenantId, [Number(applicationId)])).get(Number(applicationId));
    if (!app) throw fail("Application not found", 404);
    if (app.status !== "open" || ["offer", "hired", "rejected"].includes(app.stage))
      throw fail("This application is past the test stage", 409);
    const test = await tx.preInterviewTest.findFirst({
      where: { tenantId, jobRequisitionId: app.jobRequisitionId, status: "PUBLISHED" },
      select: { id: true },
    });
    if (!test) throw fail("This requisition has no published pre-interview test", 409);
    if ((await policyFor(tx, tenantId, app.jobRequisitionId)) === "NOT_REQUIRED") throw fail(NO_TEST_FOR_POSITION, 409);
    const live = await tx.preInterviewAttempt.findFirst({
      where: { tenantId, applicationId: app.id, status: { in: LIVE_ATTEMPT } },
    });
    if (live) {
      const settled = await settleIfOverdue(tx, live);
      if (LIVE_ATTEMPT.includes(settled.status))
        throw fail("This candidate already has an open code or link. Revoke it before issuing another.", 409);
    }
    return tx.preInterviewAttempt.create({
      data: {
        tenantId,
        testId: test.id,
        applicationId: app.id,
        channel: ch,
        credentialHash: hashCredential(raw),
        expiresAt,
        issuedById: actorEmployeeId ?? null,
      },
    });
  });

  return {
    attempt: attemptView(attempt),
    // Shown to HR once. Never stored or returned again.
    credential: ch === "KIOSK" ? formatKioskCode(raw) : raw,
    expiresAt,
  };
}

export async function listAttempts({ tenantId, status, applicationId, jobRequisitionId, testId, limit = 100 }) {
  await settleOverdue(tenantId);
  const where = { tenantId };
  if (status) where.status = { in: String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) };
  if (applicationId) where.applicationId = Number(applicationId);
  if (testId) where.testId = Number(testId);
  if (jobRequisitionId) where.test = { jobRequisitionId: Number(jobRequisitionId) };
  const rows = await prisma.preInterviewAttempt.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: Math.min(Number(limit) || 100, 500),
    include: { test: { select: { title: true, passMarkPct: true, minCorrect: true, sections: true, jobRequisitionId: true } } },
  });
  const apps = await applicationContext(prisma, tenantId, [...new Set(rows.map((r) => r.applicationId))]);
  return rows.map((a) => {
    const app = apps.get(a.applicationId);
    return attemptView(a, {
      testTitle: a.test.title,
      passMarkPct: a.test.passMarkPct,
      passRule: passRuleOf(a.test),
      passLabel: passLabelOf(a.test),
      jobRequisitionId: a.test.jobRequisitionId,
      candidateName: candidateName(app?.candidate),
      role: app?.jobRequisition?.title ?? null,
      applicationStage: app?.stage ?? null,
    });
  });
}

export async function getAttempt({ tenantId, attemptId }) {
  let attempt = await prisma.preInterviewAttempt.findFirst({ where: { id: Number(attemptId), tenantId } });
  if (!attempt) throw fail("Attempt not found", 404);
  attempt = await tenantTransaction(prisma, (tx) => settleIfOverdue(tx, attempt));
  const [test, answers, apps] = await Promise.all([
    prisma.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId }, include: { questions: true } }),
    prisma.preInterviewAnswer.findMany({ where: { attemptId: attempt.id, tenantId } }),
    applicationContext(prisma, tenantId, [attempt.applicationId]),
  ]);
  const app = apps.get(attempt.applicationId);
  const byQuestion = new Map(answers.map((a) => [a.questionId, a]));
  const view = testView(test);
  return attemptView(attempt, {
    testTitle: test.title,
    passMarkPct: test.passMarkPct,
    passRule: view.passRule,
    passLabel: passLabelOf(test),
    minCorrect: view.minCorrect,
    sections: view.sections,
    candidateName: candidateName(app?.candidate),
    role: app?.jobRequisition?.title ?? null,
    questions: view.questions.map((q) => {
      const ans = byQuestion.get(q.id);
      return {
        ...q,
        answer: ans
          ? {
              selectedOptionId: ans.selectedOptionId,
              text: ans.text,
              awardedPoints: ans.awardedPoints,
              correct:
                q.kind === "MCQ"
                  ? ans.selectedOptionId === q.correctOptionId
                  : ans.awardedPoints == null
                    ? undefined
                    : answerCorrect(q, ans),
            }
          : null,
      };
    }),
  });
}

// HR marks the written answers. Every written question gets points (0 is fine);
// the attempt then passes or fails against the test's pass mark.
export async function scoreAttempt({ tenantId, actorEmployeeId, attemptId, scores, notes }) {
  await tenantTransaction(prisma, async (tx) => {
    const attempt = await tx.preInterviewAttempt.findFirst({ where: { id: Number(attemptId), tenantId } });
    if (!attempt) throw fail("Attempt not found", 404);
    if (attempt.status !== "AWAITING_REVIEW") throw fail("Only a submitted test awaiting review can be scored", 409);
    const test = await tx.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId }, include: { questions: true } });
    const written = test.questions.filter((q) => q.kind === "WRITTEN");
    const given = new Map((Array.isArray(scores) ? scores : []).map((s) => [Number(s?.questionId), Number(s?.points)]));
    let writtenScore = 0;
    for (const q of written) {
      const pts = given.get(q.id);
      if (!Number.isInteger(pts) || pts < 0 || pts > q.points)
        throw fail(`Give points from 0 to ${q.points} for question ${q.position}`, 422);
      writtenScore += pts;
      await tx.preInterviewAnswer.upsert({
        where: { attemptId_questionId: { attemptId: attempt.id, questionId: q.id } },
        create: { tenantId, attemptId: attempt.id, questionId: q.id, awardedPoints: pts },
        update: { awardedPoints: pts },
      });
    }
    const writtenMax = written.reduce((s, q) => s + q.points, 0);
    const total = (attempt.autoMax ?? 0) + writtenMax;
    const scorePct = total ? Math.round((((attempt.autoScore ?? 0) + writtenScore) / total) * 100) : 0;
    const answers = await tx.preInterviewAnswer.findMany({ where: { attemptId: attempt.id, tenantId } });
    const decision = decideAttempt(test, answers, scorePct);
    await tx.preInterviewAttempt.update({
      where: { id: attempt.id },
      data: {
        writtenScore,
        writtenMax,
        scorePct,
        correctCount: decision.correctCount,
        sectionResults: decision.sectionResults,
        status: decision.passed ? "PASSED" : "FAILED",
        reviewedById: actorEmployeeId ?? null,
        reviewedAt: new Date(),
        reviewNotes: notes ? String(notes).trim().slice(0, 4000) : null,
      },
    });
  });
  return getAttempt({ tenantId, attemptId });
}

// A failed (or expired) test does not have to end the application: HR can
// record why the interview should go ahead. The override opens the gate.
export async function overrideAttempt({ tenantId, actorEmployeeId, attemptId, reason }) {
  const why = String(reason || "").trim();
  if (why.length < 5) throw fail("Explain why the interview should go ahead", 422);
  const attempt = await prisma.preInterviewAttempt.findFirst({ where: { id: Number(attemptId), tenantId } });
  if (!attempt) throw fail("Attempt not found", 404);
  if (!["FAILED", "EXPIRED"].includes(attempt.status)) throw fail("Only a failed or expired test can be overridden", 409);
  if (attempt.overrideAt) throw fail("An override is already recorded for this test", 409);
  await prisma.preInterviewAttempt.update({
    where: { id: attempt.id },
    data: { overrideAt: new Date(), overrideById: actorEmployeeId ?? null, overrideReason: why.slice(0, 2000) },
  });
  return getAttempt({ tenantId, attemptId });
}

export async function revokeAttempt({ tenantId, attemptId }) {
  const attempt = await prisma.preInterviewAttempt.findFirst({ where: { id: Number(attemptId), tenantId } });
  if (!attempt) throw fail("Attempt not found", 404);
  if (!LIVE_ATTEMPT.includes(attempt.status)) throw fail("Only an unused or unfinished code can be revoked", 409);
  await prisma.preInterviewAttempt.update({ where: { id: attempt.id }, data: { status: "REVOKED" } });
  return getAttempt({ tenantId, attemptId });
}

// ─── gate + summaries ───────────────────────────────────────────────────────

const latestFirst = (a, b) => b.createdAt - a.createdAt;

function summarise(published, attempts, policy = DEFAULT_POLICY) {
  if (policy === "NOT_REQUIRED") return { required: false, cleared: true, status: "NOT_REQUIRED", policy };
  // A mandatory test that was never published still holds the interview back.
  if (!published)
    return policy === "REQUIRED"
      ? { required: true, cleared: false, status: "NO_TEST", policy }
      : { required: false, cleared: true, status: "NOT_REQUIRED", policy };
  const required = policy === "REQUIRED";
  const sorted = [...attempts].sort(latestFirst);
  const passed = sorted.find((a) => a.status === "PASSED");
  const overridden = sorted.find((a) => a.overrideAt);
  const latest = passed || overridden || sorted[0];
  return {
    required,
    policy,
    // An optional test is shown, but never holds the interview back.
    cleared: required ? Boolean(passed || overridden) : true,
    testId: published.id,
    testTitle: published.title,
    passMarkPct: published.passMarkPct,
    passLabel: passLabelOf(published),
    status: latest ? latest.status : "NOT_ISSUED",
    overridden: Boolean(!passed && overridden),
    attemptId: latest?.id ?? null,
    channel: latest?.channel ?? null,
    scorePct: latest?.scorePct ?? null,
    expiresAt: latest && LIVE_ATTEMPT.includes(latest.status) ? latest.expiresAt : null,
  };
}

// Test status per application, for the pipeline cards and interview panel.
export async function summariesForApplications(tenantId, applicationIds, db = prisma) {
  const ids = [...new Set((applicationIds || []).map(Number).filter(Boolean))];
  const out = new Map();
  if (!tenantId || !ids.length) return out;
  const apps = await db.application.findMany({ where: { id: { in: ids }, tenantId }, select: { id: true, jobRequisitionId: true } });
  const reqIds = [...new Set(apps.map((a) => a.jobRequisitionId))];
  const [tests, attempts] = await Promise.all([
    db.preInterviewTest.findMany({
      where: { tenantId, jobRequisitionId: { in: reqIds }, status: "PUBLISHED" },
      select: { id: true, title: true, passMarkPct: true, minCorrect: true, sections: true, jobRequisitionId: true },
    }),
    db.preInterviewAttempt.findMany({
      where: { tenantId, applicationId: { in: ids } },
      select: { id: true, applicationId: true, testId: true, status: true, channel: true, scorePct: true, overrideAt: true, expiresAt: true, createdAt: true },
    }),
  ]);
  const testByReq = new Map(tests.map((t) => [t.jobRequisitionId, t]));
  const policies = await policiesForRequisitions(db, tenantId, reqIds);
  for (const app of apps) {
    const published = testByReq.get(app.jobRequisitionId);
    const own = attempts.filter((a) => a.applicationId === app.id && (!published || a.testId === published.id));
    out.set(app.id, summarise(published, own, policies.get(app.jobRequisitionId)));
  }
  return out;
}

// Throws 409 when the application may not move to interview yet. Only the move
// INTO interview is gated: an application already at interview or beyond (a
// follow-up round, or a test published mid-process) is never pulled back.
export async function assertInterviewGate(db, tenantId, applicationId) {
  if (applicationId == null || !tenantId) return;
  const app = await db.application.findFirst({ where: { id: Number(applicationId), tenantId }, select: { stage: true } });
  if (!app || ["interview", "offer", "hired", "rejected"].includes(app.stage)) return;
  const summary = (await summariesForApplications(tenantId, [applicationId], db)).get(Number(applicationId));
  if (!summary || summary.cleared) return;
  const why = {
    NO_TEST: "This position needs a pre-interview test. Publish one for the requisition first.",
    NOT_ISSUED: "Issue the pre-interview test first.",
    ISSUED: "The candidate has not taken the pre-interview test yet.",
    IN_PROGRESS: "The candidate is taking the pre-interview test now.",
    AWAITING_REVIEW: "Score the written answers of the pre-interview test first.",
    FAILED: "The candidate did not pass the pre-interview test. Record an override to interview anyway.",
    EXPIRED: "The pre-interview test code expired unused. Issue a new one, or record an override.",
    REVOKED: "The pre-interview test code was revoked. Issue a new one.",
  }[summary.status];
  throw Object.assign(fail(`Interview blocked: ${why || "the pre-interview test is not cleared."}`, 409), {
    code: "HR-REC-TEST-GATE",
  });
}

// ─── candidate (public kiosk tools) ─────────────────────────────────────────

// Resolve a credential to its attempt, then run `fn` inside that attempt's
// tenant. The lookup is the only SYSTEM read: by the unique credential hash.
async function withCredential(credential, fn) {
  const normalised = normaliseCredential(credential);
  if (normalised.length < CODE_LENGTH) throw fail(INVALID_CREDENTIAL, 403);
  const hash = hashCredential(normalised);
  // Awaited INSIDE the system context: a Prisma query only runs when awaited,
  // so returning the bare promise would run it outside (and be refused).
  const found = await mcpCtx.run({ system: true }, async () =>
    await prisma.preInterviewAttempt.findUnique({ where: { credentialHash: hash }, select: { id: true, tenantId: true } }),
  );
  if (!found) throw fail(INVALID_CREDENTIAL, 403);
  const ctx = { user: { tenantId: found.tenantId, userId: null, isAdmin: false }, permissions: [], publicKiosk: true };
  return mcpCtx.run(ctx, async () =>
    await tenantTransaction(prisma, async (tx) => {
      let attempt = await tx.preInterviewAttempt.findFirst({ where: { id: found.id, tenantId: found.tenantId } });
      attempt = await settleIfOverdue(tx, attempt);
      return fn(tx, attempt, found.tenantId);
    }),
  );
}

// Everything the candidate is allowed to know. No ids beyond question ids, no
// tenant, no score, no correct answers.
async function candidateView(tx, attempt, tenantId, { includeQuestions }) {
  const [test, app] = await Promise.all([
    tx.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId }, include: { questions: true } }),
    tx.application.findFirst({
      where: { id: attempt.applicationId, tenantId },
      select: { candidate: { select: { firstName: true } }, jobRequisition: { select: { title: true } } },
    }),
  ]);
  const state =
    attempt.status === "ISSUED" ? "READY"
      : attempt.status === "IN_PROGRESS" ? "IN_PROGRESS"
        : ["AWAITING_REVIEW", "PASSED", "FAILED"].includes(attempt.status) ? "SUBMITTED"
          : "CLOSED";
  if (state === "CLOSED") throw fail(INVALID_CREDENTIAL, 403);
  const view = {
    state,
    candidateFirstName: app?.candidate?.firstName ?? null,
    role: app?.jobRequisition?.title ?? null,
    test: {
      title: test.title,
      instructions: test.instructions,
      durationMinutes: test.durationMinutes,
      questionCount: test.questions.length,
      // Names and answer quotas only: never how many must be correct.
      sections: sectionsOf(test).map((s) => ({
        key: s.key,
        name: s.name,
        answerCount: s.answerCount ?? null,
        questionCount: test.questions.filter((q) => q.sectionKey === s.key).length,
      })),
    },
    startedAt: attempt.startedAt,
    deadlineAt: attempt.deadlineAt,
    submittedAt: attempt.submittedAt,
    serverNow: new Date(),
  };
  if (includeQuestions && state === "IN_PROGRESS") {
    const answers = await tx.preInterviewAnswer.findMany({ where: { attemptId: attempt.id, tenantId } });
    const byQ = new Map(answers.map((a) => [a.questionId, a]));
    view.questions = testView(test, { withAnswers: false }).questions.map((q) => ({
      ...q,
      saved: byQ.has(q.id) ? { selectedOptionId: byQ.get(q.id).selectedOptionId, text: byQ.get(q.id).text } : null,
    }));
  }
  return view;
}

export const openForCandidate = ({ credential }) =>
  withCredential(credential, (tx, attempt, tenantId) => candidateView(tx, attempt, tenantId, { includeQuestions: true }));

export const startForCandidate = ({ credential }) =>
  withCredential(credential, async (tx, attempt, tenantId) => {
    if (attempt.status === "ISSUED") {
      const test = await tx.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId }, select: { durationMinutes: true, status: true } });
      if (test.status !== "PUBLISHED") throw fail(INVALID_CREDENTIAL, 403);
      const now = new Date();
      attempt = await tx.preInterviewAttempt.update({
        where: { id: attempt.id },
        data: { status: "IN_PROGRESS", startedAt: now, deadlineAt: new Date(now.getTime() + test.durationMinutes * 60000) },
      });
    }
    return candidateView(tx, attempt, tenantId, { includeQuestions: true });
  });

export const answerForCandidate = ({ credential, questionId, selectedOptionId, text }) =>
  withCredential(credential, async (tx, attempt, tenantId) => {
    if (attempt.status !== "IN_PROGRESS") throw fail("This test is no longer open for answers.", 409);
    const q = await tx.preInterviewQuestion.findFirst({ where: { id: Number(questionId), testId: attempt.testId, tenantId } });
    if (!q) throw fail("Question not found", 404);
    const data = { selectedOptionId: null, text: null };
    const giving = q.kind === "MCQ" ? Boolean(selectedOptionId) : Boolean(text && String(text).trim());
    if (giving && q.sectionKey) await assertWithinQuota(tx, attempt, tenantId, q);
    if (q.kind === "MCQ") {
      const choice = selectedOptionId == null || selectedOptionId === "" ? null : String(selectedOptionId);
      if (choice && !normaliseOptions(q.options).some((o) => o.id === choice)) throw fail("Choose one of the answers shown", 422);
      data.selectedOptionId = choice;
    } else {
      const clean = text == null ? null : String(text).slice(0, 20000);
      data.text = clean;
    }
    await tx.preInterviewAnswer.upsert({
      where: { attemptId_questionId: { attemptId: attempt.id, questionId: q.id } },
      create: { tenantId, attemptId: attempt.id, questionId: q.id, ...data },
      update: data,
    });
    return { saved: true, questionId: q.id, serverNow: new Date(), deadlineAt: attempt.deadlineAt };
  });

// "Answer any N" in a section: an answer to one more question is refused until
// the candidate clears another one.
async function assertWithinQuota(tx, attempt, tenantId, q) {
  const test = await tx.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId }, select: { sections: true } });
  const section = sectionsOf(test).find((s) => s.key === q.sectionKey);
  if (!section?.answerCount) return;
  const others = await tx.preInterviewQuestion.findMany({
    where: { testId: attempt.testId, tenantId, sectionKey: section.key },
    select: { id: true },
  });
  const ids = others.map((o) => o.id).filter((id) => id !== q.id);
  if (!ids.length) return;
  const given = await tx.preInterviewAnswer.findMany({
    where: { attemptId: attempt.id, tenantId, questionId: { in: ids } },
  });
  if (given.filter(answered).length >= section.answerCount)
    throw fail(
      `In "${section.name}" you can answer only ${section.answerCount} question${section.answerCount === 1 ? "" : "s"}. Clear one of your answers there first.`,
      422,
    );
}

export const submitForCandidate = ({ credential }) =>
  withCredential(credential, async (tx, attempt, tenantId) => {
    if (attempt.status === "IN_PROGRESS") attempt = await finaliseAttempt(tx, attempt, new Date());
    if (attempt.status === "ISSUED") throw fail("Start the test before submitting it.", 409);
    return candidateView(tx, attempt, tenantId, { includeQuestions: false });
  });

// Close an in-progress attempt: score the multiple-choice answers, and either
// decide (no written questions) or hand it to HR for review.
async function finaliseAttempt(tx, attempt, now) {
  const [test, answers] = await Promise.all([
    tx.preInterviewTest.findFirst({ where: { id: attempt.testId, tenantId: attempt.tenantId }, include: { questions: true } }),
    tx.preInterviewAnswer.findMany({ where: { attemptId: attempt.id, tenantId: attempt.tenantId } }),
  ]);
  const byQ = new Map(answers.map((a) => [a.questionId, a]));
  let autoScore = 0;
  let autoMax = 0;
  let writtenMax = 0;
  for (const q of test.questions) {
    if (q.kind === "WRITTEN") {
      writtenMax += q.points;
      continue;
    }
    autoMax += q.points;
    const ans = byQ.get(q.id);
    const pts = ans && ans.selectedOptionId && ans.selectedOptionId === q.correctOptionId ? q.points : 0;
    autoScore += pts;
    if (ans) await tx.preInterviewAnswer.update({ where: { id: ans.id }, data: { awardedPoints: pts } });
  }
  const data = { submittedAt: now, autoScore, autoMax, writtenMax };
  if (writtenMax === 0) {
    data.scorePct = autoMax ? Math.round((autoScore / autoMax) * 100) : 0;
    const marked = answers.map((a) => {
      const q = test.questions.find((x) => x.id === a.questionId);
      return { ...a, awardedPoints: q && a.selectedOptionId === q.correctOptionId ? q.points : 0 };
    });
    const decision = decideAttempt(test, marked, data.scorePct);
    data.correctCount = decision.correctCount;
    data.sectionResults = decision.sectionResults;
    data.status = decision.passed ? "PASSED" : "FAILED";
  } else {
    data.status = "AWAITING_REVIEW";
  }
  return tx.preInterviewAttempt.update({ where: { id: attempt.id }, data });
}

export const __test = {
  summarise,
  validateQuestions,
  assertPublishable,
  newKioskCode,
  formatKioskCode,
  FINAL_ATTEMPT,
  cleanRules,
  answerCorrect,
};
