// HR-REC-ROUNDS — interview rounds per requisition, panel scorecards (locked
// after submit), the hiring manager's decision prompt and the decision itself.
import { jest } from "@jest/globals";

const T = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-16T10:00:00Z");
const PAST = new Date("2026-12-15T06:00:00Z");
const FUTURE = new Date("2026-12-20T06:00:00Z");

let tables;
let seq;
const mails = [];
const upserts = [];
const stageMoves = [];
let aiAnswer;
let templateFor;
let upsertError;

const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
const db = {
  jobRequisition: {
    findFirst: jest.fn(async ({ where }) => tables.requisition.find((r) => r.id === where.id && r.tenantId === where.tenantId) ?? null),
  },
  employee: {
    findMany: jest.fn(async ({ where }) => tables.employee.filter((e) => where.id.in.includes(e.id))),
    findFirst: jest.fn(async ({ where }) => tables.employee.find((e) => e.id === where.id) ?? null),
  },
  scorecardTemplate: {
    findMany: jest.fn(async ({ where }) => tables.template.filter((t) => where.id.in.includes(t.id) && t.isActive)),
  },
  interviewRound: {
    findMany: jest.fn(async ({ where }) =>
      tables.round
        .filter((r) => r.jobRequisitionId === where.jobRequisitionId && r.isActive === where.isActive)
        .sort((a, b) => a.position - b.position)
        .map((r) => ({ ...r, template: tables.template.find((t) => t.id === r.templateId) ?? null })),
    ),
    findFirst: jest.fn(async ({ where }) =>
      tables.round
        .filter((r) => r.jobRequisitionId === where.jobRequisitionId && r.isActive && r.position > where.position.gt)
        .sort((a, b) => a.position - b.position)[0] ?? null,
    ),
    create: jest.fn(async ({ data }) => {
      const row = { id: ++seq, isActive: true, ...data };
      tables.round.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }) => Object.assign(tables.round.find((r) => r.id === where.id), data)),
    updateMany: jest.fn(async ({ where, data }) => {
      const rows = tables.round.filter((r) => where.id.in.includes(r.id));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    }),
  },
  application: {
    findFirst: jest.fn(async ({ where }) => {
      const a = tables.application.find((x) => x.id === where.id);
      return a ? { ...a, candidate: { firstName: "Hamza", lastName: "Rafiq" } } : null;
    }),
  },
  interviewInvite: {
    findMany: jest.fn(async ({ where }) => tables.invite.filter((i) => i.applicationId === where.applicationId && i.status === where.status)),
    updateMany: jest.fn(async ({ where, data }) => {
      const rows = tables.invite.filter((i) => i.applicationId === where.applicationId && i.status === where.status);
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    }),
  },
  interview: {
    findMany: jest.fn(async ({ where }) =>
      tables.interview.filter((iv) => iv.applicationId === where.applicationId && iv.status !== where.status.not),
    ),
    findFirst: jest.fn(async ({ where }) => {
      const iv = tables.interview.find((x) => x.id === where.id);
      if (!iv) return null;
      const app = tables.application.find((a) => a.id === iv.applicationId);
      const req = tables.requisition.find((r) => r.id === app.jobRequisitionId);
      return {
        ...iv,
        round: tables.round.find((r) => r.id === iv.roundId) ?? null,
        application: { id: app.id, stage: app.stage, candidate: { firstName: "Hamza", lastName: "Rafiq" }, jobRequisition: req },
        interviewers: iv.interviewers.map((employeeId) => ({ employeeId, employee: tables.employee.find((e) => e.id === employeeId) })),
      };
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      const iv = tables.interview.find((x) => x.id === where.id && x.decisionPromptedAt === null && x.decision === null);
      if (!iv) return { count: 0 };
      Object.assign(iv, data);
      return { count: 1 };
    }),
  },
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/utils/logs.js", () => ({ logAction: jest.fn(async () => {}) }));
jest.unstable_mockModule("../../src/services/interview-scorecard.service.js", () => ({
  upsertInterviewScorecard: jest.fn(async (args) => {
    if (upsertError) throw upsertError;
    upserts.push(args);
    const iv = tables.interview.find((x) => x.id === args.interviewId);
    const card = iv.scorecards.find((c) => c.reviewerId === args.reviewerId);
    if (card) Object.assign(card, args.data);
    else iv.scorecards.push({ reviewerId: args.reviewerId, ...args.data });
  }),
}));
jest.unstable_mockModule("../../src/services/scorecardTemplate.service.js", () => ({
  resolveForInterview: jest.fn(async () => templateFor),
  createTemplate: jest.fn(),
  updateTemplate: jest.fn(),
  deactivateTemplate: jest.fn(),
  listTemplates: jest.fn(async () => []),
}));
jest.unstable_mockModule("../../src/services/interviewMgmt.service.js", () => ({
  consolidateInterviewFeedback: jest.fn(async () => ({
    feedback: { panelSize: 2, submittedCount: 2, outstanding: [] },
    averageOverall: 4,
    recommendations: { HIRE: 2 },
    criteria: {},
    divergentCriteria: [],
    advisory: null,
    reviewers: [],
  })),
  setInterviewOutcome: jest.fn(async ({ interviewId, decision }) => {
    Object.assign(tables.interview.find((x) => x.id === interviewId), { decision, status: "COMPLETED" });
  }),
}));
jest.unstable_mockModule("../../src/services/applicationService.js", () => ({
  updateApplicationStage: jest.fn(async (args) => {
    stageMoves.push(args);
    tables.application.find((a) => a.id === args.id).stage = args.stage;
  }),
}));
jest.unstable_mockModule("../../src/services/commMail.client.js", () => ({
  sendSystemEmail: jest.fn(async (m) => {
    mails.push(m);
    return { id: "m1" };
  }),
}));
jest.unstable_mockModule("../../src/services/jdMatching.service.js", () => ({
  askJson: jest.fn(async () => {
    if (aiAnswer instanceof Error) throw aiAnswer;
    return aiAnswer;
  }),
}));
jest.unstable_mockModule("../../src/services/interviewScheduling.service.js", () => ({
  INTERVIEW_TYPES: ["PHONE_SCREEN", "TECHNICAL", "BEHAVIORAL", "PANEL", "FINAL", "ONSITE", "VIDEO"],
  inviteOrigin: () => "http://erp.test",
}));

