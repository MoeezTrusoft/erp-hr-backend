// HR-REC-GUIDE Sprint 2 (B10, B11): pre-interview test rules (guide 6.1, 6.5),
// Form F13 (test day record) and Form F14 (test approval).
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

process.env.HR_KIOSK_CREDENTIAL_SECRET = "unit-test-kiosk-secret";

const T = "11111111-1111-1111-1111-111111111111";
let tables;
let seq;
const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (k === "OR") return v.some((w) => matches(row, w));
    if (k === "test") return matches(tables.preInterviewTest.find((t) => t.id === row.testId) || {}, v);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("lt" in v) return row[k] < v.lt;
      if ("gte" in v) return row[k] >= v.gte;
      if ("not" in v) return row[k] !== v.not;
    }
    return row[k] === v;
  });
function withRelations(row, include, relations) {
  if (!include) return { ...row };
  const out = { ...row };
  for (const key of Object.keys(include)) if (relations[key]) out[key] = relations[key](row);
  return out;
}
const model = (name, relations = {}) => ({
  findFirst: jest.fn(async ({ where, include, select } = {}) => {
    const row = tables[name].find((r) => matches(r, where));
    return row ? withRelations(row, include || select, relations) : null;
  }),
  findUnique: jest.fn(async ({ where }) => tables[name].find((r) => matches(r, where)) ?? null),
  findMany: jest.fn(async ({ where, include, select } = {}) =>
    tables[name].filter((r) => matches(r, where)).map((r) => withRelations(r, include || select, relations)),
  ),
  create: jest.fn(async ({ data }) => {
    const row = { id: ++seq, createdAt: new Date(Date.now() + seq), status: data.status ?? (name === "preInterviewTest" ? "DRAFT" : "ISSUED"), ...data };
    tables[name].push(row);
    return row;
  }),
  createMany: jest.fn(async ({ data }) => {
    for (const d of data) tables[name].push({ id: ++seq, ...d });
    return { count: data.length };
  }),
  update: jest.fn(async ({ where, data }) => Object.assign(tables[name].find((r) => r.id === where.id), data)),
  updateMany: jest.fn(async ({ where, data }) => {
    const rows = tables[name].filter((r) => matches(r, where));
    rows.forEach((r) => Object.assign(r, data));
    return { count: rows.length };
  }),
  deleteMany: jest.fn(async ({ where }) => {
    tables[name] = tables[name].filter((r) => !matches(r, where));
  }),
  upsert: jest.fn(async ({ where, create, update }) => {
    const key = where.attemptId_questionId;
    const row = tables[name].find((r) => r.attemptId === key.attemptId && r.questionId === key.questionId);
    if (row) return Object.assign(row, update);
    const created = { id: ++seq, ...create };
    tables[name].push(created);
    return created;
  }),
  groupBy: jest.fn(async () => []),
});
const db = {
  preInterviewTest: model("preInterviewTest", { questions: (t) => tables.preInterviewQuestion.filter((q) => q.testId === t.id) }),
  preInterviewQuestion: model("preInterviewQuestion"),
  preInterviewAttempt: model("preInterviewAttempt", { test: (a) => tables.preInterviewTest.find((t) => t.id === a.testId) }),
  preInterviewAnswer: model("preInterviewAnswer"),
  jobRequisition: model("jobRequisition"),
  position: model("position"),
  application: model("application", {
    candidate: () => ({ firstName: "Ayesha", lastName: "Khan", email: "x@example.test" }),
    jobRequisition: () => ({ title: "QA Engineer" }),
  }),
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/lib/rlsTenant.js", () => ({ tenantTransaction: async (_p, fn) => fn(db) }));
jest.unstable_mockModule("../../src/utils/logs.js", () => ({ logAction: jest.fn(async () => null) }));

const svc = await import("../../src/services/preInterviewTest.service.js");
const guide = await import("../../src/services/testGuide.service.js");
const rules = await import("../../src/services/testGuideRules.js");
const { mcpCtx } = await import("../../src/mcp/context.js");
const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, isAdmin: true }, permissions: [] }, fn);

