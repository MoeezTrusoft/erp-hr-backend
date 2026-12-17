// HR-REC-JD-01 — detailed JD criteria, CV match scoring, ranking and the temporary careers portal.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { Prisma } from "@prisma/client";

process.env.HR_PORTAL_SECRET = "unit-test-portal-secret";
// These tests cover the AI scorer; rule-based scoring (no key) is in HR-REC-JD-04.
process.env.OPENAI_API_KEY = "unit-test-key";

const T = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

let tables;
let seq;
const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (k === "NOT") return !matches(row, v);
    // Array column filter; postingChannels defaults to ["website"] like the database.
    if (v && typeof v === "object" && "has" in v) return (row[k] ?? ["website"]).includes(v.has);
    return row[k] === v;
  });
const model = (name) => ({
  findFirst: jest.fn(async ({ where, include } = {}) => {
    const row = tables[name].find((r) => matches(r, where));
    if (!row) return null;
    if (include?.candidate)
      return {
        ...row,
        candidate: tables.candidate.find((c) => c.id === row.candidateId),
        jobRequisition: tables.jobRequisition.find((j) => j.id === row.jobRequisitionId),
      };
    return row;
  }),
  findMany: jest.fn(async ({ where } = {}) =>
    tables[name]
      .filter((r) => matches(r, where))
      .map((r) => (name === "application" ? { ...r, candidate: tables.candidate.find((c) => c.id === r.candidateId) } : r)),
  ),
  create: jest.fn(async ({ data }) => {
    const row = { id: ++seq, appliedAt: new Date(Date.now() + seq), status: "open", stage: "applied", ...data };
    tables[name].push(row);
    return row;
  }),
  // Like the database, Prisma.DbNull is stored as null.
  update: jest.fn(async ({ where, data }) =>
    Object.assign(
      tables[name].find((r) => r.id === where.id),
      Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === Prisma.DbNull ? null : v])),
    ),
  ),
  delete: jest.fn(async ({ where }) => tables[name].splice(tables[name].findIndex((r) => r.id === where.id), 1)[0]),
});
const db = { jobRequisition: model("jobRequisition"), application: model("application"), candidate: model("candidate") };

// DAM is reached over MCP (damMcp.client.js); its calls are faked here.
const uploadDocument = jest.fn(async ({ fileName }) => ({ id: 900, fileName }));
const downloadDocument = jest.fn(async () => ({ buffer: Buffer.from("x"), mimeType: "application/pdf", fileName: "doc.pdf" }));
let aiAnswers = [];
const create = jest.fn(async () => ({ output_text: JSON.stringify(aiAnswers.shift() ?? {}) }));

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/services/damMcp.client.js", () => ({
  damParent: {
    requisition: (id) => ({ type: "OTHER", id: `hr-requisition:${id}` }),
    candidate: (id) => ({ type: "OTHER", id: `hr-candidate:${id}` }),
  },
  callDamTool: jest.fn(),
  uploadDocument,
  downloadDocument,
}));
jest.unstable_mockModule("../../src/services/resumeParsing.service.js", () => ({
  OPENAI_MODEL: "test-model",
  OPENAI_TIMEOUT_MS: 1000,
  MAX_RESUME_CHARS: 24000,
  extractResumeText: async () => "Plenty of readable document text for the unit tests to work with.",
  getOpenAIClient: async () => ({ responses: { create } }),
}));

const svc = await import("../../src/services/jdMatching.service.js");
const { mcpCtx, buildContextFromHeaders } = await import("../../src/mcp/context.js");

const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, userId: 1 }, permissions: [] }, fn);

beforeEach(() => {
  seq = 100;
  aiAnswers = [];
  create.mockClear();
  uploadDocument.mockClear();
  downloadDocument.mockClear();
  tables = {
    jobRequisition: [
      { id: 5, tenantId: T, title: "Frontend Developer", status: "POSTED", openings: 2, updatedAt: new Date(), scoreWeights: null },
      { id: 6, tenantId: OTHER, title: "Other company job", status: "POSTED", openings: 1, updatedAt: new Date() },
      { id: 7, tenantId: T, title: "Draft job", status: "DRAFT", openings: 1, updatedAt: new Date() },
    ],
    application: [],
    candidate: [],
  };
});

