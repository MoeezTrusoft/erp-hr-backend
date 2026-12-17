// HR-REC-GUIDE Sprint 2: Form F3 (CV screening checklist, guide 4.2) and
// Form F4 (HR phone screen, guide 5) on an application.
import { jest } from "@jest/globals";

const apps = new Map();
const pool = [];
let gateBlocked = false;
const T = "11111111-1111-4111-8111-111111111111";

const matchesPath = (row, filter) =>
  Object.entries(filter).every(([field, cond]) => {
    if (cond && typeof cond === "object" && Array.isArray(cond.path)) return row[field]?.[cond.path[0]] === cond.equals;
    if (field === "tenantId") return true;
    return row[field] === cond;
  });

const db = {
  application: {
    findFirst: jest.fn(async ({ where }) => apps.get(Number(where.id)) ?? null),
    findMany: jest.fn(async ({ where }) => [...apps.values()].filter((a) => matchesPath(a, where))),
    count: jest.fn(async ({ where }) => [...apps.values()].filter((a) => matchesPath(a, where)).length),
    update: jest.fn(async ({ where, data }) => Object.assign(apps.get(Number(where.id)), data)),
  },
  talentPool: {
    findFirst: jest.fn(async ({ where }) => pool.find((p) => p.candidateId === where.candidateId && p.poolName === where.poolName) ?? null),
    create: jest.fn(async ({ data }) => (pool.push(data), data)),
  },
};
jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/utils/logs.js", () => ({ logAction: jest.fn(async () => null) }));
jest.unstable_mockModule("../../src/services/preInterviewTest.service.js", () => ({
  assertInterviewGate: jest.fn(async () => {
    if (gateBlocked) throw Object.assign(new Error("Interview blocked"), { code: "HR-REC-TEST-GATE" });
  }),
}));

const svc = await import("../../src/services/screeningForms.service.js");

const F1 = {
  mustHaves: [
    { text: "Node.js APIs in production", howChecked: "CV, then technical round" },
    { text: "PostgreSQL", howChecked: "CV and phone" },
  ],
  roleType: "TECH_CREATIVE",
  terms: { hoursAndDays: "6 pm to 3 am, Monday to Friday", location: "Karachi", workMode: "ONSITE", payMin: 150000, payMax: 220000 },
  roleQuestion: "Tell us about a bug you fixed.",
};

let nextId = 1;
const makeApp = (over = {}) => {
  const id = nextId++;
  apps.set(id, {
    id,
    stage: "applied",
    status: "open",
    candidateId: 100 + id,
    jobRequisitionId: 6,
    applicationDetails: { expectedSalary: 180000, guide: { canWorkHours: "YES", answerOne: "Built an API" } },
    consent: { talentPool: false },
    aiOptOut: false,
    screeningFlags: [],
    matchScore: 72,
    cvScreen: null,
    phoneScreen: null,
    closeReasonCode: null,
    closeReasonNote: null,
    candidate: { id: 100 + id, firstName: "Sara", lastName: "Khan", email: "sara@example.com", phone: null },
    jobRequisition: { id: 6, title: "Backend Developer", roleScorecard: F1 },
    ...over,
  });
  return id;
};

const RECRUITER = { employeeId: 7, userId: "u7" };
const CHECKER = { employeeId: 8, userId: "u8" };
const fullScores = { experience: { score: 4 }, results: { score: 3 }, skills: { score: 4 }, portfolio: { score: 3 } };
const attest = { readWholeCv: true, noAiScore: true, notKnown: true };
const shown = [
  { mark: "SHOWN", evidence: "3 years at Acme on payment APIs" },
  { mark: "SHOWN", evidence: "Ran Postgres migrations" },
];
const cv = (over = {}) => ({ mustHaves: shown, scores: fullScores, attest, ...over });

const allAnswers = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [i + 1, `answer ${i + 1}`]));
const allYes = { hours: { ok: true }, location: { ok: true }, pay: { ok: true }, notice: { ok: true }, mustHaves: { ok: true } };
const phone = (over = {}) => ({
  calledAt: "2026-12-17T10:00:00Z",
  opening: { goodTime: true, explained: true },
  answers: allAnswers,
  fit: allYes,
  summary: "Strong Node.js. Can do the night shift. Notice one month.",
  ...over,
});
const NOW = new Date("2026-12-17T08:00:00Z"); // Thursday

beforeEach(() => {
  gateBlocked = false;
});