const mcq = (prompt, correct = "b") => ({
  kind: "MCQ",
  prompt: `Question ${prompt}`,
  points: 1,
  options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Beta" }, { id: "c", text: "Gamma" }],
  correctOptionId: correct,
});
const writerA = { employeeId: 11, userId: "21", name: "Sara (writer)" };
const reviewerB = { employeeId: 12, userId: "22", name: "Bilal (reviewer)" };
const hm = { employeeId: 13, userId: "23", name: "Hiring manager" };
const hr = { employeeId: 14, userId: "24", name: "HR lead" };
const allChecks = Object.fromEntries(rules.APPROVAL_CHECKS.map((c) => [c.key, true]));

beforeEach(() => {
  seq = 100;
  tables = {
    preInterviewTest: [],
    preInterviewQuestion: [],
    preInterviewAttempt: [],
    preInterviewAnswer: [],
    jobRequisition: [
      { id: 7, tenantId: T, title: "QA Engineer", status: "APPROVED", positionId: 3, roleScorecard: null },
      { id: 8, tenantId: T, title: "QA Engineer (second opening)", status: "APPROVED", positionId: 3, roleScorecard: null },
    ],
    position: [{ id: 3, tenantId: T, title: "QA Engineer", kioskTestPolicy: "REQUIRED" }],
    application: [
      { id: 50, tenantId: T, jobRequisitionId: 7, candidateId: 900, stage: "screening", status: "open" },
      { id: 51, tenantId: T, jobRequisitionId: 7, candidateId: 900, stage: "applied", status: "open" },
      { id: 52, tenantId: T, jobRequisitionId: 8, candidateId: 900, stage: "screening", status: "open" },
    ],
  };
});

/** A published two-question test passed on 60%, borderline from 50%. */
async function percentTest({ borderlinePct = 50, req = 7 } = {}) {
  const t = await asHr(() =>
    svc.saveTest({ tenantId: T, jobRequisitionId: req, title: "QA basics", durationMinutes: 20, passMarkPct: 60, borderlinePct, minCorrect: 2, questions: [mcq("Q1", "b"), mcq("Q2", "a")] }),
  );
  return asHr(() => svc.publishTest({ tenantId: T, testId: t.id }));
}

/** Take the test with `right` answers correct out of two. */
async function take(applicationId, right, issue = {}) {
  const { credential, attempt } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId, channel: "KIOSK", ...issue }));
  const s = await svc.startForCandidate({ credential });
  const [q1, q2] = s.questions;
  await svc.answerForCandidate({ credential, questionId: q1.id, selectedOptionId: right >= 1 ? "b" : "c" });
  await svc.answerForCandidate({ credential, questionId: q2.id, selectedOptionId: right >= 2 ? "a" : "c" });
  await svc.submitForCandidate({ credential });
  return tables.preInterviewAttempt.find((a) => a.id === attempt.id);
}

describe("B10 pure rules", () => {
  it("places a result in its band (guide 6.5)", () => {
    const test = { borderlinePct: 50 };
    expect(rules.bandOf(test, { status: "PASSED", scorePct: 70 })).toBe("PASSED");
    expect(rules.bandOf(test, { status: "FAILED", scorePct: 55 })).toBe("BORDERLINE");
    expect(rules.bandOf(test, { status: "FAILED", scorePct: 49 })).toBe("BELOW");
    expect(rules.bandOf({ borderlinePct: null }, { status: "FAILED", scorePct: 55 })).toBe("BELOW");
    expect(rules.bandOf(test, { status: "EXPIRED" })).toBe("NOT_COMPLETED");
  });

  it("offers only the decisions the guide allows, plus a new code after a fault", () => {
    expect(rules.decisionsFor("PASSED")).toEqual(["INTERVIEW"]);
    expect(rules.decisionsFor("BORDERLINE")).toEqual(["INTERVIEW_WEAK"]);
    expect(rules.decisionsFor("BELOW")).toEqual(["RELEASE", "INTERVIEW_ANYWAY"]);
    expect(rules.decisionsFor("BELOW", { fault: true })).toContain("NEW_CODE");
    expect(rules.decisionsFor("NOT_COMPLETED")).toEqual(["NEW_CODE", "RELEASE"]);
  });

  it("adds up to 50% extra time", () => {
    expect(rules.allowedMinutes({ durationMinutes: 30 }, { dayRecord: { issue: { extraTimePct: 50 } } })).toBe(45);
    expect(rules.allowedMinutes({ durationMinutes: 30 }, { dayRecord: { issue: { extraTimePct: 90 } } })).toBe(45);
    expect(rules.allowedMinutes({ durationMinutes: 30 }, {})).toBe(30);
  });
});

