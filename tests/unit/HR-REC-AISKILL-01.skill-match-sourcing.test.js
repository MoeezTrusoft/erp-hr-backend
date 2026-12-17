// HR-REC-AISKILL / HR-REC-SOURCE — AI skill ratings inside the fit score, and
// AI talent sourcing from the company's own candidate database.
import { jest } from "@jest/globals";

const T = "11111111-1111-4111-8111-111111111111";
let tables;
let seq;
let aiAnswer;
const scored = [];

const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (k === "AND") return v.every((w) => matches(row, w));
    if (v && typeof v === "object" && "in" in v) return v.in.includes(row[k]);
    if (v && typeof v === "object" && "not" in v) return row[k] !== v.not;
    if (v && typeof v === "object") return true;
    return row[k] === v;
  });

const db = {
  jobRequisition: { findFirst: jest.fn(async ({ where }) => tables.jobRequisition.find((r) => matches(r, where)) ?? null) },
  candidate: {
    findMany: jest.fn(async ({ where }) =>
      tables.candidate
        .filter((c) => matches(c, where))
        .filter((c) => {
          const none = where?.applications?.none?.jobRequisitionId;
          return none == null || !tables.application.some((a) => a.candidateId === c.id && a.jobRequisitionId === none);
        })
        .map((c) => ({
          ...c,
          applications: tables.application
            .filter((a) => a.candidateId === c.id)
            .map((a) => ({ id: a.id, jobRequisitionId: a.jobRequisitionId, jobRequisition: { title: `Job ${a.jobRequisitionId}` } })),
        })),
    ),
  },
  application: {
    create: jest.fn(async ({ data }) => {
      const row = { id: ++seq, ...data };
      tables.application.push(row);
      return row;
    }),
  },
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/services/jdMatching.service.js", () => ({
  askJson: jest.fn(async () => {
    if (aiAnswer instanceof Error) throw aiAnswer;
    return aiAnswer;
  }),
  normaliseCriteria: (raw) => ({
    education: { minimumLevel: raw.education?.minimumLevel ?? null },
    experience: { minYears: raw.experience?.minYears ?? null },
    skills: { mustHave: raw.skills?.mustHave ?? [], niceToHave: raw.skills?.niceToHave ?? [] },
  }),
  scoreInBackground: jest.fn((tenantId, id) => scored.push(id)),
}));

const sm = await import("../../src/services/skillMatch.js");
const src = await import("../../src/services/talentSourcing.service.js");

const CRITERIA = {
  education: { minimumLevel: "Bachelor's" },
  experience: { minYears: 2 },
  skills: { mustHave: ["Node.js", "Express.js", "Prisma ORM"], niceToHave: ["Kafka"] },
};

describe("HR-REC-AISKILL-01 AI skill ratings", () => {
  it("rates every required skill in the job's order; skills the AI skipped are missing", () => {
    const r = sm.normaliseRatings(
      [
        { skill: "express.js", match: "related", strength: 95, via: "Fastify", evidence: "Built APIs with Fastify" },
        { skill: "Node.js", match: "exact", strength: 90, evidence: "4 years of Node.js" },
        { skill: "Kafka", match: "missing", strength: 40, evidence: "nothing" },
      ],
      CRITERIA,
    );
    expect(r.map((x) => [x.skill, x.required, x.match])).toEqual([
      ["Node.js", "must", "exact"],
      ["Express.js", "must", "related"],
      ["Prisma ORM", "must", "missing"],
      ["Kafka", "nice", "missing"],
    ]);
    // A related skill is capped; a missing one has no strength or evidence.
    expect(r[1]).toMatchObject({ strength: sm.RELATED_CAP, via: "Fastify" });
    expect(r[3]).toMatchObject({ strength: 0, evidence: null });
  });

  it("works the skills score out from the ratings: must-haves 80%, nice-to-haves 20%", () => {
    const ratings = sm.normaliseRatings(
      [
        { skill: "Node.js", match: "exact", strength: 90 },
        { skill: "Express.js", match: "related", strength: 60, via: "Fastify" },
        { skill: "Prisma ORM", match: "missing" },
        { skill: "Kafka", match: "exact", strength: 100 },
      ],
      CRITERIA,
    );
    const s = sm.skillsSection(ratings);
    // must = (90 + 60 + 0) / 3 = 50; nice = 100 → 50*0.8 + 100*0.2 = 60
    expect(s.score).toBe(60);
    expect(s.parts.map((p) => [p.label, p.score, p.weight])).toEqual([
      ["Must-have skills", 50, 80],
      ["Nice-to-have skills", 100, 20],
    ]);
    expect(s.matched).toEqual(["Node.js", "Express.js (via Fastify)", "Kafka"]);
    expect(s.missing).toEqual(["Prisma ORM"]);
    expect(s.reason).toBe("Missing 1 of 3 must-have skills.");
  });

  it("gives full marks when the job lists no skills, and asks the AI nothing extra", () => {
    const none = { skills: { mustHave: [], niceToHave: [] } };
    expect(sm.skillsSection(sm.normaliseRatings([], none)).score).toBe(100);
    expect(sm.skillRatingPrompt(none)).toBe("");
    expect(sm.skillRatingPrompt(CRITERIA)).toContain('"Prisma ORM"');
  });
});

