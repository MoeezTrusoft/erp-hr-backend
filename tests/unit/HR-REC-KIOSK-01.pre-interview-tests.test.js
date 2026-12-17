// HR-REC-KIOSK-01 — pre-interview tests: building, credentials, the candidate flow, scoring and the interview gate.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

process.env.HR_KIOSK_CREDENTIAL_SECRET = "unit-test-kiosk-secret";

// ── a tiny in-memory stand-in for the four tables + the two it reads ────────
const T = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
let tables;
let seq;
const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (k === "OR") return v.some((w) => matches(row, w));
    if (k === "test") return matches(tables.preInterviewTest.find((t) => t.id === row.testId) || {}, v);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("lt" in v) return row[k] < v.lt;
      if ("not" in v) return row[k] !== v.not;
    }
    return row[k] === v;
  });
const model = (name, relations = {}) => ({
  findFirst: jest.fn(async ({ where, include, select } = {}) => {
    include = include || select;
    const row = tables[name].find((r) => matches(r, where));
    return row ? withRelations(row, include, relations) : null;
  }),
  findUnique: jest.fn(async ({ where }) => tables[name].find((r) => matches(r, where)) ?? null),
  findMany: jest.fn(async ({ where, include, select } = {}) => tables[name].filter((r) => matches(r, where)).map((r) => withRelations(r, include || select, relations))),
  create: jest.fn(async ({ data }) => {
    if (name === "preInterviewAttempt" && tables[name].some((r) => r.credentialHash === data.credentialHash)) throw new Error("dup");
    const row = { id: ++seq, createdAt: new Date(Date.now() + seq), status: data.status ?? (name === "preInterviewTest" ? "DRAFT" : "ISSUED"), ...data };
    tables[name].push(row);
    return row;
  }),
  createMany: jest.fn(async ({ data }) => { for (const d of data) tables[name].push({ id: ++seq, ...d }); return { count: data.length }; }),
  update: jest.fn(async ({ where, data }) => Object.assign(tables[name].find((r) => r.id === where.id), data)),
  updateMany: jest.fn(async ({ where, data }) => {
    const rows = tables[name].filter((r) => matches(r, where));
    rows.forEach((r) => Object.assign(r, data));
    return { count: rows.length };
  }),
  deleteMany: jest.fn(async ({ where }) => { tables[name] = tables[name].filter((r) => !matches(r, where)); }),
  delete: jest.fn(async ({ where }) => { tables[name] = tables[name].filter((r) => r.id !== where.id); }),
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
function withRelations(row, include, relations) {
  if (!include) return { ...row };
  const out = { ...row };
  for (const key of Object.keys(include)) if (relations[key]) out[key] = relations[key](row);
  return out;
}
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

const svc = await import("../../src/services/preInterviewTest.service.js");
const { mcpCtx, buildContextFromHeaders, PUBLIC_KIOSK_TOOLS } = await import("../../src/mcp/context.js");
const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, isAdmin: true }, permissions: [] }, fn);

const mcq = (prompt, correct = "b", points = 1) => ({
  kind: "MCQ", prompt: `Question ${prompt}`, points,
  options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Beta" }, { id: "c", text: "Gamma" }],
  correctOptionId: correct,
});

beforeEach(() => {
  seq = 100;
  tables = {
    preInterviewTest: [], preInterviewQuestion: [], preInterviewAttempt: [], preInterviewAnswer: [],
    jobRequisition: [{ id: 7, tenantId: T, title: "QA Engineer", status: "APPROVED", positionId: 3 }],
    // The position says the test is mandatory, so it gates the interview.
    position: [{ id: 3, tenantId: T, title: "QA Engineer", kioskTestPolicy: "REQUIRED" }],
    application: [
      { id: 50, tenantId: T, jobRequisitionId: 7, stage: "screening", status: "open" },
      { id: 51, tenantId: T, jobRequisitionId: 7, stage: "applied", status: "open" },
      { id: 60, tenantId: OTHER, jobRequisitionId: 9, stage: "screening", status: "open" },
    ],
  };
});