describe("B10 test rules in the service", () => {
  it("keeps the borderline start below the pass mark", async () => {
    const t = await asHr(() =>
      svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "QA basics", borderlinePct: 50, minCorrect: 1, questions: [mcq("Q1"), mcq("Q2")] }),
    );
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: t.id }))).rejects.toThrow(/1 of 2 correct is 50%/);
  });

  it("a borderline result shows as borderline, and interviewing it needs the weak topics", async () => {
    await percentTest();
    const attempt = await take(50, 1);
    expect(attempt).toMatchObject({ status: "FAILED", scorePct: 50 });
    const summary = (await svc.summariesForApplications(T, [50], db)).get(50);
    expect(summary).toMatchObject({ band: "BORDERLINE", cleared: false, borderlinePct: 50 });
    await expect(asHr(() => svc.overrideAttempt({ tenantId: T, attemptId: attempt.id, reason: "Borderline result" }))).rejects.toMatchObject({
      code: "HR-REC-WEAK-TOPICS",
    });
    await asHr(() => svc.overrideAttempt({ tenantId: T, attemptId: attempt.id, reason: "Borderline result", weakTopics: ["SQL joins"] }));
    const after = (await svc.summariesForApplications(T, [50], db)).get(50);
    expect(after).toMatchObject({ cleared: true, weakTopics: ["SQL joins"] });
  });

  it("gives the agreed extra time on the clock and to the candidate", async () => {
    await percentTest();
    const { credential } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK", extraTimePct: 50 }));
    const started = await svc.startForCandidate({ credential });
    expect(started.test.durationMinutes).toBe(30);
    const row = tables.preInterviewAttempt[0];
    expect(row.deadlineAt - row.startedAt).toBe(30 * 60000);
    await expect(asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 51, channel: "KIOSK", extraTimePct: 60 }))).rejects.toThrow(
      /0 to 50%/,
    );
  });

  it("makes a retake for the same type of job wait 180 days unless a reason is given", async () => {
    await percentTest();
    await take(50, 0);
    await expect(asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 51, channel: "KIOSK" }))).rejects.toMatchObject({
      code: "HR-REC-RETAKE-WAIT",
    });
    const { attempt } = await asHr(() =>
      svc.issueAttempt({ tenantId: T, applicationId: 51, channel: "KIOSK", retakeReason: "Agreed by the HR lead after a complaint" }),
    );
    expect(attempt.dayRecord.issue).toMatchObject({ retakeReason: "Agreed by the HR lead after a complaint", previousAttempt: { status: "FAILED" } });
  });

  it("a different type of job is not a retake", async () => {
    tables.jobRequisition[0].roleScorecard = { roleType: "TECH_CREATIVE" };
    tables.jobRequisition[1].roleScorecard = { roleType: "SUPPORT" };
    await percentTest();
    await percentTest({ req: 8 });
    await take(50, 0);
    await expect(asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 52, channel: "KIOSK" }))).resolves.toHaveProperty("credential");
  });

  it("a pass for the same type of job stays valid for 90 days and clears the other application", async () => {
    tables.jobRequisition[0].roleScorecard = { roleType: "TECH_CREATIVE" };
    tables.jobRequisition[1].roleScorecard = { roleType: "TECH_CREATIVE" };
    await percentTest();
    await percentTest({ req: 8 });
    await take(50, 2);
    const carried = (await svc.summariesForApplications(T, [52], db)).get(52);
    expect(carried).toMatchObject({ cleared: true, band: "PASSED", carriedOver: { applicationId: 50, scorePct: 100 } });
    await expect(asHr(() => svc.assertInterviewGate(db, T, 52))).resolves.toBeUndefined();
    await expect(asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 52, channel: "KIOSK" }))).rejects.toMatchObject({
      code: "HR-REC-RESULT-VALID",
    });
  });
});

