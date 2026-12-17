// HR-REC-CANDB-01 — the central candidate database: what the AI's answer is
// turned into (cvProfile.js), how a CV is read into a candidate (skips an
// unchanged CV, keeps HR's own details, records failures), adding a candidate
// from a CV, and the list filters. The AI, DAM and the database are faked.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const T = "11111111-1111-1111-1111-111111111111";

let tables;
let seq;
let aiAnswer;
let aiCalls;
let cvTextValue;

const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (k === "AND" || k === "OR" || k === "status") return true;
    if (v && typeof v === "object" && "not" in v) return row[k] !== v.not;
    return row[k] === v;
  });
const model = (name) => ({
  findFirst: jest.fn(async ({ where } = {}) => tables[name].find((r) => matches(r, where)) ?? null),
  findMany: jest.fn(async ({ where } = {}) => tables[name].filter((r) => matches(r, where))),
  create: jest.fn(async ({ data }) => {
    const row = { id: ++seq, createdAt: new Date(), ...data };
    tables[name].push(row);
    return row;
  }),
  createMany: jest.fn(async ({ data }) => {
    for (const d of data) {
      if (tables[name].some((r) => r.candidateId === d.candidateId && r.name === d.name)) continue;
      tables[name].push({ id: ++seq, ...d });
    }
    return { count: data.length };
  }),
  update: jest.fn(async ({ where, data }) => Object.assign(tables[name].find((r) => r.id === where.id), data)),
  delete: jest.fn(async ({ where }) => {
    tables[name] = tables[name].filter((r) => r.id !== where.id);
  }),
  deleteMany: jest.fn(async ({ where }) => {
    tables[name] = tables[name].filter((r) => !matches(r, where));
  }),
});
const db = {
  candidate: model("candidate"),
  candidateSkill: model("candidateSkill"),
  application: model("application"),
  jobRequisition: model("jobRequisition"),
  talentPool: model("talentPool"),
  $transaction: jest.fn(async (ops) => Promise.all(ops)),
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/services/jdMatching.service.js", () => ({
  askJson: jest.fn(async (prompt) => {
    aiCalls.push(prompt);
    if (aiAnswer instanceof Error) throw aiAnswer;
    return aiAnswer;
  }),
  cvText: jest.fn(async () => cvTextValue),
  scoreInBackground: jest.fn(),
  decodeDocument: jest.fn((file) => ({ buffer: Buffer.from(file.base64Content, "base64"), mimetype: "application/pdf", originalname: file.fileName })),
}));
jest.unstable_mockModule("../../src/services/damMcp.client.js", () => ({
  damParent: { candidate: (id) => ({ type: "OTHER", id: `hr-candidate:${id}` }) },
  uploadDocument: jest.fn(async () => ({ id: 900 })),
  callDamTool: jest.fn(async () => ({ url: "https://dam.test/cv.pdf?sig=1" })),
}));
jest.unstable_mockModule("../../src/services/resumeParsing.service.js", () => ({
  MAX_RESUME_CHARS: 24000,
  OPENAI_MODEL: "test-model",
  extractResumeText: jest.fn(async (buffer) => buffer.toString("utf8")),
}));

const { normaliseCvProfile, searchTextOf, cvDate, levelFor } = await import("../../src/services/cvProfile.js");
const svc = await import("../../src/services/candidateDatabase.service.js");
const { mcpCtx } = await import("../../src/mcp/context.js");
const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, userId: 1 }, permissions: [] }, fn);

