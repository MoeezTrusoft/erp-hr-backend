// HR-REC-JD-03 — an uploaded JD parsed into the company template (DAM OCR text),
// and the saved JD templates HR creates, views, edits and deletes.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const T = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const md = fs.readFileSync(path.resolve("tests/fixtures/jd-frontend-developer.md"), "utf8");
const damPdf = fs.readFileSync(path.resolve("tests/fixtures/jd-frontend-developer.dam-pdf.txt"), "utf8");
// DAM's PDF text: no Markdown, each page on one line.
const flat = md
  .replace(/[#*|]/g, " ")
  .replace(/-{3,}/g, " ")
  .replace(/\n- /g, " • ")
  .replace(/\s+/g, " ");

// ── fakes ───────────────────────────────────────────────────────────────────
let rows;
let seq;
const lower = (v) => String(v ?? "").toLowerCase();
const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (k === "NOT") return !matches(row, v);
    if (k === "OR") return v.some((w) => matches(row, w));
    if (v && typeof v === "object" && "equals" in v) return lower(row[k]) === lower(v.equals);
    if (v && typeof v === "object" && "contains" in v) return lower(row[k]).includes(lower(v.contains));
    return row[k] === v;
  });
const jdTemplate = {
  findFirst: jest.fn(async ({ where }) => rows.find((r) => matches(r, where)) ?? null),
  findMany: jest.fn(async ({ where }) => rows.filter((r) => matches(r, where)).sort((a, b) => b.updatedAt - a.updatedAt)),
  create: jest.fn(async ({ data }) => {
    const row = { id: ++seq, createdAt: new Date(), updatedAt: new Date(Date.now() + seq), ...data };
    rows.push(row);
    return row;
  }),
  update: jest.fn(async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data, { updatedAt: new Date() })),
  delete: jest.fn(async ({ where }) => rows.splice(rows.findIndex((r) => r.id === where.id), 1)[0]),
};

const uploadDocument = jest.fn(async ({ fileName }) => ({ id: 901, fileName }));
let damAsset;
const callDamTool = jest.fn(async () => damAsset);
let localText = "";

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: { jdTemplate, jobRequisition: {}, application: {} } }));
jest.unstable_mockModule("../../src/services/damMcp.client.js", () => ({
  damParent: {
    requisition: (id) => ({ type: "OTHER", id: `hr-requisition:${id}` }),
    candidate: (id) => ({ type: "OTHER", id: `hr-candidate:${id}` }),
  },
  callDamTool,
  uploadDocument,
  downloadDocument: jest.fn(),
}));
jest.unstable_mockModule("../../src/services/resumeParsing.service.js", () => ({
  OPENAI_MODEL: "test-model",
  OPENAI_TIMEOUT_MS: 1000,
  MAX_RESUME_CHARS: 24000,
  extractResumeText: async () => localText,
  getOpenAIClient: async () => {
    throw new Error("OPENAI_API_KEY is not configured");
  },
}));

const { parseJdText, parseSkills, splitFlatTable, parseYears, parseEducation } = await import("../../src/services/jdParse.js");
const svc = await import("../../src/services/jdMatching.service.js");
const templates = await import("../../src/services/jdTemplate.service.js");
const { mcpCtx } = await import("../../src/mcp/context.js");
const asHr = (fn, tenantId = T) => mcpCtx.run({ user: { tenantId, userId: 7 }, permissions: [] }, fn);

const pdf = (name = "JD.pdf") => ({
  fileName: name,
  mimeType: "application/pdf",
  base64Content: Buffer.alloc(400, 1).toString("base64"),
});

beforeEach(() => {
  rows = [];
  seq = 0;
  damAsset = { data: { OCRText: flat, enrichmentStatus: "completed" } };
  localText = "";
  delete process.env.OPENAI_API_KEY;
  callDamTool.mockReset();
  callDamTool.mockImplementation(async () => damAsset);
  uploadDocument.mockClear();
});