describe("Form F3: CV screening checklist", () => {
  test("needs the F1 must-haves first", async () => {
    const id = makeApp({ jobRequisition: { id: 6, title: "x", roleScorecard: null } });
    await expect(svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), actor: RECRUITER })).rejects.toMatchObject({ code: "HR-REC-F1-MISSING" });
  });

  test("a draft saves without a decision and totals the score with the guide's suggestion", async () => {
    const id = makeApp();
    const out = await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv({ attest: {} }), actor: RECRUITER });
    expect(out.cvScreen).toMatchObject({ status: "DRAFT", total: 14, suggestion: { decision: "PHONE_SCREEN" } });
    expect(apps.get(id).stage).toBe("applied");
  });

  test("a decision needs the whole CV read and no AI score used", async () => {
    const id = makeApp();
    await expect(
      svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv({ attest: { notKnown: true } }), decision: "PHONE_SCREEN", actor: RECRUITER }),
    ).rejects.toThrow(/read the whole CV yourself; confirm you did not use an AI score/);
  });

  test("a recruiter who knows the candidate must step out", async () => {
    const id = makeApp();
    await expect(
      svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv({ attest: { ...attest, notKnown: false } }), decision: "PHONE_SCREEN", actor: RECRUITER }),
    ).rejects.toMatchObject({ code: "HR-REC-CONFLICT" });
  });

  test("Shown needs evidence, Unclear needs phone points", async () => {
    const id = makeApp();
    const marks = [{ mark: "SHOWN" }, { mark: "UNCLEAR" }];
    await expect(
      svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv({ mustHaves: marks }), decision: "PHONE_SCREEN", actor: RECRUITER }),
    ).rejects.toThrow(/evidence for must-have 1; write the points to check on the phone/);
  });

  test("Phone screen moves the application to Screening", async () => {
    const id = makeApp();
    const out = await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "PHONE_SCREEN", actor: RECRUITER });
    expect(out.cvScreen).toMatchObject({ decision: "PHONE_SCREEN", status: "DONE" });
    expect(apps.get(id).stage).toBe("screening");
    await expect(svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), actor: RECRUITER })).rejects.toThrow(/already recorded/);
  });

  test("a Missing must-have can only be rejected, with R1 naming it", async () => {
    const id = makeApp();
    const marks = [shown[0], { mark: "MISSING" }];
    await expect(
      svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv({ mustHaves: marks }), decision: "PHONE_SCREEN", actor: RECRUITER }),
    ).rejects.toMatchObject({ code: "HR-REC-MUST-HAVE-MISSING" });
    await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv({ mustHaves: marks, scores: {} }), decision: "REJECT", actor: RECRUITER });
    expect(apps.get(id)).toMatchObject({ stage: "rejected", status: "closed", closeReasonCode: "R1", closeReasonNote: "PostgreSQL" });
  });

  test("Hold needs a future date", async () => {
    const id = makeApp();
    await expect(svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "HOLD", actor: RECRUITER, now: NOW })).rejects.toMatchObject({
      code: "HR-REC-HOLD-DATE",
    });
    const out = await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "HOLD", holdUntil: "2026-12-30", actor: RECRUITER, now: NOW });
    expect(out.cvScreen.holdUntil).toBe("2026-12-30");
  });

  test("Talent pool needs the candidate's consent", async () => {
    const id = makeApp();
    await expect(svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "TALENT_POOL", actor: RECRUITER })).rejects.toMatchObject({
      code: "HR-REC-POOL-CONSENT",
    });
    await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "TALENT_POOL", talentPoolConfirmed: true, actor: RECRUITER });
    expect(pool.some((p) => p.candidateId === apps.get(id).candidateId)).toBe(true);
    expect(apps.get(id)).toMatchObject({ status: "closed", closeReasonCode: "TP" });
  });

  test("every tenth CV rejection waits for a second person, who cannot be the screener", async () => {
    // Pad the tenant's earlier CV rejections so this one is a tenth.
    const rejections = () => [...apps.values()].filter((x) => x.cvScreen?.decision === "REJECT").length;
    while (rejections() % 10 !== 9) makeApp({ cvScreen: { decision: "REJECT", status: "DONE" }, status: "closed", stage: "rejected" });
    const id = makeApp();

    const out = await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "REJECT", reasonCode: "R4", actor: RECRUITER });
    expect(out.cvScreen).toMatchObject({ status: "AWAITING_SECOND_CHECK", secondCheck: { required: true } });
    expect(apps.get(id).status).toBe("open");

    await expect(svc.checkCvRejection({ tenantId: T, applicationId: id, agree: true, actor: RECRUITER })).rejects.toMatchObject({
      code: "HR-REC-SECOND-CHECK-SELF",
    });
    const list = await svc.listSecondChecks({ tenantId: T, actor: CHECKER });
    expect(list.find((r) => r.applicationId === id)).toMatchObject({ mine: false, reason: { code: "R4" } });

    await svc.checkCvRejection({ tenantId: T, applicationId: id, agree: true, actor: CHECKER });
    expect(apps.get(id)).toMatchObject({ status: "closed", closeReasonCode: "R4" });
  });

  test("a hard-to-fill role sends every rejection to a second check; disagreeing returns it", async () => {
    const id = makeApp({ jobRequisition: { id: 9, title: "Rare role", roleScorecard: { ...F1, hardToFill: true } } });
    await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "REJECT", reasonCode: "R4", actor: RECRUITER });
    expect(apps.get(id).cvScreen.status).toBe("AWAITING_SECOND_CHECK");
    await expect(svc.checkCvRejection({ tenantId: T, applicationId: id, agree: false, actor: CHECKER })).rejects.toThrow(/why you disagree/);
    await svc.checkCvRejection({ tenantId: T, applicationId: id, agree: false, note: "Portfolio shows the skill", actor: CHECKER });
    expect(apps.get(id).cvScreen).toMatchObject({ status: "RETURNED", decision: null, secondCheck: { agree: false } });
    expect(apps.get(id).status).toBe("open");
  });
});