const svc = await import("../../src/services/interviewRounds.service.js");

beforeEach(() => {
  seq = 100;
  mails.length = 0;
  upserts.length = 0;
  stageMoves.length = 0;
  aiAnswer = null;
  templateFor = null;
  upsertError = null;
  tables = {
    requisition: [{ id: 6, tenantId: T, title: "Backend Developer", requestedById: 9, jdText: "Node.js APIs", jdCriteria: { skills: { mustHave: ["Node.js", "PostgreSQL"], niceToHave: ["Docker"] } } }],
    employee: [
      { id: 1, employee_name: "Sara Khan", work_email: "sara@trusoft.test" },
      { id: 2, employee_name: "Ali Raza", work_email: null, email: "ali@trusoft.test" },
      { id: 9, employee_name: "Hiring Manager", work_email: "hm@trusoft.test" },
    ],
    template: [{ id: 50, name: "Tech", isActive: true, criteria: [{ key: "node", label: "Node.js" }] }],
    round: [
      { id: 1, tenantId: T, jobRequisitionId: 6, position: 1, name: "Screening", interviewType: "PHONE_SCREEN", durationMinutes: 30, interviewerIds: [1], templateId: null, deciderId: null, isActive: true },
      { id: 2, tenantId: T, jobRequisitionId: 6, position: 2, name: "Technical", interviewType: "TECHNICAL", durationMinutes: 60, interviewerIds: [1, 2], templateId: 50, deciderId: 9, isActive: true },
      { id: 3, tenantId: T, jobRequisitionId: 6, position: 3, name: "Manager", interviewType: "FINAL", durationMinutes: 45, interviewerIds: [9], templateId: null, deciderId: 9, isActive: true },
    ],
    application: [{ id: 8, tenantId: T, stage: "interview", jobRequisitionId: 6 }],
    invite: [],
    interview: [
      { id: 11, applicationId: 8, roundId: 1, scheduledAt: PAST, durationMinutes: 30, interviewType: "PHONE_SCREEN", status: "COMPLETED", decision: "NEXT_ROUND", decisionPromptedAt: null, interviewers: [1], scorecards: [{ reviewerId: 1, submittedAt: PAST, overallScore: 4, scores: {} }] },
      { id: 12, applicationId: 8, roundId: 2, scheduledAt: PAST, durationMinutes: 60, interviewType: "TECHNICAL", status: "SCHEDULED", decision: null, decisionPromptedAt: null, interviewers: [1, 2], scorecards: [] },
    ],
  };
});