// ── the rules that read the company template ────────────────────────────────
describe("parsing the company JD template", () => {
  it("keeps the page header out of the skills table of the uploaded PDF", () => {
    const d = parseJdText(damPdf);
    expect(d.technicalSkills).toHaveLength(12);
    expect(d.technicalSkills.at(-1)).toEqual({ skill: "npm / pnpm", requirement: "Package and dependency management" });
    expect(JSON.stringify(d)).not.toMatch(/TRUSOFT TECHNOLOGIES|2 \/ 2/);
    expect(d.overview).toContain("TruSoft Technologies. The ideal");
  });

  for (const [name, text] of [
    ["Markdown / Word text", md],
    ["DAM OCR text of a PDF (no line breaks)", flat],
    // The real two-page PDF HR uploaded, as DAM's pdfjs text gives it: each page on
    // one line with a running header ("… Job Description 2 / 2") at the top.
    ["DAM text of the uploaded two-page PDF", damPdf],
  ]) {
    it(`fills every section from ${name}`, () => {
      const d = parseJdText(text);
      expect(d._sections).toEqual([
        "overview",
        "responsibilities",
        "technicalSkills",
        "preferredSkills",
        "qualifications",
        "softSkills",
        "kpis",
        "details",
        "offer",
      ]);
      expect(d.overview).toMatch(/^We are looking for a talented/);
      expect(d.overview).toMatch(/cross-functional teams\.$/);
      expect(d.responsibilities).toHaveLength(13);
      expect(d.responsibilities[1]).toBe("Translate Figma designs and wireframes into accurate, functional interfaces.");
      expect(d.technicalSkills).toHaveLength(12);
      expect(d.technicalSkills[1]).toEqual({ skill: "JavaScript (ES6+)", requirement: "Strong proficiency" });
      expect(d.technicalSkills[11]).toEqual({ skill: "npm / pnpm", requirement: "Package and dependency management" });
      expect(d.preferredSkills).toHaveLength(8);
      expect(d.softSkills).toHaveLength(7);
      expect(d.kpis).toHaveLength(8);
      expect(d.offer).toHaveLength(5);
      expect(d.qualifications).toEqual({
        educationLevel: "Bachelor's",
        educationFields: ["Computer Science", "Software Engineering", "Information Technology"],
        minYears: 1,
        maxYears: 3,
        items: [
          "A portfolio or GitHub profile demonstrating practical development skills.",
          "Strong understanding of software development fundamentals.",
        ],
      });
      expect(d.details).toEqual({
        employmentType: "Full-time",
        experienceLevel: "Junior to Mid-Level",
        location: "Karachi, Pakistan",
        reportingTo: "Lead Software Engineer",
        company: "TruSoft Technologies",
        department: "Software Engineering",
      });
      expect(d._title).toBe("Frontend Developer");
    });
  }

  it("reads skills written as 'Skill: requirement' lines and a flattened table", () => {
    expect(parseSkills("React: Strong proficiency\nNode.js - Working knowledge\nDocker")).toEqual([
      { skill: "React", requirement: "Strong proficiency" },
      { skill: "Node.js", requirement: "Working knowledge" },
      { skill: "Docker", requirement: null },
    ]);
    expect(splitFlatTable("Responsive Design Mobile-first and adaptive layouts Browser DevTools Debugging and troubleshooting")).toEqual([
      { skill: "Responsive Design", requirement: "Mobile-first and adaptive layouts" },
      { skill: "Browser DevTools", requirement: "Debugging and troubleshooting" },
    ]);
  });

  it("reads years and education in other wordings", () => {
    expect(parseYears("at least 5 years of experience")).toEqual({ minYears: 5, maxYears: null });
    expect(parseYears("3 to 6 years")).toEqual({ minYears: 3, maxYears: 6 });
    expect(parseEducation("Master's degree in Data Science or a related field")).toEqual({
      level: "Master's",
      fields: ["Data Science"],
    });
  });

  it("a JD with no template headings becomes the overview for HR to sort out", () => {
    const d = parseJdText("We need a warehouse supervisor to run the night shift and keep stock records accurate.");
    expect(d.overview).toMatch(/^We need a warehouse supervisor/);
    expect(d.responsibilities).toEqual([]);
  });
});