const criteria = {
  summary: "Builds web apps",
  education: { minimumLevel: "Bachelor's", fields: ["Computer Science"], required: true },
  experience: { minYears: 2, areas: ["React apps"], required: true },
  skills: { mustHave: ["React", "JavaScript"], niceToHave: ["Tailwind", "react"] },
};

describe("criteria and weights", () => {
  it("normalises AI or HR criteria: levels, de-duplicated lists, nice-to-have never repeats a must-have", () => {
    const c = svc.normaliseCriteria({
      education: { minimumLevel: "BS in Computer Science" },
      experience: { minYears: "3", maxYears: 1 },
      skills: { mustHave: ["React", "React", " "], niceToHave: ["react", "Jest"] },
    });
    expect(c.education.minimumLevel).toBe("Bachelor's");
    expect(c.experience).toMatchObject({ minYears: 3, maxYears: null });
    expect(c.skills).toEqual({ mustHave: ["React"], niceToHave: ["Jest"] });
  });

  it("weights default to 40/40/20 and must be whole percentages adding up to 100", () => {
    expect(svc.normaliseWeights()).toEqual({ skills: 40, experience: 40, education: 20 });
    expect(svc.normaliseWeights({ skills: 50, experience: 30, education: 20 })).toEqual({ skills: 50, experience: 30, education: 20 });
    expect(() => svc.normaliseWeights({ skills: 50, experience: 50, education: 20 })).toThrow(/add up to 100/);
  });

  it("the overall score is the weighted sum of the section scores, not the model's opinion", () => {
    const sections = { skills: { score: 80 }, experience: { score: 50 }, education: { score: 100 } };
    expect(svc.weightedScore(sections, { skills: 40, experience: 40, education: 20 })).toBe(72);
    expect(svc.weightedScore(sections, { skills: 100, experience: 0, education: 0 })).toBe(80);
  });

  it("attaching a JD stores its text and AI criteria as EXTRACTED with default weights", async () => {
    aiAnswers = [criteria];
    const view = await asHr(() => svc.attachJd({ tenantId: T, requisitionId: 5, mediaId: 42 }));
    expect(view.jd).toMatchObject({ mediaId: 42, fileName: "doc.pdf" });
    expect(view.criteriaStatus).toBe("EXTRACTED");
    expect(view.criteria.skills.niceToHave).toEqual(["Tailwind"]);
    expect(view.weights).toEqual({ skills: 40, experience: 40, education: 20 });
    // A picked asset is read over DAM MCP as the signed-in user (and as the requisition).
    expect(downloadDocument).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: T, assetId: 42, user: { userId: 1, email: undefined }, parent: { type: "OTHER", id: "hr-requisition:5" } }),
    );
  });

  it("a JD file from the computer is stored over DAM MCP, owned by the requisition, and read from its own bytes", async () => {
    aiAnswers = [criteria];
    const file = { fileName: "jd.pdf", mimeType: "application/pdf", base64Content: Buffer.alloc(300, 1).toString("base64") };
    const view = await asHr(() => svc.attachJd({ tenantId: T, requisitionId: 5, file }));
    expect(uploadDocument).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: T, parent: { type: "OTHER", id: "hr-requisition:5" }, fileName: "jd.pdf", mimeType: "application/pdf" }),
    );
    expect(downloadDocument).not.toHaveBeenCalled();
    expect(view.jd).toMatchObject({ mediaId: 900, fileName: "jd.pdf" });
    await expect(asHr(() => svc.attachJd({ tenantId: T, requisitionId: 5 }))).rejects.toThrow(/Choose the job description/);
  });

  it("confirming needs at least one requirement, and another company's requisition is not found", async () => {
    tables.jobRequisition[0].jdMediaId = 42;
    await expect(svc.saveCriteria({ tenantId: T, requisitionId: 5, criteria: {}, confirm: true })).rejects.toThrow(/at least one requirement/);
    await expect(svc.saveCriteria({ tenantId: T, requisitionId: 6, criteria })).rejects.toMatchObject({ status: 404 });
    const view = await svc.saveCriteria({ tenantId: T, requisitionId: 5, criteria, weights: { skills: 50, experience: 30, education: 20 } });
    expect(view).toMatchObject({ criteriaStatus: "CONFIRMED", weights: { skills: 50, experience: 30, education: 20 } });
  });

  it("new weights re-work the totals of CVs already scored, so the ranking follows at once", async () => {
    Object.assign(tables.jobRequisition[0], { jdMediaId: 42, jdCriteria: svc.normaliseCriteria(criteria), scoreWeights: null });
    const sections = { skills: { score: 90 }, experience: { score: 50 }, education: { score: 100 } };
    tables.application.push(
      { id: 1, tenantId: T, jobRequisitionId: 5, matchStatus: "SCORED", matchScore: 74, matchBreakdown: { sections, overall: 74 } },
      { id: 2, tenantId: T, jobRequisitionId: 5, matchStatus: "FAILED", matchScore: null, matchBreakdown: null },
    );
    await svc.saveCriteria({ tenantId: T, requisitionId: 5, weights: { skills: 70, experience: 10, education: 20 } });
    // 90×70 + 50×10 + 100×20 = 8800 → 88
    expect(tables.application[0]).toMatchObject({ matchScore: 88, matchBreakdown: { overall: 88, weights: { skills: 70 } } });
    expect(tables.application[0].matchBreakdown.sections).toEqual(sections);
    expect(tables.application[1].matchScore).toBeNull();
  });
});