// By default every question must be correct to pass.
async function publishedTest(questions = [mcq("Q1"), mcq("Q2", "a")], rules = { minCorrect: questions.length }) {
  const t = await asHr(() => svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "QA basics", durationMinutes: 20, questions, ...rules }));
  return asHr(() => svc.publishTest({ tenantId: T, testId: t.id }));
}

describe("building a test", () => {
  it("rejects a multiple-choice question whose correct answer is not one of its choices", () => {
    expect(() => svc.__test.validateQuestions([{ ...mcq("Q1"), correctOptionId: "z" }])).toThrow(/correct answer must be one of the choices/);
  });

  it("stores a written question's options as SQL NULL (the table's shape check rejects JSON null)", async () => {
    const { Prisma } = await import("@prisma/client");
    const [row] = svc.__test.validateQuestions([{ kind: "WRITTEN", prompt: "Describe a bug", points: 5 }]);
    expect(row.options).toBe(Prisma.DbNull);
  });

  it("lets a draft be incomplete but refuses to publish a question with no correct answer", async () => {
    const t = await asHr(() => svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "Draft", questions: [{ ...mcq("Q1"), correctOptionId: null }] }));
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: t.id }))).rejects.toThrow(/mark the correct answer/);
  });

  it("allows only one published test per requisition", async () => {
    await publishedTest();
    const second = await asHr(() => svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "Another", questions: [mcq("Q")], minCorrect: 1 }));
    await expect(asHr(() => svc.publishTest({ tenantId: T, testId: second.id }))).rejects.toThrow(/already the live test/);
  });

  it("keeps a published test read-only", async () => {
    const t = await publishedTest();
    await expect(asHr(() => svc.saveTest({ tenantId: T, testId: t.id, title: "Changed", questions: [] }))).rejects.toThrow(/Only a draft can be edited/);
  });
});

describe("credentials", () => {
  it("prints kiosk codes as XXXX-XXXX from an unambiguous alphabet, and accepts them typed loosely", () => {
    const code = svc.__test.newKioskCode();
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    const shown = svc.__test.formatKioskCode(code);
    expect(svc.hashCredential(` ${shown.toLowerCase()} `)).toBe(svc.hashCredential(code));
  });

  it("issues once, stores only a hash, and refuses a second open code for the same application", async () => {
    await publishedTest();
    const issued = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    expect(issued.credential).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(JSON.stringify(tables.preInterviewAttempt)).not.toContain(issued.credential.replace("-", ""));
    await expect(asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "REMOTE" }))).rejects.toThrow(/already has an open code/);
  });

  it("gives the same answer for an unknown code as for any other bad code", async () => {
    await expect(svc.openForCandidate({ credential: "ZZZZ-ZZZZ" })).rejects.toThrow(/not valid or has expired/);
    await expect(svc.openForCandidate({ credential: "abc" })).rejects.toThrow(/not valid or has expired/);
  });
});