// ── upload → DAM → OCR → template ───────────────────────────────────────────
describe("hr_jd_parse", () => {
  it("uploads to DAM, waits for DAM's OCR text and returns the filled template without saving anything", async () => {
    damAsset = { data: { OCRText: "", enrichmentStatus: "processing" } };
    callDamTool.mockImplementationOnce(async () => damAsset).mockImplementation(async () => ({
      data: { OCRText: flat, enrichmentStatus: "completed" },
    }));
    const out = await asHr(() => svc.parseJdUpload({ tenantId: T, file: pdf(), ocrPollMs: 1 }));
    expect(uploadDocument).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: T, parent: expect.objectContaining({ type: "OTHER", id: expect.stringMatching(/^hr-jd-upload:/) }) }),
    );
    expect(callDamTool).toHaveBeenCalledWith("dam_asset_get", { id: "901" }, expect.objectContaining({ tenantId: T }));
    expect(callDamTool.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(out).toMatchObject({ textSource: "dam-ocr", parser: "rules", sectionsFound: 9, title: "Frontend Developer" });
    expect(out.source).toEqual({ mediaId: 901, fileName: "JD.pdf" });
    expect(out.document.technicalSkills).toHaveLength(12);
    expect(rows).toHaveLength(0);
  });

  it("falls back to reading the file itself when DAM has no OCR text (e.g. Word files)", async () => {
    damAsset = { data: { OCRText: null, enrichmentStatus: "completed" } };
    localText = md;
    const out = await asHr(() =>
      svc.parseJdUpload({
        tenantId: T,
        file: { ...pdf("JD.docx"), mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      }),
    );
    expect(out.textSource).toBe("file");
    expect(out.document.responsibilities).toHaveLength(13);
  });

  it("accepts an image (DAM OCR) but refuses one with no readable text, and other file types", async () => {
    damAsset = { data: { OCRText: "", enrichmentStatus: "completed" } };
    await expect(
      asHr(() => svc.parseJdUpload({ tenantId: T, file: { ...pdf("scan.png"), mimeType: "image/png" } })),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      asHr(() => svc.parseJdUpload({ tenantId: T, file: { ...pdf("notes.txt"), mimeType: "text/plain" } })),
    ).rejects.toMatchObject({ status: 400 });
  });
});