describe("HR-REC-SOURCE-01 AI talent sourcing", () => {
  beforeEach(() => {
    seq = 500;
    scored.length = 0;
    aiAnswer = {
      candidates: [
        { id: 2, fit: 88, strengths: ["Node.js and Express"], gaps: ["No Prisma"], reason: "Strong backend match." },
        { id: 1, fit: 40, strengths: [], gaps: ["Frontend only"], reason: "Mostly frontend." },
        { id: 99, fit: 100, reason: "Not in the pool" },
      ],
    };
    tables = {
      jobRequisition: [
        { id: 6, tenantId: T, title: "Backend Developer", status: "POSTED", jdCriteria: CRITERIA },
        { id: 7, tenantId: T, title: "No JD", status: "POSTED", jdCriteria: null },
        { id: 8, tenantId: T, title: "Closed", status: "CLOSED", jdCriteria: CRITERIA },
      ],
      candidate: [
        { id: 1, tenantId: T, firstName: "Fe", lastName: "Dev", status: "active", cvParseStatus: "PARSED", experienceYears: 1, highestEducation: "Diploma", candidateSkills: [{ name: "React" }] },
        { id: 2, tenantId: T, firstName: "Be", lastName: "Dev", status: "active", cvParseStatus: "PARSED", experienceYears: 3, highestEducation: "Bachelor's", candidateSkills: [{ name: "NodeJS" }, { name: "Express" }] },
        { id: 3, tenantId: T, firstName: "Applied", status: "active", cvParseStatus: "PARSED", experienceYears: 5, candidateSkills: [{ name: "Node.js" }] },
      ],
      application: [{ id: 1, candidateId: 3, jobRequisitionId: 6 }],
    };
    process.env.OPENAI_API_KEY = "test-key";
  });
  afterAll(() => {
    delete process.env.OPENAI_API_KEY;
  });

  it("rule pass: names skills in any spelling, weighs years and education", () => {
    const q = src.quickFit(tables.candidate[1], CRITERIA);
    expect(q.covered).toEqual(["Node.js", "Express.js"]);
    expect(q.gaps).toEqual(["Prisma ORM"]);
    expect(q.fit).toBeGreaterThan(src.quickFit(tables.candidate[0], CRITERIA).fit);
  });

  it("suggests only candidates who haven't applied, ranked by the AI's fit", async () => {
    const r = await src.sourceCandidates({ tenantId: T, requisitionId: 6 });
    expect(r.method).toBe("AI");
    expect(r.considered).toBe(2);
    expect(r.items.map((i) => [i.candidateId, i.fit])).toEqual([
      [2, 88],
      [1, 40],
    ]);
    expect(r.items[0]).toMatchObject({ name: "Be Dev", reason: "Strong backend match.", gaps: ["No Prisma"] });
  });

  it("still suggests, by the rules, when the AI fails", async () => {
    aiAnswer = new Error("down");
    const r = await src.sourceCandidates({ tenantId: T, requisitionId: 6 });
    expect(r.method).toBe("RULES");
    expect(r.items[0]).toMatchObject({ candidateId: 2, reason: null, gaps: ["No Prisma ORM on the CV"] });
  });

  it("needs the job description", async () => {
    await expect(src.sourceCandidates({ tenantId: T, requisitionId: 7 })).rejects.toMatchObject({ status: 409, code: "HR-SOURCE-NO-JD" });
  });

  it("adds chosen candidates as sourced applicants and scores them; skips those already applied", async () => {
    const r = await src.addSourcedApplicants({ tenantId: T, requisitionId: 6, candidateIds: [2, 3, 404] });
    expect(r.added).toEqual([{ candidateId: 2, applicationId: 501 }]);
    expect(r.skipped).toEqual([3]);
    expect(r.notFound).toEqual([404]);
    expect(tables.application.at(-1)).toMatchObject({ candidateId: 2, jobRequisitionId: 6, source: "sourced", matchStatus: "PENDING", tenantId: T });
    expect(scored).toEqual([501]);
  });

  it("refuses a closed requisition and an empty choice", async () => {
    await expect(src.addSourcedApplicants({ tenantId: T, requisitionId: 8, candidateIds: [2] })).rejects.toMatchObject({ status: 409 });
    await expect(src.addSourcedApplicants({ tenantId: T, requisitionId: 6, candidateIds: [] })).rejects.toMatchObject({ status: 400 });
  });
});
