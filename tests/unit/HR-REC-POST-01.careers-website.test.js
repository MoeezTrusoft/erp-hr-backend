// HR-REC-POST-01 — the company website as the careers portal: careers-page details, public job shape, slugs, closing dates and website applications.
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


const careers = await import("../../src/services/careerDetails.js");
const pdf = (bytes = 2000) => ({ fileName: "cv.pdf", mimeType: "application/pdf", base64Content: Buffer.alloc(bytes, 1).toString("base64") });
const template = {
  aboutUs: "TruSoft builds software.",
  overview: "We are looking for a Frontend Developer to build modern web apps.",
  responsibilities: ["Develop responsive web applications."],
  technicalSkills: [{ skill: "React.js", requirement: "Component-based development" }],
  preferredSkills: ["Redux Toolkit"],
  qualifications: { educationLevel: "Bachelor's", items: ["A GitHub profile"] },
  softSkills: ["Teamwork"],
  details: { employmentType: "Full-time", experienceLevel: "Mid level", location: "Karachi, Pakistan", department: "Engineering" },
  offer: ["Career growth"],
};

describe("careers-page details", () => {
  it("cleans HR's values into the schema.org vocabulary and checks the salary range and date", () => {
    expect(
      careers.cleanCareerDetails({
        employmentType: "full_time",
        workMode: "hybrid",
        shiftTimings: [" 3:00 pm to 12:00 am ", "3:00 pm to 12:00 am"],
        salary: { min: "150000", max: 220000.4, currency: "pkr" },
        closingDate: "2027-01-31",
      }),
    ).toEqual({
      employmentType: "FULL_TIME",
      experienceLevel: null,
      workMode: "HYBRID",
      location: null,
      shiftTimings: ["3:00 pm to 12:00 am"],
      salary: { min: 150000, max: 220000, currency: "PKR", period: "MONTH", show: true },
      closingDate: "2027-01-31",
    });
    expect(() => careers.cleanCareerDetails({ employmentType: "SOMETIMES" })).toThrow(/Employment type/);
    expect(() => careers.cleanCareerDetails({ salary: { min: 10, max: 5 } })).toThrow(/can't be below/);
    expect(() => careers.cleanCareerDetails({ closingDate: "soon" })).toThrow(/not a valid date/);
  });

  it("reads type and level from the JD template's free text when HR hasn't set them", () => {
    expect(careers.effectiveCareerDetails(null, template)).toMatchObject({
      employmentType: "FULL_TIME",
      experienceLevel: "MID",
      location: "Karachi, Pakistan",
      workMode: "ONSITE",
    });
    expect(careers.employmentTypeFromText("Contract (6 months)")).toBe("CONTRACTOR");
    expect(careers.experienceLevelFromText("Senior")).toBe("SENIOR");
  });

  it("slugs keep the id so they stay unique, and give it back", () => {
    expect(careers.jobSlug("Senior Backend Developer (Node.js)", 42)).toBe("senior-backend-developer-node-js-42");
    expect(careers.idFromSlug("senior-backend-developer-node-js-42")).toBe(42);
    expect(careers.idFromSlug("42")).toBe(42);
    expect(careers.idFromSlug("no-number")).toBeNull();
  });

  it("HR saves the details on the requisition, and the JD view shows them with the page preview", async () => {
    await asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 5, document: template }));
    const view = await asHr(() =>
      svc.saveCareerDetails({ tenantId: T, requisitionId: 5, careerDetails: { workMode: "REMOTE", salary: { min: 100, max: 200, show: false } } }),
    );
    expect(view.careerDetails).toMatchObject({ workMode: "REMOTE", salary: { min: 100, max: 200, show: false } });
    expect(view.careerPreview).toMatchObject({ workMode: "REMOTE", employmentType: "FULL_TIME", location: "Karachi, Pakistan" });
    expect(view.slug).toBe("frontend-developer-5");
    const cleared = await asHr(() => svc.saveCareerDetails({ tenantId: T, requisitionId: 5, careerDetails: null }));
    expect(cleared.careerDetails).toBeNull();
    await expect(asHr(() => svc.saveCareerDetails({ tenantId: T, requisitionId: 6, careerDetails: {} }))).rejects.toMatchObject({ status: 404 });
  });
});