const ANSWER = {
  contact: { firstName: "Ayesha", lastName: "Khan", email: "AYESHA@Example.com", phone: "+92 300 1234567", location: "Karachi, Pakistan" },
  currentTitle: "Senior Backend Engineer",
  summary: "Backend engineer with Node.js and PostgreSQL experience.",
  totalExperienceYears: 6.25,
  experience: [
    { title: "Senior Backend Engineer", company: "Acme", startDate: "Jan 2022", endDate: "present" },
    { title: "Backend Engineer", company: "Beta", startDate: "2019-03", endDate: "2021-12" },
    { company: "" },
  ],
  education: [
    { degree: "BS Computer Science", institution: "FAST", endDate: "2018" },
    { degree: "MS Software Engineering", institution: "NUST", level: "Master's", endDate: "2020" },
  ],
  skills: [
    { name: "Node.js", score: 90 },
    { name: "node.js", score: 50 },
    { name: "PostgreSQL", score: 70, level: "advanced" },
  ],
  competencies: [{ name: "Team Leadership", score: 60 }, { name: "PostgreSQL", score: 10 }],
  certifications: [{ name: "AWS Certified Developer", issuer: "Amazon", issuedDate: "2023-05" }],
  languages: ["English", { name: "Urdu", proficiency: "Native" }],
  links: ["github.com/ayesha", "not a link", "https://linkedin.com/in/ayesha"],
};

beforeEach(() => {
  seq = 100;
  aiCalls = [];
  aiAnswer = ANSWER;
  cvTextValue = "Ayesha Khan — Senior Backend Engineer. Node.js, PostgreSQL. ".repeat(3);
  tables = {
    candidate: [
      { id: 1, tenantId: T, firstName: "Ayesha", lastName: null, email: "ayesha@example.com", phone: "0300-HR-TYPED", location: null, resumeMediaId: 50, status: "active", source: "Careers portal" },
      { id: 2, tenantId: T, firstName: "No", lastName: "Cv", email: "nocv@example.com", resumeMediaId: null, status: "active" },
    ],
    candidateSkill: [
      { id: 10, candidateId: 1, name: "Old AI skill", source: "ai-resume" },
      { id: 11, candidateId: 1, name: "Node.js", source: "hr" },
    ],
    application: [],
    jobRequisition: [
      { id: 4, tenantId: T, title: "Backend Developer", status: "POSTED", jdCriteria: { skills: ["Node.js"] } },
      { id: 5, tenantId: "other-tenant", title: "Elsewhere", status: "POSTED", jdCriteria: null },
    ],
    talentPool: [],
  };
});

describe("HR-REC-CANDB-01 cvProfile — normalising the AI's answer", () => {
  it("keeps one shape: contact, headline, years, history, rated skills", () => {
    const p = normaliseCvProfile(ANSWER);
    expect(p.contact).toEqual({ firstName: "Ayesha", lastName: "Khan", email: "ayesha@example.com", phone: "+92 300 1234567", location: "Karachi, Pakistan" });
    expect(p.headline).toBe("Senior Backend Engineer");
    expect(p.experienceYears).toBe(6.3);
    expect(p.experience).toHaveLength(2);
    expect(p.experience[0]).toMatchObject({ startDate: "2022-01", endDate: "Present" });
    expect(p.highestEducation).toBe("Master's");
    expect(p.education[0].level).toBe("Bachelor's");
    expect(p.skills.map((s) => s.name)).toEqual(["Node.js", "PostgreSQL"]); // duplicate dropped
    expect(p.skills[0]).toMatchObject({ score: 90, level: "Expert", category: "skill" });
    expect(p.skills[1].level).toBe("Advanced");
    expect(p.competencies.map((c) => c.name)).toEqual(["Team Leadership"]); // overlap with skills dropped
    expect(p.languages).toEqual([{ name: "English", proficiency: null }, { name: "Urdu", proficiency: "Native" }]);
    expect(p.links).toEqual(["github.com/ayesha", "https://linkedin.com/in/ayesha"]);
  });

  it("rejects what the model invents: bad email, wild years, non-lists", () => {
    const p = normaliseCvProfile({ contact: { email: "not-an-email" }, totalExperienceYears: 400, skills: "Node", education: null });
    expect(p.contact.email).toBeNull();
    expect(p.experienceYears).toBeNull();
    expect(p.skills).toEqual([]);
    expect(p.highestEducation).toBeNull();
    expect(normaliseCvProfile(null).summary).toBeNull();
  });

  it("reads dates and levels leniently", () => {
    expect(cvDate("Jun 2021")).toBe("2021-06");
    expect(cvDate("Since 2019 at Acme")).toBe("2019");
    expect(cvDate("till date")).toBe("Present");
    expect(cvDate("")).toBeNull();
    expect(levelFor(null, 30)).toBe("Beginner");
    expect(levelFor("EXPERT", 10)).toBe("Expert");
  });

  it("builds lower-cased search text from skills, degrees, titles and companies", () => {
    const text = searchTextOf(normaliseCvProfile(ANSWER));
    for (const word of ["node.js", "ms software engineering", "nust", "acme", "aws certified developer", "urdu"]) expect(text).toContain(word);
  });
});