describe("interview plan", () => {
  it("saves rounds in order, keeps ids, and retires the ones left out", async () => {
    const out = await svc.saveRounds({
      tenantId: T,
      jobRequisitionId: 6,
      rounds: [
        { id: 2, name: "Technical deep-dive", interviewType: "TECHNICAL", durationMinutes: 90, interviewerIds: [1, 2], templateId: 50 },
        { name: "Culture", interviewType: "BEHAVIORAL", durationMinutes: 45, interviewerIds: [9], deciderId: 9 },
      ],
    });
    expect(tables.round.find((r) => r.id === 2)).toMatchObject({ position: 1, name: "Technical deep-dive", durationMinutes: 90 });
    expect(tables.round.find((r) => r.name === "Culture")).toMatchObject({ position: 2, isActive: true, jobRequisitionId: 6 });
    expect(tables.round.find((r) => r.id === 1).isActive).toBe(false);
    expect(tables.round.find((r) => r.id === 3).isActive).toBe(false);
    expect(out.requisition).toMatchObject({ defaultDeciderId: 9, defaultDecider: "Hiring Manager" });
  });

  it("refuses unnamed rounds, bad lengths and people from elsewhere", async () => {
    await expect(svc.saveRounds({ tenantId: T, jobRequisitionId: 6, rounds: [{ name: " ", interviewType: "PANEL" }] })).rejects.toMatchObject({ status: 400 });
    await expect(svc.saveRounds({ tenantId: T, jobRequisitionId: 6, rounds: [{ name: "X", interviewType: "PANEL", durationMinutes: 5 }] })).rejects.toThrow(/between 15 minutes/);
    await expect(svc.saveRounds({ tenantId: T, jobRequisitionId: 6, rounds: [{ name: "X", interviewType: "PANEL", interviewerIds: [77] }] })).rejects.toThrow(/not found/);
  });
});

describe("candidate progress", () => {
  it("shows each round's state and only lets the next round start once the previous one passed", async () => {
    let p = await svc.applicationRounds({ tenantId: T, applicationId: 8, now: NOW });
    expect(p.rounds.map((r) => r.state)).toEqual(["PASSED", "AWAITING_FEEDBACK", "NOT_STARTED"]);
    expect(p.rounds[2].canInvite).toBe(false);
    expect(p.nextRoundId).toBeNull();

    tables.interview[1].decision = "NEXT_ROUND";
    p = await svc.applicationRounds({ tenantId: T, applicationId: 8, now: NOW });
    expect(p.rounds[2]).toMatchObject({ state: "NOT_STARTED", canInvite: true });
    expect(p.nextRoundId).toBe(3);
  });
});