describe("Form F4: HR phone screen", () => {
  const screened = async () => {
    const id = makeApp();
    await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), decision: "PHONE_SCREEN", actor: RECRUITER });
    return id;
  };

  test("the questions use the F1 must-haves, hours and location", () => {
    const q = svc.phoneQuestions(F1);
    expect(q).toHaveLength(14);
    expect(q[3].text).toMatch(/Node\.js APIs in production/);
    expect(q[4].text).toMatch(/PostgreSQL/);
    expect(q[6].text).toMatch(/6 pm to 3 am/);
    expect(q[7].text).toMatch(/on-site at Karachi/);
    const one = svc.phoneQuestions({ ...F1, mustHaves: [F1.mustHaves[0]], terms: { location: "Karachi" } });
    expect(one[4].text).not.toMatch(/\[/);
    expect(one[7].text).toBe("The role is based at Karachi. Does that work for you?");
  });

  test("a decision needs F3 finished first", async () => {
    const id = makeApp();
    await expect(svc.savePhoneScreen({ tenantId: T, applicationId: id, form: phone(), decision: "GO", actor: RECRUITER })).rejects.toMatchObject({
      code: "HR-REC-F3-FIRST",
    });
  });

  test("every question must be asked before deciding; a draft can be saved", async () => {
    const id = await screened();
    const partial = phone({ answers: { 1: "x" }, fit: {} });
    await svc.savePhoneScreen({ tenantId: T, applicationId: id, form: partial, actor: RECRUITER });
    await expect(svc.savePhoneScreen({ tenantId: T, applicationId: id, form: partial, decision: "GO", actor: RECRUITER })).rejects.toMatchObject({
      code: "HR-REC-F4-INCOMPLETE",
    });
  });

  test("Go forward needs every practical-fit answer to be Yes", async () => {
    const id = await screened();
    const form = phone({ fit: { ...allYes, hours: { ok: false, detail: "Days only" } } });
    await expect(svc.savePhoneScreen({ tenantId: T, applicationId: id, form, decision: "GO", actor: RECRUITER })).rejects.toThrow(/No for: hours and days/);
  });

  test("Go forward moves to Interview, or stays in Screening while a test is not passed", async () => {
    const a = await screened();
    const out = await svc.savePhoneScreen({ tenantId: T, applicationId: a, form: phone(), decision: "GO", actor: RECRUITER });
    expect(out.note).toBe("Moved to Interview.");
    expect(apps.get(a).stage).toBe("interview");

    gateBlocked = true;
    const b = await screened();
    const held = await svc.savePhoneScreen({ tenantId: T, applicationId: b, form: phone(), decision: "GO", actor: RECRUITER });
    expect(held.note).toMatch(/Stays in Screening/);
    expect(apps.get(b).stage).toBe("screening");
  });

  test("Hold is five working days at most", async () => {
    const id = await screened();
    await expect(
      svc.savePhoneScreen({ tenantId: T, applicationId: id, form: phone(), decision: "HOLD", holdUntil: "2026-12-28", actor: RECRUITER, now: NOW }),
    ).rejects.toThrow(/5 working days at most \(until 2026-12-24\)/);
    const out = await svc.savePhoneScreen({ tenantId: T, applicationId: id, form: phone(), decision: "HOLD", holdUntil: "2026-12-24", actor: RECRUITER, now: NOW });
    expect(out.phoneScreen).toMatchObject({ decision: "HOLD", holdUntil: "2026-12-24" });
  });

  test("Reject suggests the reason from the practical fit", async () => {
    const id = await screened();
    const form = phone({ fit: { ...allYes, location: { ok: false, detail: "Remote only" } } });
    await svc.savePhoneScreen({ tenantId: T, applicationId: id, form, decision: "REJECT", actor: RECRUITER });
    expect(apps.get(id)).toMatchObject({ status: "closed", closeReasonCode: "R2" });
  });

  test("a recorded decision cannot be changed, except a hold", async () => {
    const id = await screened();
    await svc.savePhoneScreen({ tenantId: T, applicationId: id, form: phone(), decision: "GO", actor: RECRUITER });
    await expect(svc.savePhoneScreen({ tenantId: T, applicationId: id, form: phone(), actor: RECRUITER })).rejects.toThrow(/already recorded/);
  });

  test("the read shows the pay check and hides the AI score when the candidate opted out", async () => {
    const id = makeApp({ aiOptOut: true, applicationDetails: { expectedSalary: 300000 } });
    const out = await svc.getScreening({ tenantId: T, applicationId: id });
    expect(out.f2).toMatchObject({ expectedSalary: 300000, payInRange: false, aiOptOut: true });
    expect(out.aiMatchScore).toBeNull();
  });
});