describe("job description added manually (company template)", () => {
  const template = {
    overview: "We are looking for a Frontend Developer to build modern web apps.",
    responsibilities: ["Develop responsive web applications.", "Integrate REST APIs."],
    technicalSkills: [
      { skill: "React.js", requirement: "Component-based development" },
      { skill: "react.js", requirement: "duplicate" },
      { skill: "TypeScript", requirement: "Working knowledge" },
    ],
    preferredSkills: ["State management using Redux Toolkit"],
    qualifications: { educationLevel: "Bachelor's", educationFields: ["Computer Science"], minYears: 1, maxYears: 3, items: ["A GitHub profile"] },
    softSkills: ["Teamwork"],
    kpis: ["Code quality"],
    details: { employmentType: "Full-time", location: "Karachi, Pakistan", company: "TruSoft" },
    offer: ["Career growth"],
  };

  it("derives the screening criteria from the template: technical skills are must-have, preferred are nice-to-have", async () => {
    const view = await asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 5, document: template }));
    expect(view.source).toBe("manual");
    expect(view.criteriaStatus).toBe("CONFIRMED");
    expect(view.document.technicalSkills.map((r) => r.skill)).toEqual(["React.js", "TypeScript"]);
    expect(view.criteria.skills).toEqual({ mustHave: ["React.js", "TypeScript"], niceToHave: ["State management using Redux Toolkit"] });
    expect(view.criteria.experience).toMatchObject({ minYears: 1, maxYears: 3, required: true });
    expect(view.criteria.education).toMatchObject({ minimumLevel: "Bachelor's", fields: ["Computer Science"], required: true });
    expect(view.weights).toEqual({ skills: 40, experience: 40, education: 20 });
    const row = tables.jobRequisition.find((r) => r.id === 5);
    expect(row.jdMediaId).toBeNull();
    expect(row.jdText).toContain("## Required Technical Skills");
    expect(row.jdText).toContain("- Location: Karachi, Pakistan");
  });

  it("needs an overview, a responsibility and a technical skill", async () => {
    await expect(
      asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 5, document: { ...template, technicalSkills: [] } })),
    ).rejects.toMatchObject({ status: 400, message: "Add at least one required technical skill" });
    await expect(
      asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 6, document: template })),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("uploading a document afterwards replaces the manual JD", async () => {
    await asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 5, document: template }));
    aiAnswers = [{ summary: "Uploaded", skills: { mustHave: ["Vue"] } }];
    const view = await asHr(() => svc.attachJd({ tenantId: T, requisitionId: 5, mediaId: 77 }));
    expect(view.source).toBe("upload");
    expect(view.document).toBeNull();
    expect(view.criteria.skills.mustHave).toEqual(["Vue"]);
  });

  it("the careers portal shows the template JD", async () => {
    await asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 5, document: template }));
    const job = await svc.getPortalJob({ token: svc.portalToken(T), jobId: 5 });
    expect(job.document.overview).toBe(template.overview);
    expect(job.document.details.location).toBe("Karachi, Pakistan");
  });
});

