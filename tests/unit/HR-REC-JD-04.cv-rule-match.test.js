// HR-REC-JD-04 — a CV read by DAM's OCR is matched against the requisition's JD
// criteria by rules (no AI key): skills, years and kinds of experience, education.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { Prisma } from "@prisma/client";

delete process.env.OPENAI_API_KEY;

const T = "11111111-1111-1111-1111-111111111111";
const NOW = new Date("2026-12-14T00:00:00Z");

// DAM's PDF text: each page on one line, two spaces where a line ended.
const pdf = (lines) => lines.join("  ");

const criteria = {
  skills: {
    mustHave: ["Node.js", "JavaScript / TypeScript", "PostgreSQL", "Prisma ORM", "REST APIs", "Git & GitHub", "Jest"],
    niceToHave: [
      "Knowledge of message brokers such as RabbitMQ or Kafka.",
      "Experience with CI/CD pipelines and cloud deployment (AWS, Azure or GCP).",
    ],
  },
  experience: {
    minYears: 2,
    maxYears: 4,
    required: true,
    areas: [
      "Design, build and maintain RESTful APIs and service-to-service integrations.",
      "Write unit and integration tests and keep test coverage high.",
    ],
  },
  education: { minimumLevel: "Bachelor's", fields: ["Computer Science", "Software Engineering"], required: true },
};

const strong = pdf([
  "Hira Nadeem",
  "Backend Software Engineer",
  "Professional Summary",
  "Backend engineer with 3 years and 2 months of commercial experience.",
  "Technical Skills",
  "Backend:   Node.js, TypeScript, Express.js, REST APIs",
  "Data:   PostgreSQL, Prisma ORM, Kafka",
  "Quality and tools:   Jest, Docker, Git, GitHub, CI/CD",
  "Professional Experience",
  "Backend Software Engineer | PeopleGrid",
  "Jun 2024 - Present | Karachi",
  "- Designed and maintained REST APIs and service integrations for payroll approvals.",
  "- Wrote unit and integration tests with Jest and kept coverage high.",
  "Associate Backend Developer | PeopleGrid",
  "Oct 2023 - May 2024 | Karachi",
  "Education",
  "BS Software Engineering | Coastal School of Technology | 2019 - 2023",
]);

const weak = pdf([
  "Nimra Asif",
  "Web Developer",
  "Professional Summary",
  "Entry-level web developer with 10 months of experience creating responsive websites.",
  "Technical Skills",
  "Frontend:   HTML, CSS, JavaScript, Bootstrap",
  "Tools:   Git, GitHub, Figma",
  "Professional Experience",
  "Junior Web Developer | Pixel Studio",
  "Feb 2026 - Present | Karachi",
  "- Built landing pages and contact forms.",
  "Education",
  "Diploma in Web Development | Harbor Digital Academy | 2024 - 2025",
]);

describe("matchCv (rules)", () => {
  let matchCv, cvSections, monthsFromRanges, claimedMonths, skillVariants;
  beforeEach(async () => {
    ({ matchCv, cvSections, monthsFromRanges, claimedMonths, skillVariants } = await import("../../src/services/cvMatch.js"));
  });

  it("splits DAM's one-line PDF text into the CV's sections", () => {
    const s = cvSections(strong);
    expect(s.experience).toContain("Jun 2024 - Present | Karachi");
    expect(s.education[0]).toMatch(/^BS Software Engineering/);
    expect(s.skills.join(" ")).toContain("Prisma ORM");
  });

  it("counts dated roles once each, up to today, and reads stated experience", () => {
    expect(monthsFromRanges(["Jun 2024 - Present", "Oct 2023 - May 2024"], NOW)).toBe(39);
    expect(monthsFromRanges(["Jan 2022 - Dec 2023", "Jun 2023 - Mar 2024"], NOW)).toBe(27); // overlap counted once
    expect(claimedMonths("with 3 years and 2 months of commercial experience")).toBe(38);
    expect(claimedMonths("5+ years experience in Java")).toBe(60);
    expect(claimedMonths("with 10 months of experience")).toBe(10);
  });

  it("knows the usual ways a skill is written", () => {
    expect(skillVariants("Node.js")).toEqual(expect.arrayContaining(["node.js", "nodejs", "node"]));
    expect(skillVariants("Prisma ORM")).toContain("prisma");
    expect(skillVariants("REST APIs")).toEqual(expect.arrayContaining(["rest api", "restful"]));
  });

  it("scores a matching CV high with what matched and why", () => {
    const r = matchCv(strong, criteria, { now: NOW });
    expect(r.skills.score).toBe(100);
    expect(r.skills.missing).toEqual([]);
    expect(r.skills.matched).toEqual(expect.arrayContaining(["Prisma ORM", "Git & GitHub", expect.stringMatching(/^Preferred: .*Kafka/)]));
    expect(r.experience.score).toBe(100);
    expect(r.experience.reason).toMatch(/3 years 3 months/);
    expect(r.education).toMatchObject({ score: 100, matched: ["Bachelor's in Software Engineering"] });
    expect(r.candidate).toMatchObject({ name: "Hira Nadeem", totalYears: 3, highestEducation: "Bachelor's" });
  });

  it("says how each section's score was made up", () => {
    const r = matchCv(weak, criteria, { now: NOW });
    expect(r.skills.parts).toEqual([
      { label: "Required skills", detail: "2 of 7 found", score: 29, weight: 85 },
      { label: "Preferred skills", detail: "0 of 2 found", score: 0, weight: 15 },
    ]);
    expect(r.skills.score).toBe(Math.round(0.85 * 29 + 0.15 * 0));
    expect(r.experience.parts[0]).toMatchObject({ label: "Years of experience", detail: "11 months · 2–4 years asked", weight: 70 });
    expect(r.education.parts).toEqual([
      { label: "Degree level", detail: "Diploma · Bachelor's asked", met: false },
      { label: "Field of study", detail: "Not a listed field", met: false },
    ]);
  });

  it("scores a junior, unrelated CV low and lists the missing must-haves", () => {
    const r = matchCv(weak, criteria, { now: NOW });
    expect(r.skills.missing).toEqual(["Node.js", "PostgreSQL", "Prisma ORM", "REST APIs", "Jest"]);
    expect(r.skills.score).toBeLessThan(40);
    expect(r.experience.score).toBeLessThan(50);
    expect(r.experience.reason).toMatch(/11 months.*2–4 years/);
    expect(r.education).toMatchObject({ score: 15, missing: ["Bachelor's"] });
  });

  it("a degree in an unrelated field meets the level but not the field", () => {
    const cv = strong.replace("BS Software Engineering", "BS Mechanical Engineering");
    const r = matchCv(cv, criteria, { now: NOW });
    expect(r.education.score).toBe(70);
    expect(r.education.missing).toEqual(["Computer Science", "Software Engineering"]);
  });

  it("a CV without dates or a degree is scored on what it says", () => {
    const r = matchCv("Ali Khan  Skills  Node.js, PostgreSQL", criteria, { now: NOW });
    expect(r.experience.reason).toMatch(/No dated work experience/);
    expect(r.education.reason).toMatch(/No degree found/);
    expect(r.skills.matched).toEqual(["Node.js", "PostgreSQL"]);
  });
});