describe("HR-REC-CANDB-01 reading a candidate's CV", () => {
  it("saves the profile, the searchable fields and the AI skills; fills only empty contact details", async () => {
    const r = await asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 1 }));
    expect(r).toMatchObject({ status: "PARSED", skipped: false });
    const c = tables.candidate[0];
    expect(c).toMatchObject({ headline: "Senior Backend Engineer", experienceYears: 6.3, highestEducation: "Master's", cvParseStatus: "PARSED", cvParseError: null });
    expect(c.phone).toBe("0300-HR-TYPED"); // HR's value kept
    expect(c.lastName).toBe("Khan"); // empty, so filled from the CV
    expect(c.location).toBe("Karachi, Pakistan");
    expect(c.cvTextHash).toMatch(/^[a-f0-9]{64}$/);
    expect(c.searchText).toContain("postgresql");
    expect(c.parsedResume).toMatchObject({ mediaId: 50, model: "test-model" });
    const names = tables.candidateSkill.filter((s) => s.candidateId === 1).map((s) => `${s.name}:${s.source}`);
    expect(names).toContain("Node.js:hr"); // HR's own skill survives
    expect(names).not.toContain("Old AI skill:ai-resume"); // the old AI copy is replaced
    expect(names).toEqual(expect.arrayContaining(["PostgreSQL:ai-resume", "Team Leadership:ai-resume"]));
  });

  it("does not send an unchanged CV to the AI again, unless forced", async () => {
    await asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 1 }));
    const second = await asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 1 }));
    expect(second.skipped).toBe(true);
    expect(aiCalls).toHaveLength(1);
    await asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 1, force: true }));
    expect(aiCalls).toHaveLength(2);
    cvTextValue += " New job at Gamma.";
    const changed = await asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 1 }));
    expect(changed.skipped).toBe(false);
  });

  it("records an AI failure on the candidate in words HR can act on", async () => {
    aiAnswer = Object.assign(new Error("no key"), { code: "HR-JD-AI-NOT-CONFIGURED", status: 424 });
    await expect(asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 1 }))).rejects.toMatchObject({ status: 424 });
    expect(tables.candidate[0].cvParseStatus).toBe("FAILED");
    expect(tables.candidate[0].cvParseError).toMatch(/OpenAI API key is missing/);
  });

  it("refuses a candidate without a CV, or from another company", async () => {
    await expect(asHr(() => svc.parseCandidateCv({ tenantId: T, candidateId: 2 }))).rejects.toMatchObject({ status: 400 });
    expect(tables.candidate[1].cvParseStatus).toBe("NONE");
    await expect(
      asHr(() => svc.parseCandidateCv({ tenantId: "22222222-2222-2222-2222-222222222222", candidateId: 1 })),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("HR-REC-CANDB-01 adding a candidate from a CV", () => {
  const file = (text) => ({ fileName: "cv.pdf", base64Content: Buffer.from(text).toString("base64") });
  const LONG = "Curriculum vitae of a backend engineer with Node.js experience. ".repeat(2);

  it("takes name, email and phone from the CV, but what HR typed wins", async () => {
    aiAnswer = { ...ANSWER, contact: { ...ANSWER.contact, email: "new.person@example.com" } };
    const r = await asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), firstName: "Aisha", source: "Referral" }));
    expect(r.status).toBe("PARSED");
    const c = tables.candidate.find((x) => x.id === r.candidateId);
    expect(c).toMatchObject({ firstName: "Aisha", lastName: "Khan", email: "new.person@example.com", source: "Referral", resumeMediaId: 900, cvParseStatus: "PARSED" });
  });

  it("refuses an email already in the database and says which candidate", async () => {
    await expect(asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG) }))).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("candidate #1"),
    });
  });

  it("still adds the candidate when the AI fails, if HR gave an email", async () => {
    aiAnswer = Object.assign(new Error("down"), { code: "HR-JD-AI-UNAVAILABLE" });
    const r = await asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), firstName: "Sara", email: "sara@example.com" }));
    expect(r.status).toBe("FAILED");
    expect(tables.candidate.find((x) => x.id === r.candidateId).cvParseStatus).toBe("FAILED");
  });

  it("asks for an email when neither HR nor the CV has one", async () => {
    aiAnswer = { ...ANSWER, contact: {} };
    await expect(asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), firstName: "X" }))).rejects.toMatchObject({
      status: 400,
      code: "HR-CANDB-EMAIL",
    });
  });

  it("from a requisition's page, the new candidate applies to it and is scored", async () => {
    aiAnswer = { ...ANSWER, contact: { ...ANSWER.contact, email: "applicant@example.com" } };
    const r = await asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), requisitionId: 4 }));
    expect(r.applicationId).toBeTruthy();
    const app = tables.application.find((a) => a.id === r.applicationId);
    expect(app).toMatchObject({ candidateId: r.candidateId, jobRequisitionId: 4, source: "hr", matchStatus: "PENDING" });
    const { scoreInBackground } = await import("../../src/services/jdMatching.service.js");
    expect(scoreInBackground).toHaveBeenCalledWith(T, r.applicationId);
  });

  it("someone already in the database applies to the requisition with the CV on file, once", async () => {
    const r = await asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), requisitionId: 4 }));
    expect(r).toMatchObject({ candidateId: 1, existing: true });
    expect(tables.candidate).toHaveLength(2);
    expect(tables.application).toHaveLength(1);
    await expect(asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), requisitionId: 4 }))).rejects.toMatchObject({
      status: 409,
      code: "HR-CANDB-APPLIED",
    });
  });

  it("refuses another company's requisition", async () => {
    await expect(asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file(LONG), requisitionId: 5 }))).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a CV with no readable text", async () => {
    await expect(asHr(() => svc.addCandidateFromCv({ tenantId: T, file: file("tiny") }))).rejects.toMatchObject({ status: 422 });
    expect(aiCalls).toHaveLength(0);
  });
});