describe("scoring and ranking", () => {
  const seedApplications = () => {
    Object.assign(tables.jobRequisition[0], { jdCriteria: svc.normaliseCriteria(criteria), scoreWeights: { skills: 40, experience: 40, education: 20 } });
    tables.candidate.push(
      { id: 1, tenantId: T, firstName: "Ali", lastName: "Khan", email: "ali@x.io", resumeMediaId: 11 },
      { id: 2, tenantId: T, firstName: "Sara", email: "sara@x.io", resumeMediaId: 12 },
      { id: 3, tenantId: T, firstName: "No CV", email: "nocv@x.io", resumeMediaId: null },
    );
    tables.application.push(
      { id: 21, tenantId: T, candidateId: 1, jobRequisitionId: 5, status: "open", stage: "applied", appliedAt: new Date(1) },
      { id: 22, tenantId: T, candidateId: 2, jobRequisitionId: 5, status: "open", stage: "applied", appliedAt: new Date(2) },
      { id: 23, tenantId: T, candidateId: 3, jobRequisitionId: 5, status: "open", stage: "applied", appliedAt: new Date(3) },
    );
  };
  const answer = (skills, experience, education) => ({
    candidate: { name: "X", totalYears: 3, highestEducation: "Bachelors" },
    skills: { score: skills, matched: ["React"], missing: ["React", "JavaScript"], reason: "r" },
    experience: { score: experience, reason: "r" },
    education: { score: education, reason: "r" },
    summary: "fit",
  });

  it("scores a CV per section, computes the weighted overall and drops a 'missing' skill that was also matched", async () => {
    seedApplications();
    aiAnswers = [answer(90, 60, 100)];
    const r = await svc.scoreApplication({ tenantId: T, applicationId: 21 });
    expect(r).toMatchObject({ matchStatus: "SCORED", matchScore: 80 });
    expect(r.breakdown.sections.skills.missing).toEqual(["JavaScript"]);
    expect(r.breakdown.candidate.highestEducation).toBe("Bachelor's");
    // The CV is read over DAM MCP as the candidate that owns it.
    expect(downloadDocument.mock.calls[0][0]).toMatchObject({ tenantId: T, parent: { type: "OTHER", id: expect.stringMatching(/^hr-candidate:/) } });
  });

  it("a candidate without a CV is marked FAILED with a reason instead of throwing", async () => {
    seedApplications();
    const r = await svc.scoreApplication({ tenantId: T, applicationId: 23 });
    expect(r).toMatchObject({ matchStatus: "FAILED", error: "The candidate has no CV on file" });
  });

  it("ranks scored candidates by score (1, 2…) and lists unscored ones last without a rank", async () => {
    seedApplications();
    aiAnswers = [answer(50, 50, 50), answer(100, 90, 80)];
    const summary = await svc.scoreRequisition({ tenantId: T, requisitionId: 5 });
    expect(summary).toMatchObject({ total: 3, scored: 2, failed: 1 });
    const ranking = await svc.rankApplications({ tenantId: T, requisitionId: 5 });
    expect(ranking.items.map((i) => [i.candidateName, i.rank, i.matchScore])).toEqual([
      ["Sara", 1, 92],
      ["Ali Khan", 2, 50],
      ["No CV", null, null],
    ]);
  });
});