describe("candidate flow", () => {
  it("auto-scores a multiple-choice test, never shows the score or answers, and decides at once", async () => {
    await publishedTest([mcq("Q1", "b"), mcq("Q2", "a")]);
    const { credential } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));

    const opened = await svc.openForCandidate({ credential });
    expect(opened).toMatchObject({ state: "READY", candidateFirstName: "Ayesha", role: "QA Engineer" });
    expect(opened.questions).toBeUndefined();

    const started = await svc.startForCandidate({ credential });
    expect(started.state).toBe("IN_PROGRESS");
    expect(JSON.stringify(started)).not.toMatch(/correctOptionId|tenantId|scorePct|applicationId/);

    const [q1, q2] = started.questions;
    await svc.answerForCandidate({ credential, questionId: q1.id, selectedOptionId: "b" });
    await svc.answerForCandidate({ credential, questionId: q2.id, selectedOptionId: "c" });
    const done = await svc.submitForCandidate({ credential });
    expect(done.state).toBe("SUBMITTED");
    expect(done).not.toHaveProperty("scorePct");

    const attempt = tables.preInterviewAttempt[0];
    expect(attempt).toMatchObject({ autoScore: 1, autoMax: 2, scorePct: 50, status: "FAILED" });
  });

  it("refuses answers after the clock has run out and closes the attempt with what was saved", async () => {
    await publishedTest([mcq("Q1", "b")]);
    const { credential } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "REMOTE" }));
    const started = await svc.startForCandidate({ credential });
    await svc.answerForCandidate({ credential, questionId: started.questions[0].id, selectedOptionId: "b" });
    tables.preInterviewAttempt[0].deadlineAt = new Date(Date.now() - 5 * 60000);
    await expect(svc.answerForCandidate({ credential, questionId: started.questions[0].id, selectedOptionId: "a" })).rejects.toThrow(/no longer open/);
    expect(tables.preInterviewAttempt[0]).toMatchObject({ status: "PASSED", scorePct: 100 });
  });

  it("sends a test with written answers to HR; a typed answer with half its points or more counts as correct", async () => {
    await publishedTest([mcq("Q1", "b", 2), { kind: "WRITTEN", prompt: "Describe a bug you found", points: 8 }]);
    const { credential, attempt } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    const s = await svc.startForCandidate({ credential });
    await svc.answerForCandidate({ credential, questionId: s.questions[0].id, selectedOptionId: "b" });
    await svc.answerForCandidate({ credential, questionId: s.questions[1].id, text: "A race in the payroll export" });
    await svc.submitForCandidate({ credential });
    expect(tables.preInterviewAttempt[0].status).toBe("AWAITING_REVIEW");

    await expect(asHr(() => svc.scoreAttempt({ tenantId: T, attemptId: attempt.id, scores: [] }))).rejects.toThrow(/Give points from 0 to 8/);
    const scored = await asHr(() => svc.scoreAttempt({ tenantId: T, attemptId: attempt.id, scores: [{ questionId: s.questions[1].id, points: 5 }] }));
    expect(scored).toMatchObject({ status: "PASSED", scorePct: 70, writtenScore: 5, writtenMax: 8, correctCount: 2 });
  });
});