// ── saved templates ─────────────────────────────────────────────────────────
describe("JD templates", () => {
  const document = () => parseJdText(md);

  it("creates, lists (with search), gets, edits and deletes a template", async () => {
    const created = await asHr(() =>
      templates.createTemplate({ tenantId: T, name: "  Frontend   Developer ", description: "Web team", document: document() }),
    );
    expect(created).toMatchObject({ name: "Frontend Developer", description: "Web team", minYears: 1, maxYears: 3 });
    expect(created.skills).toHaveLength(12);
    expect(rows[0]).toMatchObject({ tenantId: T, createdById: 7 });

    await asHr(() => templates.createTemplate({ tenantId: T, name: "Backend Developer", document: document() }));
    expect((await templates.listTemplates({ tenantId: T })).items.map((i) => i.name)).toEqual([
      "Backend Developer",
      "Frontend Developer",
    ]);
    expect((await templates.listTemplates({ tenantId: T, search: "web team" })).items.map((i) => i.name)).toEqual([
      "Frontend Developer",
    ]);

    const edited = await asHr(() =>
      templates.updateTemplate({
        tenantId: T,
        id: created.id,
        name: "Senior Frontend Developer",
        document: { ...document(), qualifications: { ...document().qualifications, minYears: 5, maxYears: null } },
      }),
    );
    expect(edited).toMatchObject({ name: "Senior Frontend Developer", minYears: 5, maxYears: null });
    expect((await templates.getTemplate({ tenantId: T, id: created.id })).document.overview).toMatch(/^We are looking/);

    expect(await templates.deleteTemplate({ tenantId: T, id: created.id })).toEqual({ id: created.id, deleted: true });
    await expect(templates.getTemplate({ tenantId: T, id: created.id })).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a duplicate name (any case), an incomplete template and another company's template", async () => {
    await asHr(() => templates.createTemplate({ tenantId: T, name: "QA Engineer", document: document() }));
    await expect(
      asHr(() => templates.createTemplate({ tenantId: T, name: "qa engineer", document: document() })),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      asHr(() => templates.createTemplate({ tenantId: T, name: "Empty", document: { overview: "Hi" } })),
    ).rejects.toMatchObject({ status: 400, message: "Add at least one key responsibility" });
    await expect(templates.getTemplate({ tenantId: OTHER, id: rows[0].id })).rejects.toMatchObject({ status: 404 });
    await expect(templates.deleteTemplate({ tenantId: OTHER, id: rows[0].id })).rejects.toMatchObject({ status: 404 });
    expect(rows).toHaveLength(1);
  });

  it("carries score weights HR sets: 40/40/20 by default, custom ones kept, and they must add up to 100", async () => {
    const plain = await asHr(() => templates.createTemplate({ tenantId: T, name: "Default weights", document: document() }));
    expect(plain.weights).toEqual({ skills: 40, experience: 40, education: 20 });

    const custom = await asHr(() =>
      templates.createTemplate({
        tenantId: T,
        name: "Skills first",
        document: document(),
        weights: { skills: 60, experience: 30, education: 10 },
      }),
    );
    expect(custom.weights).toEqual({ skills: 60, experience: 30, education: 10 });
    expect((await templates.listTemplates({ tenantId: T })).items.find((i) => i.id === custom.id).weights.skills).toBe(60);

    const edited = await asHr(() =>
      templates.updateTemplate({ tenantId: T, id: custom.id, weights: { skills: 20, experience: 50, education: 30 } }),
    );
    expect(edited.weights).toEqual({ skills: 20, experience: 50, education: 30 });

    await expect(
      asHr(() =>
        templates.createTemplate({ tenantId: T, name: "Bad", document: document(), weights: { skills: 50, experience: 30, education: 10 } }),
      ),
    ).rejects.toMatchObject({ status: 400, message: "The weights must add up to 100 (they add up to 90)" });
  });

  it("keeps a pre-interview test with the template, checked like a draft, and removes it with null", async () => {
    const kioskTest = {
      title: "  Frontend basics ",
      durationMinutes: 20,
      passMarkPct: 70,
      questions: [
        { kind: "MCQ", prompt: "What does JSX compile to?", points: 2, options: [{ text: "JS calls" }, { text: "CSS" }], correctOptionId: "o1" },
        { kind: "WRITTEN", prompt: "Explain the virtual DOM", points: 5, options: [{ text: "ignored" }] },
      ],
    };
    const created = await asHr(() => templates.createTemplate({ tenantId: T, name: "With test", document: document(), kioskTest }));
    const full = await templates.getTemplate({ tenantId: T, id: created.id });
    expect(full.kioskTest).toMatchObject({ title: "Frontend basics", durationMinutes: 20, passMarkPct: 70 });
    expect(full.kioskTest.questions).toEqual([
      { kind: "MCQ", prompt: "What does JSX compile to?", points: 2, options: [{ id: "o1", text: "JS calls" }, { id: "o2", text: "CSS" }], correctOptionId: "o1" },
      { kind: "WRITTEN", prompt: "Explain the virtual DOM", points: 5 },
    ]);
    expect((await templates.listTemplates({ tenantId: T })).items[0].testQuestionCount).toBe(2);

    await expect(
      asHr(() => templates.updateTemplate({ tenantId: T, id: created.id, kioskTest: { ...kioskTest, durationMinutes: 999 } })),
    ).rejects.toMatchObject({ status: 422, message: "Time limit must be 5 to 240 minutes" });

    const { Prisma } = await import("@prisma/client");
    await asHr(() => templates.updateTemplate({ tenantId: T, id: created.id, kioskTest: null }));
    expect(rows.find((r) => r.id === created.id).kioskTest).toBe(Prisma.DbNull);
  });
});

describe("About Us", () => {
  const withAbout = `About Us\nTruSoft Technologies builds ERP and SaaS products for growing businesses.\nWe value quality and ownership.\n\n${md}`;

  it("is read from an uploaded JD that has it, and stays out of the job overview", () => {
    const d = parseJdText(withAbout);
    expect(d.aboutUs).toBe("TruSoft Technologies builds ERP and SaaS products for growing businesses. We value quality and ownership.");
    expect(d.overview).toMatch(/^We are looking for/);
    expect(d.responsibilities).toHaveLength(13);
  });

  it("is empty when the JD has none", () => {
    expect(parseJdText(damPdf).aboutUs).toBeNull();
  });

  it("is kept in the saved document and printed first in its text", async () => {
    const { normaliseJdDocument, jdDocumentMarkdown } = await import("../../src/services/jdDocument.js");
    const doc = normaliseJdDocument({ ...parseJdText(md), aboutUs: "  We build ERP software.  " });
    expect(doc.aboutUs).toBe("We build ERP software.");
    const text = jdDocumentMarkdown(doc, "Frontend Developer");
    expect(text.indexOf("## About Us")).toBeGreaterThan(-1);
    expect(text.indexOf("## About Us")).toBeLessThan(text.indexOf("## Job Overview"));
  });
});