describe("temporary careers portal", () => {
  const pdf = { fileName: "cv.pdf", mimeType: "application/pdf", base64Content: Buffer.alloc(2000, 1).toString("base64") };

  it("the portal token names one company and is refused if tampered with", () => {
    const token = svc.portalToken(T);
    expect(svc.resolvePortal(token)).toBe(T);
    const forged = `${Buffer.from(OTHER).toString("base64url")}.${token.split(".")[1]}`;
    expect(() => svc.resolvePortal(forged)).toThrow(/not valid/);
    expect(() => svc.resolvePortal("garbage")).toThrow(/not valid/);
  });

  it("lists only this company's POSTED jobs", async () => {
    const { items } = await svc.listPortalJobs({ token: svc.portalToken(T) });
    expect(items.map((j) => j.id)).toEqual([5]);
    await expect(svc.getPortalJob({ token: svc.portalToken(T), jobId: 6 })).rejects.toMatchObject({ status: 404 });
  });

  it("an application uploads the CV, creates the candidate and a portal application, and refuses a second one", async () => {
    const token = svc.portalToken(T);
    const r = await svc.applyThroughPortal({ token, jobId: 5, firstName: "Hina", email: "HINA@x.io", file: pdf });
    expect(r).toEqual({ received: true, reference: expect.stringMatching(/^APP-\d{5}$/) });
    expect(tables.candidate[0]).toMatchObject({ email: "hina@x.io", resumeMediaId: 900, tenantId: T, source: "Careers portal" });
    expect(tables.application[0]).toMatchObject({ source: "portal", tenantId: T, jobRequisitionId: 5, matchStatus: null });
    // Stored over DAM MCP with no user, owned by the new candidate.
    expect(uploadDocument).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: T, parent: { type: "OTHER", id: `hr-candidate:${tables.candidate[0].id}` }, fileName: "cv.pdf" }),
    );
    expect(uploadDocument.mock.calls[0][0].user).toBeUndefined();
    await expect(svc.applyThroughPortal({ token, jobId: 5, firstName: "Hina", email: "hina@x.io", file: pdf })).rejects.toThrow(/already applied/);
  });

  it("a failed CV upload does not leave a new candidate behind", async () => {
    uploadDocument.mockRejectedValueOnce(new Error("DAM down"));
    await expect(svc.applyThroughPortal({ token: svc.portalToken(T), jobId: 5, firstName: "Ali", email: "ali@x.io", file: pdf })).rejects.toMatchObject({ status: 424 });
    expect(tables.candidate).toEqual([]);
    expect(tables.application).toEqual([]);
  });

  it("checks the CV type and size and the email before uploading anything", async () => {
    const token = svc.portalToken(T);
    const big = { ...pdf, base64Content: Buffer.alloc(svc.MAX_CV_BYTES + 1).toString("base64") };
    await expect(svc.applyThroughPortal({ token, jobId: 5, firstName: "A", email: "a@x.io", file: big })).rejects.toMatchObject({ status: 413 });
    await expect(svc.applyThroughPortal({ token, jobId: 5, firstName: "A", email: "a@x.io", file: { ...pdf, fileName: "cv.exe", mimeType: "application/x-msdownload" } })).rejects.toThrow(/PDF or Word/);
    await expect(svc.applyThroughPortal({ token, jobId: 5, firstName: "A", email: "not-an-email", file: pdf })).rejects.toThrow(/valid email/);
    expect(uploadDocument).not.toHaveBeenCalled();
  });

  it("portal tools run without a user, like the kiosk; other tools still need one", () => {
    const req = (name) => ({ body: { method: "tools/call", params: { name } }, headers: {}, internalService: { claims: {} } });
    expect(buildContextFromHeaders(req("hr_portal_apply"))).toMatchObject({ user: null, publicKiosk: true });
    expect(() => buildContextFromHeaders(req("hr_requisition_ranking"))).toThrow(/Unauthenticated/);
  });
});