describe("how many must be correct", () => {
  const twenty = () => Array.from({ length: 20 }, (_, i) => mcq(`Q${i + 1}`, "b"));

  async function take(answers, rules, questions = twenty()) {
    await publishedTest(questions, rules);
    const { credential } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    const s = await svc.startForCandidate({ credential });
    for (const [i, choice] of answers.entries())
      if (choice) await svc.answerForCandidate({ credential, questionId: s.questions[i].id, selectedOptionId: choice });
    await svc.submitForCandidate({ credential });
    return { attempt: tables.preInterviewAttempt[0], s, credential };
  }

  it("whole test: 12 of 20 correct passes, 11 fails, whatever the percentage", async () => {
    const twelve = Array.from({ length: 20 }, (_, i) => (i < 12 ? "b" : "a"));
    const { attempt } = await take(twelve, { minCorrect: 12 });
    expect(attempt).toMatchObject({ status: "PASSED", correctCount: 12, scorePct: 60 });

    tables.preInterviewTest = [];
    tables.preInterviewAttempt = [];
    tables.preInterviewAnswer = [];
    const eleven = Array.from({ length: 20 }, (_, i) => (i < 11 ? "b" : "a"));
    expect((await take(eleven, { minCorrect: 12 })).attempt).toMatchObject({ status: "FAILED", correctCount: 11 });
  });

  it("sections: every section's count must be met, and an answer quota caps how many can be answered", async () => {
    const sections = [
      { key: "s1", name: "Basics", minCorrect: 2 },
      { key: "s2", name: "Pick two", answerCount: 2, minCorrect: 1 },
    ];
    const questions = [
      { ...mcq("A1"), sectionKey: "s1" },
      { ...mcq("A2"), sectionKey: "s1" },
      { ...mcq("A3"), sectionKey: "s1" },
      ...Array.from({ length: 5 }, (_, i) => ({ ...mcq(`B${i + 1}`), sectionKey: "s2" })),
    ];
    await publishedTest(questions, { sections });
    const { credential } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    const s = await svc.startForCandidate({ credential });
    expect(s.test.sections).toEqual([
      { key: "s1", name: "Basics", answerCount: null, questionCount: 3 },
      { key: "s2", name: "Pick two", answerCount: 2, questionCount: 5 },
    ]);
    expect(JSON.stringify(s.test.sections)).not.toMatch(/minCorrect/);
    const q = s.questions;
    await svc.answerForCandidate({ credential, questionId: q[0].id, selectedOptionId: "b" });
    await svc.answerForCandidate({ credential, questionId: q[1].id, selectedOptionId: "b" });
    await svc.answerForCandidate({ credential, questionId: q[3].id, selectedOptionId: "a" });
    await svc.answerForCandidate({ credential, questionId: q[4].id, selectedOptionId: "b" });
    // A third answer in "Pick two" is refused until one is cleared.
    await expect(svc.answerForCandidate({ credential, questionId: q[5].id, selectedOptionId: "b" })).rejects.toThrow(
      /you can answer only 2 questions/,
    );
    await svc.answerForCandidate({ credential, questionId: q[3].id, selectedOptionId: null });
    await svc.answerForCandidate({ credential, questionId: q[5].id, selectedOptionId: "b" });
    await svc.submitForCandidate({ credential });

    const attempt = tables.preInterviewAttempt[0];
    expect(attempt).toMatchObject({ status: "PASSED", correctCount: 4 });
    expect(attempt.sectionResults).toEqual([
      { key: "s1", name: "Basics", total: 3, answerCount: null, answered: 2, correct: 2, minCorrect: 2, met: true },
      { key: "s2", name: "Pick two", total: 5, answerCount: 2, answered: 2, correct: 2, minCorrect: 1, met: true },
    ]);
  });

  it("fails when one section misses its count, even if the total is high", async () => {
    const sections = [
      { key: "s1", name: "Core", minCorrect: 2 },
      { key: "s2", name: "Extra", minCorrect: 0 },
    ];
    const questions = [
      { ...mcq("A1"), sectionKey: "s1" },
      { ...mcq("A2"), sectionKey: "s1" },
      ...Array.from({ length: 4 }, (_, i) => ({ ...mcq(`B${i + 1}`), sectionKey: "s2" })),
    ];
    const { attempt } = await take(["b", "a", "b", "b", "b", "b"], { sections }, questions);
    expect(attempt).toMatchObject({ status: "FAILED", correctCount: 5 });
    expect(attempt.sectionResults.map((r) => r.met)).toEqual([false, true]);
  });

  it("refuses to publish without a pass rule, or with numbers that cannot fit", async () => {
    const save = (rules, questions = [mcq("Q1"), mcq("Q2")]) =>
      asHr(() => svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "Rules", questions, ...rules }));
    const publish = async (rules, questions) => {
      const t = await save(rules, questions);
      return asHr(() => svc.publishTest({ tenantId: T, testId: t.id }));
    };
    await expect(publish({})).rejects.toThrow(/Set how many questions must be correct to pass/);
    await expect(publish({ minCorrect: 3 })).rejects.toThrow(/3 correct is more than the 2 questions/);
    await expect(
      publish({ sections: [{ key: "s1", name: "One", answerCount: 3, minCorrect: 1 }] }, [
        { ...mcq("Q1"), sectionKey: "s1" },
        { ...mcq("Q2"), sectionKey: "s1" },
      ]),
    ).rejects.toThrow(/can't answer 3 of only 2/);
    await expect(
      publish({ sections: [{ key: "s1", name: "One", answerCount: 1, minCorrect: 2 }] }, [
        { ...mcq("Q1"), sectionKey: "s1" },
        { ...mcq("Q2"), sectionKey: "s1" },
      ]),
    ).rejects.toThrow(/2 correct is more than the 1 questions/);
    await expect(
      save({ sections: [{ key: "s1", name: "One", minCorrect: 1 }] }, [{ ...mcq("Q1"), sectionKey: "zz" }]),
    ).rejects.toThrow(/put it in one of the sections/);
  });

  it("counts a typed answer as correct from half its points", () => {
    const q = { kind: "WRITTEN", points: 8 };
    expect(svc.__test.answerCorrect(q, { awardedPoints: 4 })).toBe(true);
    expect(svc.__test.answerCorrect(q, { awardedPoints: 3 })).toBe(false);
    expect(svc.__test.answerCorrect(q, null)).toBe(false);
  });
});