describe("HR-REC-CANDB-01 list filters", () => {
  const flat = (where) => JSON.stringify(where);
  it("every search word must match a name, contact, title or the CV's search text", () => {
    const w = svc.listWhere(T, { search: "node  karachi" });
    const ands = w.AND.filter((x) => x.OR);
    expect(ands).toHaveLength(2);
    expect(flat(ands[0])).toContain('"searchText":{"contains":"node"}');
  });
  it("filters by skill, CV status, minimum years and education level or higher", () => {
    const w = flat(svc.listWhere(T, { skill: "React", status: "FAILED", minYears: 3, education: "Master's" }));
    expect(w).toContain('"candidateSkills":{"some":{"name":{"contains":"React","mode":"insensitive"}}}');
    expect(w).toContain('"cvParseStatus":"FAILED"');
    expect(w).toContain('"experienceYears":{"gte":3}');
    expect(w).toContain('"highestEducation":{"in":["Master\'s","Doctorate"]}');
    expect(flat(svc.listWhere(T, { status: "NONE" }))).toContain('"resumeMediaId":null');
  });
  it("narrows to the candidates of one requisition, or those who applied to none", () => {
    expect(flat(svc.listWhere(T, { requisitionId: "4" }))).toContain('"applications":{"some":{"jobRequisitionId":4}}');
    expect(flat(svc.listWhere(T, { requisitionId: "none" }))).toContain('"applications":{"none":{}}');
    expect(flat(svc.listWhere(T, { requisitionId: "x" }))).not.toContain("applications");
  });
  it("is always scoped to the company", () => {
    expect(svc.listWhere(T, {}).tenantId).toBe(T);
  });
});