describe("the website's view of a posted job", () => {
  beforeEach(async () => {
    await asHr(() => svc.saveJdDocument({ tenantId: T, requisitionId: 5, document: template }));
  });

  it("has a slug and the page's sections, and hides a salary HR chose not to show", async () => {
    await asHr(() =>
      svc.saveCareerDetails({
        tenantId: T,
        requisitionId: 5,
        careerDetails: { shiftTimings: ["9 to 6"], salary: { min: 100, max: 200, show: false } },
      }),
    );
    const job = await svc.getPortalJob({ token: svc.portalToken(T), slug: "frontend-developer-5" });
    expect(job).toMatchObject({
      id: 5,
      slug: "frontend-developer-5",
      department: "Engineering",
      employmentType: "FULL_TIME",
      experienceLevel: "MID",
      location: "Karachi, Pakistan",
      shiftTimings: ["9 to 6"],
      salary: null,
      aboutUs: "TruSoft builds software.",
      overview: template.overview,
      responsibilities: ["Develop responsive web applications."],
      requirements: ["React.js: Component-based development", "A GitHub profile"],
      niceToHaves: ["Redux Toolkit", "Teamwork"],
      benefits: ["Career growth"],
    });
    await asHr(() => svc.saveCareerDetails({ tenantId: T, requisitionId: 5, careerDetails: { salary: { min: 100, max: 200 } } }));
    expect((await svc.getPortalJob({ token: svc.portalToken(T), jobId: 5 })).salary).toEqual({
      min: 100,
      max: 200,
      currency: "PKR",
      period: "MONTH",
    });
  });

  it("a job past its closing date is no longer listed, shown or open", async () => {
    await asHr(() => svc.saveCareerDetails({ tenantId: T, requisitionId: 5, careerDetails: { closingDate: "2020-01-01" } }));
    const token = svc.portalToken(T);
    expect((await svc.listPortalJobs({ token })).items).toEqual([]);
    await expect(svc.getPortalJob({ token, slug: "frontend-developer-5" })).rejects.toMatchObject({ status: 404 });
    await expect(svc.applyThroughPortal({ token, slug: "frontend-developer-5", firstName: "A", email: "a@x.io", file: pdf() })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("a slug for another company's job is not found", async () => {
    await expect(svc.getPortalJob({ token: svc.portalToken(T), slug: "other-company-job-6" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("applying through the website", () => {
  it("records the source, the extra details and the portfolio and cover letter", async () => {
    const r = await svc.applyThroughPortal({
      token: svc.portalToken(T),
      slug: "frontend-developer-5",
      source: "LinkedIn",
      firstName: "Hina",
      email: "hina@x.io",
      file: pdf(),
      details: {
        linkedInUrl: "https://www.linkedin.com/in/hina",
        expectedSalary: "180000",
        availableFrom: "2027-02-01",
        employmentHistory: [{ employer: "Acme", title: "Developer", duration: "2 years" }, { employer: "" }],
      },
      attachments: [
        { kind: "PORTFOLIO", file: { ...pdf(), fileName: "portfolio.pdf" } },
        { kind: "COVER_LETTER", file: { ...pdf(), fileName: "letter.pdf" } },
      ],
    });
    expect(r.received).toBe(true);
    expect(tables.candidate[0].source).toBe("Careers website");
    expect(tables.application[0]).toMatchObject({
      source: "linkedin",
      applicationDetails: {
        linkedInUrl: "https://www.linkedin.com/in/hina",
        expectedSalary: 180000,
        availableFrom: "2027-02-01",
        employmentHistory: [{ employer: "Acme", title: "Developer", duration: "2 years" }],
        documents: [
          { kind: "PORTFOLIO", mediaId: 900, fileName: "portfolio.pdf" },
          { kind: "COVER_LETTER", mediaId: 900, fileName: "letter.pdf" },
        ],
      },
    });
    expect(uploadDocument).toHaveBeenCalledTimes(3);
    expect(uploadDocument.mock.calls[1][0].tags).toEqual(["portfolio", "careers-portal"]);
  });

  it("an unknown source counts as the portal, and a missing extra document doesn't lose the application", async () => {
    uploadDocument.mockImplementationOnce(async ({ fileName }) => ({ id: 900, fileName })).mockRejectedValueOnce(new Error("DAM down"));
    await svc.applyThroughPortal({
      token: svc.portalToken(T),
      jobId: 5,
      source: "facebook",
      firstName: "Ali",
      email: "ali@x.io",
      file: pdf(),
      attachments: [{ kind: "PORTFOLIO", file: pdf() }],
    });
    expect(tables.application[0].source).toBe("portal");
    // Nothing extra was kept, so no details are stored.
    expect(tables.application[0].applicationDetails).toBeUndefined();
  });

  it("refuses bad links, oversized documents and documents over 8 MB together before uploading", async () => {
    const token = svc.portalToken(T);
    const base = { token, jobId: 5, firstName: "A", email: "a@x.io", file: pdf() };
    await expect(svc.applyThroughPortal({ ...base, details: { linkedInUrl: "javascript:alert(1)" } })).rejects.toThrow(/valid web address/);
    await expect(
      svc.applyThroughPortal({ ...base, attachments: [{ kind: "PORTFOLIO", file: pdf(svc.MAX_EXTRA_DOC_BYTES + 1) }] }),
    ).rejects.toMatchObject({ status: 413, message: expect.stringMatching(/3 MB/) });
    await expect(
      svc.applyThroughPortal({
        ...base,
        file: pdf(svc.MAX_CV_BYTES),
        attachments: [
          { kind: "PORTFOLIO", file: pdf(2 * 1024 * 1024) },
          { kind: "COVER_LETTER", file: pdf(2 * 1024 * 1024) },
        ],
      }),
    ).rejects.toThrow(/8 MB/);
    expect(uploadDocument).not.toHaveBeenCalled();
  });
});