describe("scorecards", () => {
  const good = { scores: { technicalSkills: 4, problemSolving: 5, communication: 4, cultureFit: 3 }, recommendation: "HIRE", notes: "Solid API design and testing." };

  it("only the panel can submit, and only once the interview has started", async () => {
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 9, ...good, now: NOW })).rejects.toMatchObject({ status: 403 });
    tables.interview[1].scheduledAt = FUTURE;
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, now: NOW })).rejects.toMatchObject({ code: "HR-SCORECARD-NOT-OPEN" });
  });

  it("needs every required criterion, a recommendation and a written summary", async () => {
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, scores: { technicalSkills: 4 }, now: NOW })).rejects.toThrow(
      /Problem solving, Communication, Culture fit/,
    );
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, recommendation: "", now: NOW })).rejects.toThrow(/recommendation/);
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, notes: "ok", now: NOW })).rejects.toThrow(/summary/);
  });

  it("uses the round's template criteria and the standard four when there is none", async () => {
    templateFor = { id: 50, name: "Tech", source: "ROUND", criteria: [{ key: "node", label: "Node.js", required: true }] };
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, now: NOW })).rejects.toThrow(/Node\.js/);
    await svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, scores: { node: 5, extra: 1 }, now: NOW });
    expect(upserts[0].data.scores).toEqual({ node: 5 }); // unknown keys are dropped
    expect(upserts[0].data.overallScore).toBeUndefined(); // the template writer computes it

    templateFor = null;
    await svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 2, ...good, now: NOW });
    expect(upserts[1].data.overallScore).toBe(4);
    expect(upserts[1].data.submittedAt).toEqual(NOW);
  });

  it("explains the lock, and passes an amendment reason through", async () => {
    upsertError = Object.assign(new Error("locked"), { status: 409, code: "HR-RECRUITMENT-SCORECARD-LOCKED" });
    await expect(svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, now: NOW })).rejects.toThrow(/Give a reason/);
    upsertError = null;
    tables.interview[1].scorecards.push({ reviewerId: 1, submittedAt: PAST, scores: {} });
    await svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, amendmentReason: "Mixed up two ratings", now: NOW });
    expect(upserts[0].amendment).toEqual({ reason: "Mixed up two ratings", by: 1 });
    expect(upserts[0].data.submittedAt).toBeUndefined(); // the original submit time stays
  });
});

describe("decision prompt", () => {
  const good = { scores: { technicalSkills: 4, problemSolving: 4, communication: 4, cultureFit: 4 }, recommendation: "HIRE", notes: "Strong on every point." };

  it("emails the round's decider once, when the last panel member submits", async () => {
    const first = await svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 1, ...good, now: NOW });
    expect(first.decisionPrompt).toMatchObject({ prompted: false, reason: "waiting" });
    expect(mails).toHaveLength(0);

    const last = await svc.submitScorecard({ tenantId: T, interviewId: 12, reviewerId: 2, ...good, now: NOW });
    expect(last.decisionPrompt).toMatchObject({ prompted: true, emailed: true, deciderId: 9 });
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual(["hm@trusoft.test"]);
    expect(mails[0].subject).toBe("Decision needed: Technical – Hamza Rafiq for Backend Developer");
    expect(mails[0].html).toContain("http://erp.test/hr/interview-calendar?decide=12");

    const again = await svc.maybePromptDecision({ tenantId: T, interviewId: 12, now: NOW });
    expect(again.prompted).toBe(false);
    expect(mails).toHaveLength(1);
  });

  it("falls back to the requisition's requester when the round names no decider", async () => {
    tables.round[1].deciderId = null;
    tables.interview[1].scorecards = [
      { reviewerId: 1, submittedAt: PAST },
      { reviewerId: 2, submittedAt: PAST },
    ];
    const r = await svc.maybePromptDecision({ tenantId: T, interviewId: 12, now: NOW });
    expect(r).toMatchObject({ prompted: true, deciderId: 9 });
  });

  it("lists waiting decisions, fully heard first", async () => {
    db.interview.findMany.mockImplementationOnce(async () => [
      { ...tables.interview[1], id: 12, round: tables.round[1], application: { stage: "interview", candidate: { firstName: "A" }, jobRequisition: tables.requisition[0] }, interviewers: [{ employeeId: 1, employee: tables.employee[0] }, { employeeId: 2, employee: tables.employee[1] }], scorecards: [{ reviewerId: 1, submittedAt: PAST, overallScore: 3, recommendation: "HOLD" }] },
      { ...tables.interview[1], id: 13, round: tables.round[1], application: { stage: "interview", candidate: { firstName: "B" }, jobRequisition: tables.requisition[0] }, interviewers: [{ employeeId: 1, employee: tables.employee[0] }], scorecards: [{ reviewerId: 1, submittedAt: PAST, overallScore: 5, recommendation: "STRONG_HIRE" }] },
    ]);
    const q = await svc.decisionQueue({ tenantId: T, now: NOW });
    expect(q.items.map((x) => x.interviewId)).toEqual([13, 12]);
    expect(q.items[1]).toMatchObject({ allHeard: false, outstanding: ["Ali Raza"], decider: "Hiring Manager" });
    expect(q.ready).toBe(1);
  });
});