test("working days skip the weekend", () => {
  expect(svc.addWorkingDays("2026-12-17", 5)).toBe("2026-12-24");
  expect(svc.addWorkingDays("2026-12-18", 1)).toBe("2026-12-21");
});

describe("B8: no rejection or shortlist without a person reading the CV", () => {
  test("a new application is rejected through F3, except R7, R8 and R10", async () => {
    const { closeApplication } = await import("../../src/services/screeningGuide.service.js");
    const id = makeApp();
    await expect(closeApplication({ tenantId: T, applicationId: id, code: "R4" })).rejects.toMatchObject({ code: "HR-REC-F3-REQUIRED" });
    expect(apps.get(id).status).toBe("open");
    await closeApplication({ tenantId: T, applicationId: id, code: "R7" });
    expect(apps.get(id)).toMatchObject({ status: "closed", closeReasonCode: "R7" });
  });

  test("a vacancy without F1 must-haves keeps the old rejection", async () => {
    const { closeApplication } = await import("../../src/services/screeningGuide.service.js");
    const id = makeApp({ jobRequisition: { id: 3, title: "Old vacancy", roleScorecard: null } });
    await closeApplication({ tenantId: T, applicationId: id, code: "R4" });
    expect(apps.get(id).closeReasonCode).toBe("R4");
  });

  test("a new application moves on only after F3 ends in Phone screen or Hold", async () => {
    const id = makeApp();
    await expect(svc.assertCvScreenedForMove({ tenantId: T, applicationId: id })).rejects.toMatchObject({ code: "HR-REC-F3-REQUIRED" });
    await svc.saveCvScreen({ tenantId: T, applicationId: id, form: cv(), actor: RECRUITER });
    await expect(svc.assertCvScreenedForMove({ tenantId: T, applicationId: id })).rejects.toMatchObject({ code: "HR-REC-F3-REQUIRED" });
    apps.get(id).stage = "applied";
    apps.get(id).cvScreen = { status: "DONE", decision: "PHONE_SCREEN" };
    await expect(svc.assertCvScreenedForMove({ tenantId: T, applicationId: id })).resolves.toBeUndefined();
    const old = makeApp({ jobRequisition: { id: 3, title: "Old vacancy", roleScorecard: null } });
    await expect(svc.assertCvScreenedForMove({ tenantId: T, applicationId: old })).resolves.toBeUndefined();
  });
});