describe("interview gate", () => {
  it("holds the interview back when the position makes the test mandatory but none is published", async () => {
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).rejects.toThrow(/needs a pre-interview test/);
  });

  it("does nothing when the position's test is optional and none is published", async () => {
    tables.position[0].kioskTestPolicy = "OPTIONAL";
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).resolves.toBeUndefined();
  });

  it("an optional test can be issued and taken, but never blocks the interview", async () => {
    tables.position[0].kioskTestPolicy = "OPTIONAL";
    await publishedTest([mcq("Q1", "b")]);
    const { credential } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    const s = await svc.startForCandidate({ credential });
    await svc.answerForCandidate({ credential, questionId: s.questions[0].id, selectedOptionId: "a" });
    await svc.submitForCandidate({ credential });
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).resolves.toBeUndefined();
    const summary = (await svc.summariesForApplications(T, [50], db)).get(50);
    expect(summary).toMatchObject({ policy: "OPTIONAL", required: false, cleared: true, status: "FAILED" });
  });

  it("a position that needs no test cannot get one, and issues no codes", async () => {
    const t = await publishedTest();
    tables.position[0].kioskTestPolicy = "NOT_REQUIRED";
    await expect(
      asHr(() => svc.saveTest({ tenantId: T, jobRequisitionId: 7, title: "Another", questions: [mcq("Q1")] })),
    ).rejects.toThrow(/does not use a pre-interview test/);
    await expect(asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }))).rejects.toThrow(
      /does not use a pre-interview test/,
    );
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).resolves.toBeUndefined();
    expect(t.status).toBe("PUBLISHED");
  });

  it("blocks the move to interview until the test is passed, and an override opens it", async () => {
    await publishedTest([mcq("Q1", "b")]);
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).rejects.toMatchObject({ status: 409, code: "HR-REC-TEST-GATE" });

    const { credential, attempt } = await asHr(() => svc.issueAttempt({ tenantId: T, applicationId: 50, channel: "KIOSK" }));
    const s = await svc.startForCandidate({ credential });
    await svc.answerForCandidate({ credential, questionId: s.questions[0].id, selectedOptionId: "a" });
    await svc.submitForCandidate({ credential });
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).rejects.toThrow(/did not pass/);

    await asHr(() => svc.overrideAttempt({ tenantId: T, attemptId: attempt.id, reason: "Strong referral, test taken on a broken kiosk" }));
    await expect(asHr(() => svc.assertInterviewGate(db, T, 50))).resolves.toBeUndefined();
  });

  it("never pulls back an application that is already at interview", async () => {
    await publishedTest();
    tables.application[1].stage = "interview";
    await expect(asHr(() => svc.assertInterviewGate(db, T, 51))).resolves.toBeUndefined();
  });

  it("summarises the latest result for the pipeline card", () => {
    const pub = { id: 1, title: "T", passMarkPct: 60 };
    const now = Date.now();
    const s = svc.__test.summarise(
      pub,
      [
        { id: 1, status: "FAILED", scorePct: 40, createdAt: new Date(now - 1000) },
        { id: 2, status: "PASSED", scorePct: 80, createdAt: new Date(now) },
      ],
      "REQUIRED",
    );
    expect(s).toMatchObject({ required: true, cleared: true, status: "PASSED", scorePct: 80 });
    expect(svc.__test.summarise(null, [])).toMatchObject({ required: false, cleared: true });
  });
});

describe("public MCP context", () => {
  const req = (name, claims = { sub: "gateway" }) => ({
    headers: {},
    internalService: { claims },
    user: { tenantId: T, userId: 9 },
    body: { method: "tools/call", params: { name } },
  });

  it("runs only the four candidate tools without a user, and drops any identity the request carried", () => {
    expect([...PUBLIC_KIOSK_TOOLS].sort()).toEqual(["hr_kiosk_test_answer", "hr_kiosk_test_open", "hr_kiosk_test_start", "hr_kiosk_test_submit"]);
    const ctx = buildContextFromHeaders(req("hr_kiosk_test_open"));
    expect(ctx).toMatchObject({ user: null, publicKiosk: true, permissions: [] });
  });

  it("still requires the gateway's verified service identity", () => {
    expect(() => buildContextFromHeaders({ ...req("hr_kiosk_test_open"), internalService: undefined, user: undefined })).toThrow(/Unauthenticated/);
  });
});