describe("B11 Form F13, test day record", () => {
  it("stores only the last four characters of the document", async () => {
    await percentTest();
    const { attempt } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    const base = { documentType: "CNIC", checks: { faceMatches: true, agreed: true, phoneAway: true } };
    await expect(
      asHr(() => guide.saveDayRecord({ tenantId: T, actor: hr, attemptId: attempt.id, part: "RECEPTION", reception: { ...base, last4: "4210112345671" } })),
    ).rejects.toMatchObject({ code: "HR-REC-F13-LAST4" });
    const saved = await asHr(() =>
      guide.saveDayRecord({ tenantId: T, actor: hr, attemptId: attempt.id, part: "RECEPTION", reception: { ...base, last4: "5671", testPc: "PC-2" } }),
    );
    expect(saved.dayRecord.reception).toMatchObject({ documentType: "CNIC", last4: "5671", testPc: "PC-2" });
  });

  it("the recruiter part waits for a result and offers the decisions for its band", async () => {
    await percentTest();
    const { attempt: issued } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    await expect(
      asHr(() => guide.saveDayRecord({ tenantId: T, actor: hr, attemptId: issued.id, part: "RECRUITER", recruiter: { decision: "INTERVIEW" } })),
    ).rejects.toMatchObject({ code: "HR-REC-F13-NO-RESULT" });
    await asHr(() => svc.revokeAttempt({ tenantId: T, attemptId: issued.id }));

    const attempt = await take(50, 0); // 0% = below the standard
    await expect(
      asHr(() => guide.saveDayRecord({ tenantId: T, actor: hr, attemptId: attempt.id, part: "RECRUITER", recruiter: { decision: "INTERVIEW" } })),
    ).rejects.toMatchObject({ code: "HR-REC-F13-DECISION" });
    await expect(
      asHr(() =>
        guide.saveDayRecord({ tenantId: T, actor: hr, attemptId: attempt.id, part: "RECRUITER", recruiter: { decision: "RELEASE", reason: "Below the standard on every topic" } }),
      ),
    ).rejects.toThrow(/reply is due/);
    const released = await asHr(() =>
      guide.saveDayRecord({
        tenantId: T,
        actor: hr,
        attemptId: attempt.id,
        part: "RECRUITER",
        recruiter: { decision: "RELEASE", reason: "Below the standard on every topic", replyDueOn: "2026-12-21", checks: { candidateTold: true } },
      }),
    );
    expect(released.dayRecord.recruiter).toMatchObject({ band: "BELOW", decision: "RELEASE", replyDueOn: "2026-12-21" });
    expect(released.overrideAt ?? null).toBeNull();
    await expect(
      asHr(() =>
        guide.saveDayRecord({ tenantId: T, actor: hr, attemptId: attempt.id, part: "RECRUITER", recruiter: { decision: "INTERVIEW_ANYWAY", reason: "Changed my mind about it" } }),
      ),
    ).rejects.toMatchObject({ code: "HR-REC-F13-LOCKED" });
  });

  it("interviewing a borderline candidate records the override with the weak topics", async () => {
    await percentTest();
    const attempt = await take(50, 1);
    const saved = await asHr(() =>
      guide.saveDayRecord({
        tenantId: T,
        actor: hr,
        attemptId: attempt.id,
        part: "RECRUITER",
        recruiter: { decision: "INTERVIEW_WEAK", weakTopics: ["Test plans", "SQL"], reason: "Borderline, strong on automation" },
      }),
    );
    expect(saved.overrideReason).toMatch(/^Borderline \(50%\)/);
    expect(saved.band).toBe("BORDERLINE");
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).resolves.toBeUndefined();
    expect((await svc.summariesForApplications(T, [50], db)).get(50).weakTopics).toEqual(["Test plans", "SQL"]);
  });
});