describe("scoreApplication without an AI key", () => {
  const dam = jest.fn();
  const downloadDocument = jest.fn(async () => ({ buffer: Buffer.from("x"), mimeType: "application/pdf", fileName: "cv.pdf" }));
  const app = { id: 21, tenantId: T, candidateId: 1, jobRequisitionId: 5 };
  const db = {
    application: {
      findFirst: jest.fn(async () => ({
        ...app,
        candidate: { id: 1, resumeMediaId: 50 },
        jobRequisition: { id: 5, title: "Backend Developer", jdCriteria: criteria, jdCriteriaStatus: "CONFIRMED", scoreWeights: null },
      })),
      update: jest.fn(async ({ data }) => Object.assign(app, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === Prisma.DbNull ? null : v])))),
    },
  };
  let svc;
  beforeEach(async () => {
    jest.resetModules();
    dam.mockReset();
    downloadDocument.mockClear();
    jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
    jest.unstable_mockModule("../../src/services/damMcp.client.js", () => ({
      damParent: { requisition: (id) => ({ type: "OTHER", id: `hr-requisition:${id}` }), candidate: (id) => ({ type: "OTHER", id: `hr-candidate:${id}` }) },
      callDamTool: dam,
      uploadDocument: jest.fn(),
      downloadDocument,
    }));
    jest.unstable_mockModule("../../src/services/resumeParsing.service.js", () => ({
      OPENAI_MODEL: "test-model",
      OPENAI_TIMEOUT_MS: 1000,
      MAX_RESUME_CHARS: 24000,
      extractResumeText: async () => strong,
      getOpenAIClient: async () => {
        throw new Error("the AI must not be called without a key");
      },
    }));
    svc = await import("../../src/services/jdMatching.service.js");
  });

  it("reads the CV text from DAM's OCR and scores it by rules", async () => {
    dam.mockResolvedValue({ data: { id: 50, OCRText: weak, enrichmentStatus: "completed" } });
    const r = await svc.scoreApplication({ tenantId: T, applicationId: 21 });
    expect(dam).toHaveBeenCalledWith("dam_asset_get", { id: "50" }, expect.objectContaining({ tenantId: T, parent: { type: "OTHER", id: "hr-candidate:1" } }));
    expect(downloadDocument).not.toHaveBeenCalled();
    expect(r.matchStatus).toBe("SCORED");
    expect(r.breakdown).toMatchObject({ method: "RULES", model: null, weights: { skills: 40, experience: 40, education: 20 } });
    expect(r.breakdown.sections.skills.missing).toContain("Prisma ORM");
    expect(r.breakdown.sections.skills.parts[0]).toMatchObject({ label: "Required skills", met: null });
    expect(r.matchScore).toBeLessThan(40);
  });

  it("falls back to reading the file when DAM has no OCR text", async () => {
    dam.mockResolvedValue({ data: { id: 50, OCRText: "", enrichmentStatus: "failed" } });
    const r = await svc.scoreApplication({ tenantId: T, applicationId: 21 });
    expect(downloadDocument).toHaveBeenCalled();
    expect(r.matchStatus).toBe("SCORED");
    expect(r.matchScore).toBeGreaterThan(90);
  });
});