describe("deciding", () => {
  it("rejecting closes the application and withdraws open invitations", async () => {
    tables.invite.push({ id: 1, applicationId: 8, status: "SENT" });
    const out = await svc.decide({ tenantId: T, interviewId: 12, decision: "REJECTED", reason: "Weak on SQL", reasonCode: "R4", actorId: 9 });
    expect(stageMoves).toEqual([{ id: 8, tenantId: T, stage: "rejected", updatedById: 9, reasonCode: "R4", reasonNote: "Weak on SQL" }]);
    expect(tables.invite[0].status).toBe("CANCELLED");
    expect(out.stage).toBe("rejected");
  });

  it("refuses a rejection without a reason code (guide R1 to R12)", async () => {
    await expect(svc.decide({ tenantId: T, interviewId: 12, decision: "REJECTED", reason: "Weak" })).rejects.toMatchObject({ code: "HR-REC-REASON-REQUIRED" });
  });

  it("next round hands back the plan's next round; the last round says so", async () => {
    const out = await svc.decide({ tenantId: T, interviewId: 12, decision: "NEXT_ROUND", actorId: 9 });
    expect(out.nextRound).toMatchObject({ id: 3, name: "Manager" });
    expect(stageMoves).toHaveLength(0);
    await expect(svc.decide({ tenantId: T, interviewId: 12, decision: "HOLD" })).rejects.toMatchObject({ code: "HR-DECISION-DONE" });

    tables.interview.push({ ...tables.interview[1], id: 14, roundId: 3, decision: null });
    const last = await svc.decide({ tenantId: T, interviewId: 14, decision: "NEXT_ROUND" });
    expect(last).toMatchObject({ nextRound: null, isLastRound: true });
  });
});

describe("AI scorecard draft", () => {
  it("uses the AI's criteria with generated keys", async () => {
    aiAnswer = { name: "Technical – Backend", criteria: [{ label: "Node.js APIs", guidance: "Builds clean REST APIs", weight: 3 }, { label: "SQL", weight: 2 }] };
    const d = await svc.draftTemplate({ tenantId: T, jobRequisitionId: 6, roundName: "Technical", interviewType: "TECHNICAL" });
    expect(d.aiUsed).toBe(true);
    expect(d.criteria.map((c) => c.key)).toEqual(["node_js_apis", "sql"]);
  });

  it("falls back to rules built from the JD's skills", async () => {
    aiAnswer = new Error("no key");
    const d = await svc.draftTemplate({ tenantId: T, jobRequisitionId: 6, roundName: "Technical", interviewType: "TECHNICAL" });
    expect(d.aiUsed).toBe(false);
    expect(d.criteria.map((c) => c.label)).toEqual(["Node.js", "PostgreSQL", "Docker", "Problem solving", "Communication"]);
  });
});