describe("B11 Form F14, test approval", () => {
  const guided = () => {
    tables.jobRequisition[0].roleScorecard = { mustHaves: [{ text: "Writes test plans", howChecked: "Test" }] };
  };
  const draft = () =>
    asHr(() =>
      svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "QA basics", durationMinutes: 20, passMarkPct: 60, borderlinePct: 50, minCorrect: 2, questions: [mcq("Q1"), mcq("Q2", "a")] }),
    );
  const form = { version: "v1", bankSize: 6, topics: [{ topic: "Test plans", mustHave: "Writes test plans", easy: 1, medium: 1, hard: 0 }], checks: allChecks };
  const sign = (testId, role, actor) => asHr(() => guide.saveTestApproval({ tenantId: T, actor, testId, action: "SIGN", role }));

  it("a guided requisition cannot publish a test until all four have signed", async () => {
    guided();
    const t = await draft();
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: t.id }))).rejects.toMatchObject({ code: "HR-REC-F14-REQUIRED" });
    await asHr(() => guide.saveTestApproval({ tenantId: T, actor: writerA, testId: t.id, action: "SAVE", approval: form }));
    await sign(t.id, "WRITER", writerA);
    await expect(sign(t.id, "REVIEWER", writerA)).rejects.toMatchObject({ code: "HR-REC-F14-SAME-PERSON" });
    await expect(sign(t.id, "HR", hr)).rejects.toMatchObject({ code: "HR-REC-F14-ORDER" });
    await sign(t.id, "REVIEWER", reviewerB);
    await sign(t.id, "HIRING_MANAGER", hm);
    const signed = await sign(t.id, "HR", hr);
    expect(signed.approval).toMatchObject({ complete: true, missing: [] });
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: t.id }))).resolves.toMatchObject({ status: "PUBLISHED" });
  });

  it("the reviewer ticks every check, and a changed question needs a new review", async () => {
    guided();
    const t = await draft();
    await asHr(() =>
      guide.saveTestApproval({ tenantId: T, actor: writerA, testId: t.id, action: "SAVE", approval: { ...form, checks: { ...allChecks, twoColleaguesTimed: false } } }),
    );
    await sign(t.id, "WRITER", writerA);
    await expect(sign(t.id, "REVIEWER", reviewerB)).rejects.toMatchObject({ code: "HR-REC-F14-CHECKS" });
    await asHr(() => guide.saveTestApproval({ tenantId: T, actor: writerA, testId: t.id, action: "SAVE", approval: form }));
    // Changing the form cleared the writer's signature.
    expect(tables.preInterviewTest.find((x) => x.id === t.id).approval.signoffs).toEqual({});
    await sign(t.id, "WRITER", writerA);
    await sign(t.id, "REVIEWER", reviewerB);
    await sign(t.id, "HIRING_MANAGER", hm);
    await sign(t.id, "HR", hr);

    await asHr(() =>
      svc.saveTest({ tenantId: T, testId: t.id, title: "QA basics", durationMinutes: 20, passMarkPct: 60, borderlinePct: 50, minCorrect: 2, questions: [mcq("Q1"), mcq("Q2 changed", "a")] }),
    );
    const changed = await asHr(() => svc.getTest({ tenantId: T, testId: t.id }));
    expect(changed.approval).toMatchObject({ complete: false, stale: true });
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: t.id }))).rejects.toThrow(/changed after the reviewer signed/);
  });

  it("a requisition without F1 must-haves publishes as before", async () => {
    const t = await draft();
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: t.id }))).resolves.toMatchObject({ status: "PUBLISHED" });
  });
});
