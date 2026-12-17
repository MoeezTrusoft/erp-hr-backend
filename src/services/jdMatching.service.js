// src/services/jdMatching.service.js — HR-REC-JD: detailed JD → CV match → ranking.
//
// 1. HR attaches the detailed JD document (a DAM asset) to a requisition. Its
//    text is extracted and AI turns it into criteria — education, experience,
//    must-have / nice-to-have skills — which HR reviews and edits, together with
//    the section weights (default skills 40 / experience 40 / education 20).
// 2. Every application's CV (the candidate's resumeMediaId) is read and AI
//    scores it 0-100 per section against those criteria, with reasons and the
//    matched / missing items. The overall matchScore is the weighted sum, so
//    the weights stay HR's decision, not the model's.
// 3. Applications are ranked by matchScore for the requisition.
//
// The temporary candidate portal (public, no ERP account) lists POSTED
// requisitions of one company and accepts applications with a CV; see the
// "portal" section. It is reached through a company portal token, signed with
// the server secret, so it can be swapped for the real portal later.
import crypto from "node:crypto";
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { mcpCtx } from "../mcp/context.js";
import { scopedWhere } from "../lib/tenancy.js";
import { callDamTool, damParent, downloadDocument, uploadDocument } from "./damMcp.client.js";
import { jdTemplatePrompt, parseJdText } from "./jdParse.js";
import { matchCv } from "./cvMatch.js";
import { SKILL_RATINGS_SHAPE, normaliseRatings, skillRatingPrompt, skillsSection } from "./skillMatch.js";
import { Prisma } from "@prisma/client";
import {
  criteriaFromJdDocument,
  jdDocumentMarkdown,
  jdDocumentProblem,
  normaliseJdDocument,
} from "./jdDocument.js";
import {
  EMPLOYMENT_TYPES,
  EXPERIENCE_LEVELS,
  SALARY_PERIODS,
  WORK_MODES,
  cleanCareerDetails,
  effectiveCareerDetails,
  idFromSlug,
  isPastClosing,
  jobSlug,
} from "./careerDetails.js";
import { channelsOf } from "./jobPostings.service.js";
import {
  FLAG_LABELS,
  applicationFormFor,
  cleanGuideAnswers,
  knockoutFlags,
  mustHavesForScoring,
  reasonView,
} from "./screeningGuide.service.js";
import {
  OPENAI_MODEL,
  OPENAI_TIMEOUT_MS,
  MAX_RESUME_CHARS,
  extractResumeText,
  getOpenAIClient,
} from "./resumeParsing.service.js";

const fail = (message, status = 409, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

export const DEFAULT_WEIGHTS = Object.freeze({ skills: 40, experience: 40, education: 20 });
export const SECTIONS = ["skills", "experience", "education"];
export const EDUCATION_LEVELS = ["None", "High school", "Diploma", "Associate", "Bachelor's", "Master's", "Doctorate"];
const MAX_JD_CHARS = 20000;
export const MAX_CV_BYTES = 5 * 1024 * 1024;
const CV_TYPES = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc",
};
// Applications still waiting for their first score are retried at most this often.
const SCORE_CONCURRENCY = 3;

// ─── small helpers ──────────────────────────────────────────────────────────

const clampInt = (v, min, max) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
};

const cleanList = (value, max = 30) =>
  [...new Set((Array.isArray(value) ? value : []).map((x) => String(x ?? "").trim()).filter(Boolean))]
    .slice(0, max)
    .map((x) => x.slice(0, 120));

const cleanText = (value, max = 1000) => {
  const s = String(value ?? "").trim();
  return s ? s.slice(0, max) : null;
};

const educationLevel = (value) => {
  if (value == null || value === "") return null;
  const v = String(value).toLowerCase();
  return (
    EDUCATION_LEVELS.find((l) => l.toLowerCase() === v) ||
    (v.includes("phd") || v.includes("doctor") ? "Doctorate" : null) ||
    (v.includes("master") || v.includes("mba") || v.includes("ms ") || v === "ms" ? "Master's" : null) ||
    (v.includes("bachelor") || v.includes("bs") || v.includes("ba") || v.includes("degree") ? "Bachelor's" : null) ||
    (v.includes("associate") ? "Associate" : null) ||
    (v.includes("diploma") ? "Diploma" : null) ||
    (v.includes("high school") || v.includes("matric") || v.includes("intermediate") ? "High school" : null)
  );
};

/** Normalise criteria from AI or from HR's edits into one stable shape. */
export function normaliseCriteria(raw = {}) {
  const edu = raw.education || {};
  const exp = raw.experience || {};
  const sk = raw.skills || {};
  const minYears = exp.minYears == null || exp.minYears === "" ? null : clampInt(exp.minYears, 0, 50);
  const maxYearsRaw = exp.maxYears == null || exp.maxYears === "" ? null : clampInt(exp.maxYears, 0, 60);
  const mustHave = cleanList(sk.mustHave);
  const niceToHave = cleanList(sk.niceToHave).filter((s) => !mustHave.some((m) => m.toLowerCase() === s.toLowerCase()));
  return {
    summary: cleanText(raw.summary, 600),
    education: {
      minimumLevel: educationLevel(edu.minimumLevel),
      fields: cleanList(edu.fields, 10),
      required: Boolean(edu.required),
      notes: cleanText(edu.notes, 400),
    },
    experience: {
      minYears,
      maxYears: maxYearsRaw != null && minYears != null && maxYearsRaw < minYears ? null : maxYearsRaw,
      areas: cleanList(exp.areas, 15),
      required: Boolean(exp.required),
      notes: cleanText(exp.notes, 400),
    },
    skills: { mustHave, niceToHave },
  };
}

/** Weights are whole percentages that must add up to 100. */
export function normaliseWeights(raw) {
  if (!raw) return { ...DEFAULT_WEIGHTS };
  const w = {};
  for (const key of SECTIONS) {
    const n = clampInt(raw[key], 0, 100);
    if (n == null) throw fail(`The ${key} weight must be a number from 0 to 100`, 400);
    w[key] = n;
  }
  const total = SECTIONS.reduce((sum, key) => sum + w[key], 0);
  if (total !== 100) throw fail(`The weights must add up to 100 (they add up to ${total})`, 400);
  return w;
}

const weightsOf = (requisition) => {
  try {
    return requisition?.scoreWeights ? normaliseWeights(requisition.scoreWeights) : { ...DEFAULT_WEIGHTS };
  } catch {
    return { ...DEFAULT_WEIGHTS };
  }
};

const sameWeights = (a, b) => SECTIONS.every((key) => Number(a?.[key]) === Number(b?.[key]));

/**
 * New weights apply to CVs already scored at once: each section score stays,
 * only the weighted total (and so the ranking) is worked out again.
 */
async function reweighScores(tenantId, requisitionId, weights) {
  const scored = await prisma.application.findMany({
    where: scopedWhere(tenantId, { jobRequisitionId: requisitionId, matchStatus: "SCORED" }),
    select: { id: true, matchBreakdown: true },
  });
  let updated = 0;
  for (const app of scored) {
    const breakdown = app.matchBreakdown;
    if (!breakdown?.sections) continue;
    const overall = weightedScore(breakdown.sections, weights);
    await prisma.application.update({
      where: { id: app.id },
      data: { matchScore: overall, matchBreakdown: { ...breakdown, weights, overall } },
    });
    updated += 1;
  }
  if (updated) logger.info({ requisitionId, updated }, "jd: scores re-weighted");
  return updated;
}

export const weightedScore = (sections, weights) =>
  Math.round(SECTIONS.reduce((sum, key) => sum + (Number(sections?.[key]?.score) || 0) * weights[key], 0) / 100);

// User-facing failures use 424 (a service this depends on failed): tool errors
// at 5xx are masked as "Internal server error", and HR needs to know what to do.
export async function askJson(prompt, maxTokens = 2500) {
  let response;
  try {
    const client = await getOpenAIClient();
    response = await client.responses.create(
      {
        model: OPENAI_MODEL,
        input: prompt,
        text: { format: { type: "json_object" } },
        temperature: 0.1,
        max_output_tokens: maxTokens,
      },
      { timeout: OPENAI_TIMEOUT_MS },
    );
  } catch (err) {
    logger.warn({ err: err?.message, status: err?.status }, "jd: AI request failed");
    // Retrying can't help without a key: say what HR's administrator has to set up.
    if (err?.code === "HR-RESUME-NO-KEY")
      throw fail(
        "AI scoring isn't set up yet: the OpenAI API key is missing. Ask your administrator to add it, then score the CVs again.",
        424,
        "HR-JD-AI-NOT-CONFIGURED",
      );
    throw fail("The AI service could not be reached. Please try again in a moment.", 424, "HR-JD-AI-UNAVAILABLE");
  }
  try {
    return JSON.parse(response.output_text || "{}");
  } catch {
    throw fail("The AI returned an unreadable answer. Please try again.", 424, "HR-JD-BAD-JSON");
  }
}

// The signed-in HR user, forwarded to DAM so it applies the asset's own access.
const currentUser = () => {
  const user = mcpCtx.getStore()?.user;
  return user?.userId != null ? { userId: user.userId, email: user.email } : null;
};

async function documentText(buffer, mimeType, fileName, what) {
  const text = await extractResumeText(buffer, mimeType, fileName);
  if (!text || text.length < 40) {
    throw fail(`The ${what} has no readable text. Upload a PDF or Word file that is not a scanned image.`, 422, "HR-JD-NO-TEXT");
  }
  return text;
}

// Reads a DAM file over MCP (dam_asset_download_url): as the HR record that owns
// it (parent) and/or as the signed-in user, whichever the asset allows.
async function readDocument(mediaId, what, { tenantId, parent = null }) {
  const dl = await downloadDocument({ tenantId, user: currentUser(), parent, assetId: mediaId });
  return { text: await documentText(dl.buffer, dl.mimeType, dl.fileName, what), fileName: dl.fileName };
}

async function loadRequisition(tenantId, requisitionId, select) {
  const requisition = await prisma.jobRequisition.findFirst({
    where: scopedWhere(tenantId, { id: Number(requisitionId) }),
    ...(select ? { select } : {}),
  });
  if (!requisition) throw fail("Requisition not found", 404);
  return requisition;
}

// ─── 1. JD document and criteria ────────────────────────────────────────────

const jdPrompt = (title, text) => `You are an experienced technical recruiter. Read the JOB DESCRIPTION for the role "${title}" and extract what a candidate must bring.

Return ONLY a JSON object with exactly this shape:
{
  "summary": "one or two sentences describing the role",
  "education": {
    "minimumLevel": one of ${JSON.stringify(EDUCATION_LEVELS)} or null if not stated,
    "fields": ["relevant fields of study, e.g. Computer Science"],
    "required": true if the JD says the education is mandatory, else false,
    "notes": "anything else about education or certifications, or null"
  },
  "experience": {
    "minYears": minimum years of relevant experience as a number, or null,
    "maxYears": maximum years if stated, else null,
    "areas": ["kinds of experience asked for, e.g. Building React web apps"],
    "required": true if the experience is mandatory, else false,
    "notes": "anything else about experience, or null"
  },
  "skills": {
    "mustHave": ["skills the JD says are required"],
    "niceToHave": ["skills the JD lists as a plus or preferred"]
  }
}
Use short, standard names for skills (e.g. "React", "TypeScript", "REST APIs"). Only include what the JD supports.

JOB DESCRIPTION:
"""
${text.slice(0, MAX_JD_CHARS)}
"""`;

function jdView(requisition) {
  return {
    requisitionId: requisition.id,
    title: requisition.title,
    status: requisition.status,
    jd: requisition.jdMediaId
      ? { mediaId: requisition.jdMediaId, fileName: requisition.jdFileName, chars: requisition.jdText?.length ?? 0 }
      : null,
    // Added manually in the JD template, or read by AI from an uploaded document.
    source: requisition.jdMediaId ? "upload" : requisition.jdDocument ? "manual" : null,
    document: requisition.jdDocument ? normaliseJdDocument(requisition.jdDocument) : null,
    criteria: requisition.jdCriteria ? normaliseCriteria(requisition.jdCriteria) : null,
    criteriaStatus: requisition.jdCriteriaStatus ?? null,
    criteriaUpdatedAt: requisition.jdCriteriaUpdatedAt ?? null,
    weights: weightsOf(requisition),
    defaultWeights: { ...DEFAULT_WEIGHTS },
    educationLevels: EDUCATION_LEVELS,
    // HR-REC-POST: careers-page details HR saved (null until then), and what the
    // page shows once the JD's own job details fill the gaps.
    careerDetails: requisition.careerDetails ? cleanCareerDetails(requisition.careerDetails) : null,
    careerPreview: effectiveCareerDetails(
      requisition.careerDetails,
      requisition.jdDocument ? normaliseJdDocument(requisition.jdDocument) : null,
    ),
    slug: jobSlug(requisition.title, requisition.id),
    // HR-REC-POST: where HR wants it posted (website | linkedin | indeed).
    postingChannels: channelsOf(requisition),
  };
}

/** The careers-page choices, for HR's form. */
export const CAREER_OPTIONS = Object.freeze({
  employmentTypes: EMPLOYMENT_TYPES,
  experienceLevels: EXPERIENCE_LEVELS,
  workModes: WORK_MODES,
  salaryPeriods: SALARY_PERIODS,
});

/** HR-REC-POST: save what the website's careers page shows for this requisition. */
export async function saveCareerDetails({ tenantId, requisitionId, careerDetails }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status === "CLOSED") throw fail("This requisition is closed", 409);
  const clean = careerDetails ? cleanCareerDetails(careerDetails) : null;
  const updated = await prisma.jobRequisition.update({
    where: { id: requisition.id },
    data: { careerDetails: clean ?? Prisma.DbNull },
  });
  return jdView(updated);
}

export async function getJd({ tenantId, requisitionId }) {
  return jdView(await loadRequisition(tenantId, requisitionId));
}

/**
 * Attach (or replace) the JD document and extract fresh criteria from it. The
 * criteria come back EXTRACTED: HR reviews them before they are CONFIRMED.
 */
export async function attachJd({ tenantId, requisitionId, mediaId, file }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status === "CLOSED") throw fail("This requisition is closed", 409);
  const parent = damParent.requisition(requisition.id);
  let text;
  let fileName;
  if (file) {
    // A file from HR's computer: store it in DAM (owned by the requisition) and
    // read the bytes we already have.
    const doc = decodeDocument(file, "job description");
    text = await documentText(doc.buffer, doc.mimetype, doc.originalname, "job description");
    const stored = await uploadDocument({
      tenantId,
      user: currentUser(),
      parent,
      fileName: doc.originalname,
      mimeType: doc.mimetype,
      buffer: doc.buffer,
      title: `JD - ${requisition.title}`,
      tags: ["job-description"],
    });
    mediaId = stored.id;
    fileName = doc.originalname;
  } else if (mediaId) {
    ({ text, fileName } = await readDocument(mediaId, "job description", { tenantId, parent }));
  } else {
    throw fail("Choose the job description document", 400);
  }
  const criteria = normaliseCriteria(await askJson(jdPrompt(requisition.title, text)));
  const updated = await prisma.jobRequisition.update({
    where: { id: requisition.id },
    data: {
      jdMediaId: Number(mediaId),
      jdFileName: fileName ? String(fileName).slice(0, 255) : null,
      jdText: text.slice(0, MAX_JD_CHARS),
      // The uploaded document replaces a JD added manually.
      jdDocument: Prisma.DbNull,
      jdCriteria: criteria,
      jdCriteriaStatus: "EXTRACTED",
      jdCriteriaUpdatedAt: new Date(),
      ...(requisition.scoreWeights ? {} : { scoreWeights: { ...DEFAULT_WEIGHTS } }),
    },
  });
  logger.info({ requisitionId: requisition.id, mediaId: Number(mediaId) }, "jd: criteria extracted");
  return jdView(updated);
}

// ─── Parse an uploaded JD into the template ────────────────────────────────

const OCR_WAIT_MS = 30_000;
const OCR_POLL_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** DAM's OCR text for an asset, once its enrichment job has run (or null). */
async function damOcrText({ tenantId, parent, assetId, waitMs = OCR_WAIT_MS, pollMs = OCR_POLL_MS }) {
  const until = Date.now() + waitMs;
  for (;;) {
    const res = await callDamTool("dam_asset_get", { id: String(assetId) }, { tenantId, user: currentUser(), parent });
    const asset = res?.data ?? res;
    if (!asset) return null;
    const text = String(asset?.OCRText || "").trim();
    if (text) return text;
    if (asset?.enrichmentStatus === "completed" || asset?.enrichmentStatus === "failed") return null;
    if (Date.now() + pollMs > until) return null;
    await sleep(pollMs);
  }
}

/**
 * Upload a JD document to DAM, read it with DAM's OCR and organise it into the
 * company template, so HR sees every field and edits it before saving. Nothing
 * is saved on a requisition or template here; the DAM file is returned so the
 * save can point at it.
 */
export async function parseJdUpload({ tenantId, file, ocrWaitMs, ocrPollMs }) {
  if (!tenantId) throw fail("Your company could not be identified", 400);
  const doc = decodeDocument(file, "job description", JD_PARSE_TYPES);
  const parent = { type: "OTHER", id: `hr-jd-upload:${crypto.randomUUID()}` };
  const stored = await uploadDocument({
    tenantId,
    user: currentUser(),
    parent,
    fileName: doc.originalname,
    mimeType: doc.mimetype,
    buffer: doc.buffer,
    title: `JD - ${doc.originalname}`,
    tags: ["job-description"],
  });

  // DAM's OCR reads PDFs and images; Word files are read here from the bytes.
  let text = null;
  let textSource = "dam-ocr";
  try {
    text = await damOcrText({
      tenantId,
      parent,
      assetId: stored.id,
      ...(ocrWaitMs != null ? { waitMs: ocrWaitMs } : {}),
      ...(ocrPollMs != null ? { pollMs: ocrPollMs } : {}),
    });
  } catch (err) {
    logger.warn({ err: err?.message, assetId: stored.id }, "jd: DAM OCR text unavailable");
  }
  if (!text || text.length < 40) {
    if (doc.mimetype.startsWith("image/"))
      throw fail("No text could be read from this image. Upload a clearer scan, or a PDF or Word file.", 422, "HR-JD-NO-TEXT");
    text = await documentText(doc.buffer, doc.mimetype, doc.originalname, "job description");
    textSource = "file";
  }
  text = text.slice(0, MAX_JD_CHARS);

  // AI organises any layout when it is configured; the rules read the company template.
  let raw = null;
  let parser = "rules";
  if (process.env.OPENAI_API_KEY) {
    try {
      raw = await askJson(jdTemplatePrompt(text, EDUCATION_LEVELS.filter((l) => l !== "None")), 4000);
      parser = "ai";
    } catch (err) {
      logger.warn({ err: err?.message }, "jd: AI parse failed, using the template rules");
    }
  }
  const rules = parseJdText(text);
  const document = normaliseJdDocument(raw || rules);
  const found = [
    document.overview,
    document.responsibilities.length,
    document.technicalSkills.length,
    document.preferredSkills.length,
    document.qualifications.educationLevel || document.qualifications.minYears != null || document.qualifications.items.length,
    document.softSkills.length,
    document.kpis.length,
    Object.values(document.details).some(Boolean),
    document.offer.length,
  ].filter(Boolean).length;
  logger.info({ assetId: stored.id, parser, textSource, found }, "jd: document parsed");
  return {
    document,
    title: rules._title || null,
    source: { mediaId: stored.id, fileName: doc.originalname },
    textSource,
    parser,
    sectionsFound: found,
    sectionsTotal: 9,
  };
}

/**
 * The JD HR added manually (the company template). Its criteria are derived and
 * CONFIRMED at once; it replaces an uploaded JD document.
 */
export async function saveJdDocument({ tenantId, requisitionId, document, weights, source }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status === "CLOSED") throw fail("This requisition is closed", 409);
  const doc = normaliseJdDocument(document);
  const problem = jdDocumentProblem(doc);
  if (problem) throw fail(problem, 400);
  const prevWeights = weightsOf(requisition);
  const nextWeights = normaliseWeights(weights ?? requisition.scoreWeights ?? DEFAULT_WEIGHTS);
  const updated = await prisma.jobRequisition.update({
    where: { id: requisition.id },
    data: {
      jdDocument: doc,
      // Parsed from an uploaded document: keep a pointer to the DAM file.
      jdMediaId: source?.mediaId != null ? Number(source.mediaId) : null,
      jdFileName: source?.fileName ? String(source.fileName).slice(0, 255) : null,
      jdText: jdDocumentMarkdown(doc, requisition.title).slice(0, MAX_JD_CHARS),
      jdCriteria: normaliseCriteria(criteriaFromJdDocument(doc)),
      jdCriteriaStatus: "CONFIRMED",
      jdCriteriaUpdatedAt: new Date(),
      scoreWeights: nextWeights,
    },
  });
  if (!sameWeights(nextWeights, prevWeights)) await reweighScores(tenantId, requisition.id, nextWeights);
  logger.info({ requisitionId: requisition.id }, "jd: manual JD saved");
  return jdView(updated);
}

/** HR's reviewed criteria and weights. `confirm` marks them ready for scoring. */
export async function saveCriteria({ tenantId, requisitionId, criteria, weights, confirm = true }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (!requisition.jdMediaId && !requisition.jdDocument && !criteria) throw fail("Add the job description first", 409);
  const next = criteria ? normaliseCriteria(criteria) : normaliseCriteria(requisition.jdCriteria || {});
  if (confirm && next.skills.mustHave.length === 0 && next.experience.minYears == null && !next.education.minimumLevel) {
    throw fail("Add at least one requirement (a must-have skill, minimum experience or education) before confirming", 400);
  }
  const prevWeights = weightsOf(requisition);
  const nextWeights = normaliseWeights(weights ?? requisition.scoreWeights ?? DEFAULT_WEIGHTS);
  const updated = await prisma.jobRequisition.update({
    where: { id: requisition.id },
    data: {
      jdCriteria: next,
      scoreWeights: nextWeights,
      jdCriteriaStatus: confirm ? "CONFIRMED" : requisition.jdCriteriaStatus ?? "EXTRACTED",
      jdCriteriaUpdatedAt: new Date(),
    },
  });
  if (!sameWeights(nextWeights, prevWeights)) await reweighScores(tenantId, requisition.id, nextWeights);
  return jdView(updated);
}

// ─── 2. CV vs JD scoring ────────────────────────────────────────────────────

// HR-REC-GUIDE B1: the hiring manager's must-haves from Form F1, when set.
const mustHaveBlock = (mustHaves = []) =>
  mustHaves.length
    ? "\nROLE MUST-HAVES (agreed by the hiring manager; list each one the CV does not clearly show under skills.missing or experience.missing):\n" +
      mustHaves.map((m, i) => `${i + 1}. ${m}`).join("\n") +
      "\n"
    : "";

const cvPrompt = (title, criteria, cv, mustHaves = []) => `You are an experienced technical recruiter screening a CV for the role "${title}".
Compare the CV with the REQUIREMENTS and score each section from 0 to 100 using the evidence in the CV only.

Scoring guidance:
- skills: mostly the must-have skills (each missing must-have costs a lot), nice-to-have skills add a little.
- experience: relevant years against the minimum and the kinds of experience asked for. Count only relevant work.
- education: the highest completed level against the minimum and how related the field is. If no education is required, score 100 when nothing contradicts it.
Do not reward things the CV does not show. Be consistent: the same CV must get the same scores.

REQUIREMENTS:
${JSON.stringify(criteria, null, 2)}
${mustHaveBlock(mustHaves)}${skillRatingPrompt(criteria)}

Return ONLY a JSON object with exactly this shape:
{
  ${SKILL_RATINGS_SHAPE}
  "candidate": { "name": "full name from the CV or null", "totalYears": years of relevant experience as a number or null, "highestEducation": one of ${JSON.stringify(EDUCATION_LEVELS)} or null, "educationField": "string or null" },
  "skills": { "score": 0, "matched": ["required or preferred skills the CV shows"], "missing": ["must-have skills the CV does not show"], "reason": "one sentence" },
  "experience": { "score": 0, "matched": ["requested experience the CV shows"], "missing": ["requested experience the CV lacks"], "reason": "one sentence" },
  "education": { "score": 0, "matched": ["education that fits"], "missing": ["education that is missing"], "reason": "one sentence" },
  "summary": "two sentences on overall fit for HR"
}

CV:
"""
${cv.slice(0, MAX_RESUME_CHARS)}
"""`;

const cleanParts = (parts) =>
  parts.slice(0, 4).map((p) => ({
    label: cleanText(p?.label, 60),
    detail: cleanText(p?.detail, 120),
    score: p?.score == null ? null : clampInt(p.score, 0, 100),
    weight: p?.weight == null ? null : clampInt(p.weight, 0, 100),
    met: typeof p?.met === "boolean" ? p.met : null,
  }));

function normaliseScore(raw, criteria, weights) {
  const sections = {};
  for (const key of SECTIONS) {
    const s = raw?.[key] || {};
    sections[key] = {
      score: clampInt(s.score, 0, 100) ?? 0,
      matched: cleanList(s.matched, 30),
      missing: cleanList(s.missing, 30),
      reason: cleanText(s.reason, 400),
      // Rule-based scores say how each section's score was made up.
      ...(Array.isArray(s.parts) ? { parts: cleanParts(s.parts) } : {}),
    };
  }
  // A must-have the model listed as matched can't also be missing.
  sections.skills.missing = sections.skills.missing.filter(
    (m) => !sections.skills.matched.some((x) => x.toLowerCase() === m.toLowerCase()),
  );
  // HR-REC-AISKILL: with per-skill ratings the skills score is worked out from
  // them (related skills count), not taken from the model's single number.
  if (Array.isArray(raw?.skillRatings)) {
    sections.skills = skillsSection(normaliseRatings(raw.skillRatings, criteria));
  }
  const c = raw?.candidate || {};
  return {
    sections,
    weights,
    overall: weightedScore(sections, weights),
    candidate: {
      name: cleanText(c.name, 120),
      totalYears: c.totalYears == null ? null : clampInt(c.totalYears, 0, 60),
      highestEducation: educationLevel(c.highestEducation),
      educationField: cleanText(c.educationField, 120),
    },
    summary: cleanText(raw?.summary, 600),
    mustHaveTotal: criteria.skills.mustHave.length,
    model: OPENAI_MODEL,
  };
}

/**
 * The CV's text as DAM's OCR read it when the file was uploaded. Falls back to
 * reading the file here when DAM has no text for it (e.g. OCR still running or
 * failed), so a CV is never scored on an empty page.
 */
export async function cvText(tenantId, candidate) {
  const parent = damParent.candidate(candidate.id);
  let text = null;
  try {
    text = await damOcrText({ tenantId, parent, assetId: candidate.resumeMediaId });
  } catch (err) {
    logger.warn({ err: err?.message, mediaId: candidate.resumeMediaId }, "jd: DAM OCR text unavailable, reading the file");
  }
  if (text && text.length >= 80) return text;
  return (await readDocument(candidate.resumeMediaId, "CV", { tenantId, parent })).text;
}

/** Score one application now. Failures are stored on the application, not thrown. */
export async function scoreApplication({ tenantId, applicationId }) {
  const application = await prisma.application.findFirst({
    where: scopedWhere(tenantId, { id: Number(applicationId) }),
    include: {
      candidate: { select: { id: true, resumeMediaId: true } },
      jobRequisition: { select: { id: true, title: true, jdCriteria: true, jdCriteriaStatus: true, scoreWeights: true, roleScorecard: true } },
    },
  });
  if (!application) throw fail("Application not found", 404);
  // HR-REC-GUIDE B4/B8: the candidate asked that no AI service reads their CV. A person screens it.
  if (application.aiOptOut) {
    await prisma.application.update({ where: { id: application.id }, data: { matchStatus: "OPTED_OUT", matchError: null } });
    return { applicationId: application.id, matchStatus: "OPTED_OUT", matchScore: null };
  }
  const requisition = application.jobRequisition;
  if (!requisition?.jdCriteria) throw fail("This requisition has no JD criteria yet. Attach the job description first.", 409);
  if (!application.candidate?.resumeMediaId) {
    return recordFailure(application.id, "The candidate has no CV on file");
  }

  await prisma.application.update({ where: { id: application.id }, data: { matchStatus: "PENDING", matchError: null } });
  try {
    const text = await cvText(tenantId, application.candidate);
    const criteria = normaliseCriteria(requisition.jdCriteria);
    const weights = weightsOf(requisition);
    // With an OpenAI key the AI reads the CV like a recruiter; without one the CV
    // is matched against the JD criteria by rules, so screening always works.
    const breakdown = process.env.OPENAI_API_KEY
      ? normaliseScore(await askJson(cvPrompt(requisition.title, criteria, text, mustHavesForScoring(requisition.roleScorecard)), 3500), criteria, weights)
      : { ...normaliseScore(matchCv(text, criteria), criteria, weights), model: null, method: "RULES" };
    const updated = await prisma.application.update({
      where: { id: application.id },
      data: {
        matchStatus: "SCORED",
        matchScore: breakdown.overall,
        matchBreakdown: breakdown,
        matchError: null,
        scoredAt: new Date(),
      },
    });
    return { applicationId: updated.id, matchStatus: updated.matchStatus, matchScore: updated.matchScore, breakdown };
  } catch (err) {
    logger.warn({ err: err?.message, applicationId: application.id }, "jd: CV scoring failed");
    return recordFailure(application.id, err?.status && err.status < 500 ? err.message : "The CV could not be scored. Try again.");
  }
}

async function recordFailure(applicationId, message) {
  await prisma.application.update({
    where: { id: applicationId },
    data: { matchStatus: "FAILED", matchError: String(message).slice(0, 300) },
  });
  return { applicationId, matchStatus: "FAILED", matchScore: null, error: message };
}

/** Re-score every open application of a requisition (e.g. after criteria change). */
export async function scoreRequisition({ tenantId, requisitionId, onlyUnscored = false }) {
  const requisition = await loadRequisition(tenantId, requisitionId, { id: true, jdCriteria: true });
  if (!requisition.jdCriteria) throw fail("Attach the job description first", 409);
  const applications = await prisma.application.findMany({
    where: scopedWhere(tenantId, {
      jobRequisitionId: requisition.id,
      status: "open",
      ...(onlyUnscored ? { NOT: { matchStatus: "SCORED" } } : {}),
    }),
    select: { id: true, aiOptOut: true },
    orderBy: { id: "asc" },
  }).then((rows) => rows.filter((a) => !a.aiOptOut)); // HR-REC-GUIDE: never score an opted-out CV
  const results = [];
  for (let i = 0; i < applications.length; i += SCORE_CONCURRENCY) {
    const batch = applications.slice(i, i + SCORE_CONCURRENCY);
    results.push(...(await Promise.all(batch.map((a) => scoreApplication({ tenantId, applicationId: a.id })))));
  }
  return {
    requisitionId: requisition.id,
    total: results.length,
    scored: results.filter((r) => r.matchStatus === "SCORED").length,
    failed: results.filter((r) => r.matchStatus === "FAILED").length,
  };
}

/** Fire-and-forget scoring for a new application (portal or HR). */
export function scoreInBackground(tenantId, applicationId) {
  const store = mcpCtx.getStore();
  setImmediate(() => {
    mcpCtx
      .run({ ...(store || {}), user: { ...(store?.user || {}), tenantId } }, () => scoreApplication({ tenantId, applicationId }))
      .catch((err) => logger.warn({ err: err?.message, applicationId }, "jd: background scoring failed"));
  });
}

// ─── 3. Ranking ─────────────────────────────────────────────────────────────

const fullName = (c) => [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || c?.email || "Candidate";

export async function rankApplications({ tenantId, requisitionId }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  const applications = await prisma.application.findMany({
    where: scopedWhere(tenantId, { jobRequisitionId: requisition.id }),
    include: {
      candidate: { select: { id: true, firstName: true, lastName: true, email: true, phone: true, resumeMediaId: true } },
    },
  });
  // Scored first, best score first; ties by earlier application. Unscored after.
  const ordered = [...applications].sort((a, b) => {
    const as = a.matchStatus === "SCORED" ? a.matchScore : -1;
    const bs = b.matchStatus === "SCORED" ? b.matchScore : -1;
    return bs - as || a.appliedAt - b.appliedAt;
  });
  let rank = 0;
  const rows = ordered.map((a) => {
    const scored = a.matchStatus === "SCORED" && a.matchScore != null;
    if (scored) rank += 1;
    return {
      applicationId: a.id,
      rank: scored ? rank : null,
      candidateId: a.candidateId,
      candidateName: fullName(a.candidate),
      email: a.candidate?.email ?? null,
      phone: a.candidate?.phone ?? null,
      resumeMediaId: a.candidate?.resumeMediaId ?? null,
      source: a.source ?? "hr",
      stage: a.stage,
      status: a.status,
      appliedAt: a.appliedAt,
      matchStatus: a.matchStatus ?? null,
      matchScore: scored ? a.matchScore : null,
      matchError: a.matchError ?? null,
      breakdown: a.matchBreakdown ?? null,
      scoredAt: a.scoredAt ?? null,
      // HR-REC-GUIDE B4-B6: what the candidate said on Form F2, the flags a
      // person must look at, the AI opt-out, and the F12 reason once closed.
      answers: a.applicationDetails?.guide ?? null,
      flags: (a.screeningFlags || []).map((code) => ({ code, label: FLAG_LABELS[code] ?? code })),
      aiOptOut: Boolean(a.aiOptOut),
      consent: a.consent ?? null,
      reason: reasonView(a),
    };
  });
  return {
    requisition: jdView(requisition),
    total: rows.length,
    scored: rows.filter((r) => r.rank != null).length,
    items: rows,
  };
}

// ─── 4. Temporary candidate portal (public) ─────────────────────────────────

function portalSecret() {
  const secret = process.env.HR_PORTAL_SECRET || process.env.HR_KIOSK_CREDENTIAL_SECRET || process.env.INTERNAL_SERVICE_SECRET;
  if (!secret) throw fail("The careers portal is not configured on this server", 500);
  return secret;
}

const b64url = (s) => Buffer.from(s, "utf8").toString("base64url");
const portalSignature = (tenantId) =>
  crypto.createHmac("sha256", portalSecret()).update(`hr-portal:${tenantId}`).digest("base64url").slice(0, 32);

/** The company's careers-portal token (stable; HR shares the link). */
export function portalToken(tenantId) {
  if (!tenantId) throw fail("No company is selected", 400);
  return `${b64url(String(tenantId))}.${portalSignature(tenantId)}`;
}

const INVALID_PORTAL = "This careers link is not valid. Please check the address.";

export function resolvePortal(token) {
  const [encoded, signature] = String(token || "").trim().split(".");
  if (!encoded || !signature) throw fail(INVALID_PORTAL, 403);
  let tenantId;
  try {
    tenantId = Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    throw fail(INVALID_PORTAL, 403);
  }
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw fail(INVALID_PORTAL, 403);
  const expected = Buffer.from(portalSignature(tenantId));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw fail(INVALID_PORTAL, 403);
  return tenantId;
}

// Run portal work as the company, with no user.
const asCompany = (tenantId, fn) =>
  mcpCtx.run({ user: { tenantId, userId: null, isAdmin: false }, permissions: [], publicPortal: true }, fn);

const asList = (v) => (Array.isArray(v) ? v.filter(Boolean) : []);

// HR-REC-POST: everything the website's careers page shows for one job. The
// JD template supplies the text; careerDetails how, where, when and the pay.
const publicJob = (r, channel = "website") => {
  const doc = r.jdDocument ? normaliseJdDocument(r.jdDocument) : null;
  const crit = r.jdCriteria ? normaliseCriteria(r.jdCriteria) : null;
  const career = effectiveCareerDetails(r.careerDetails, doc);
  const posted = asList(r.postings).find((p) => p.isActive && (p.channel ?? "website") === channel) || null;
  const requirements = doc
    ? [
        ...doc.technicalSkills.map((s) => (s.requirement ? `${s.skill}: ${s.requirement}` : s.skill)),
        ...doc.qualifications.items,
      ]
    : asList(crit?.skills?.mustHave);
  return {
    ...legacyPublicJob(r),
    slug: jobSlug(r.title, r.id),
    department: doc?.details?.department ?? null,
    employmentType: career.employmentType,
    experienceLevel: career.experienceLevel,
    workMode: career.workMode,
    location: career.location,
    shiftTimings: career.shiftTimings,
    salary: career.salary?.show ? (({ show, ...pay }) => pay)(career.salary) : null,
    closingDate: career.closingDate,
    aboutUs: doc?.aboutUs ?? null,
    overview: doc?.overview ?? crit?.summary ?? r.description ?? null,
    responsibilities: doc?.responsibilities ?? [],
    requirements,
    niceToHaves: doc ? [...doc.preferredSkills, ...doc.softSkills] : asList(crit?.skills?.niceToHave),
    benefits: doc?.offer ?? [],
    postedAt: posted?.postedAt ?? r.updatedAt,
    // HR-REC-GUIDE B4: what the careers page needs to show Form F2 for this job.
    // Only the questions, hours and location: never the pay range or must-haves.
    applicationForm: applicationFormFor(r.roleScorecard),
  };
};

const legacyPublicJob = (r) => ({
  id: r.id,
  title: r.title,
  openings: r.openings,
  summary: r.jdCriteria ? normaliseCriteria(r.jdCriteria).summary : null,
  description: r.description ?? null,
  requirements: r.requirements ?? null,
  skills: r.jdCriteria ? normaliseCriteria(r.jdCriteria).skills : null,
  experience: r.jdCriteria
    ? (({ minYears, maxYears, areas }) => ({ minYears, maxYears, areas }))(normaliseCriteria(r.jdCriteria).experience)
    : null,
  education: r.jdCriteria
    ? (({ minimumLevel, fields }) => ({ minimumLevel, fields }))(normaliseCriteria(r.jdCriteria).education)
    : null,
  // The JD HR added in the company template (null for an uploaded document).
  document: r.jdDocument ? normaliseJdDocument(r.jdDocument) : null,
  postedAt: r.updatedAt,
});

const JOB_SELECT = {
  id: true,
  title: true,
  openings: true,
  description: true,
  requirements: true,
  jdCriteria: true,
  jdDocument: true,
  careerDetails: true,
  roleScorecard: true,
  updatedAt: true,
  postings: { select: { isActive: true, postedAt: true, channel: true }, orderBy: { postedAt: "desc" }, take: 10 },
};

// A posted job whose closing date has passed is no longer shown or open.
const openJob = (job) => job && !isPastClosing(job.careerDetails ? cleanCareerDetails(job.careerDetails) : null);

// The careers list is the website's; "indeed" lists the jobs for the website's Indeed feed.
export const PORTAL_LIST_CHANNELS = ["website", "indeed"];

export const listPortalJobs = async ({ token, channel = "website" }) => {
  if (!PORTAL_LIST_CHANNELS.includes(channel)) throw fail("Unknown job list", 400);
  const tenantId = resolvePortal(token);
  return asCompany(tenantId, async () => {
    const jobs = await prisma.jobRequisition.findMany({
      // HR-REC-POST: only jobs HR chose to list on the website. Others still open by
      // direct link (LinkedIn / Indeed send applicants to the job's own page).
      where: { tenantId, status: "POSTED", postingChannels: { has: channel } },
      select: JOB_SELECT,
      orderBy: { updatedAt: "desc" },
      take: 100,
    });
    return { items: jobs.filter(openJob).map((job) => publicJob(job, channel)) };
  });
};

// The website links jobs by slug ("backend-developer-42"); the old portal by id.
const jobIdFrom = (jobId, slug) => {
  const id = jobId != null && jobId !== "" ? Number(jobId) : idFromSlug(slug);
  if (!Number.isInteger(id) || id < 1) throw fail("This job is no longer open for applications", 404);
  return id;
};

export const getPortalJob = async ({ token, jobId, slug }) => {
  const tenantId = resolvePortal(token);
  const id = jobIdFrom(jobId, slug);
  return asCompany(tenantId, async () => {
    const job = await prisma.jobRequisition.findFirst({
      where: { tenantId, id, status: "POSTED" },
      select: JOB_SELECT,
    });
    if (!openJob(job)) throw fail("This job is no longer open for applications", 404);
    return publicJob(job);
  });
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// A JD to parse can also be a scan or photo: DAM's OCR reads images.
const JD_PARSE_TYPES = {
  ...CV_TYPES,
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/tiff": ".tiff",
};

export function decodeDocument(file, what = "CV", types = CV_TYPES, maxBytes = MAX_CV_BYTES) {
  const fileName = String(file?.fileName || "").trim().slice(0, 200);
  const mimeType = String(file?.mimeType || "").trim().toLowerCase();
  const found = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const alias = { jpeg: "jpg", tif: "tiff" };
  const ext = found && Object.values(types).includes(`.${alias[found] || found}`) ? `.${alias[found] || found}` : null;
  if (!fileName || !(types[mimeType] || ext))
    throw fail(`Upload the ${what} as a PDF or Word document${types === CV_TYPES ? "" : ", or an image of it"}`, 400);
  const base64 = String(file?.base64Content || "").replace(/^data:[^,]*,/, "");
  if (!base64) throw fail(`Attach the ${what}`, 400);
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length < 100) throw fail(`The ${what} file is empty`, 400);
  if (buffer.length > maxBytes)
    throw fail(`The ${what} must be ${Math.round(maxBytes / 1024 / 1024)} MB or smaller`, 413);
  const type = types[mimeType] ? mimeType : Object.keys(types).find((t) => types[t] === ext) || "application/octet-stream";
  return { buffer, mimetype: type, originalname: fileName };
}

/** A candidate applies through the portal with their details and CV. */
// Where an application came from: the website's apply link carries ?src=.
export const APPLICATION_SOURCES = ["website", "linkedin", "indeed", "portal"];
const sourceOf = (value) => (APPLICATION_SOURCES.includes(String(value || "").toLowerCase()) ? String(value).toLowerCase() : "portal");

// Extra documents with a website application. With the CV they must fit one
// MCP request (12 MB at the gateway, base64 adds a third).
export const MAX_EXTRA_DOC_BYTES = 3 * 1024 * 1024;
export const MAX_APPLICATION_BYTES = 8 * 1024 * 1024;
const EXTRA_DOCS = { PORTFOLIO: "portfolio", COVER_LETTER: "cover letter" };

const httpUrl = (value, label) => {
  const s = cleanText(value, 500);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    return u.toString();
  } catch {
    throw fail(`Enter a valid web address for ${label}`, 400);
  }
};

/** What a website applicant sent besides their contact details and CV. */
function cleanApplicationDetails(raw = {}) {
  const history = (Array.isArray(raw.employmentHistory) ? raw.employmentHistory : [])
    .slice(0, 10)
    .map((h) => ({
      employer: cleanText(h?.employer, 200),
      title: cleanText(h?.title, 200),
      duration: cleanText(h?.duration, 100),
    }))
    .filter((h) => h.employer || h.title);
  let availableFrom = null;
  if (raw.availableFrom) {
    const d = new Date(raw.availableFrom);
    if (Number.isNaN(d.getTime())) throw fail("Enter a valid availability date", 400);
    availableFrom = d.toISOString().slice(0, 10);
  }
  const salary = raw.expectedSalary == null || raw.expectedSalary === "" ? null : Number(raw.expectedSalary);
  if (salary != null && (!Number.isFinite(salary) || salary < 0 || salary > 1e9))
    throw fail("Enter your expected salary as an amount", 400);
  const details = {
    linkedInUrl: httpUrl(raw.linkedInUrl, "your LinkedIn profile"),
    portfolioUrl: httpUrl(raw.portfolioUrl, "your portfolio"),
    expectedSalary: salary == null ? null : Math.round(salary),
    availableFrom,
    academics: cleanText(raw.academics, 300),
    certifications: cleanText(raw.certifications, 300),
    skills: cleanText(raw.skills, 500),
    employmentHistory: history,
  };
  return Object.values(details).some((v) => (Array.isArray(v) ? v.length : v != null)) ? details : null;
}

export const applyThroughPortal = async ({
  token,
  jobId,
  slug,
  firstName,
  lastName,
  email,
  phone,
  location,
  coverNote,
  file,
  source,
  details: rawDetails,
  guide = null,
  attachments = [],
}) => {
  const tenantId = resolvePortal(token);
  const requisitionId = jobIdFrom(jobId, slug);
  const first = cleanText(firstName, 80);
  const last = cleanText(lastName, 80);
  const mail = String(email || "").trim().toLowerCase();
  if (!first) throw fail("Enter your first name", 400);
  if (!EMAIL.test(mail) || mail.length > 160) throw fail("Enter a valid email address", 400);
  const cv = decodeDocument(file, "CV");
  const details = cleanApplicationDetails(rawDetails || {});
  const extras = (Array.isArray(attachments) ? attachments : []).slice(0, 2).map((a) => {
    const what = EXTRA_DOCS[a?.kind];
    if (!what) throw fail("Unknown document type", 400);
    return { kind: a.kind, doc: decodeDocument(a.file, what, CV_TYPES, MAX_EXTRA_DOC_BYTES) };
  });
  const total = cv.buffer.length + extras.reduce((n, e) => n + e.doc.buffer.length, 0);
  if (total > MAX_APPLICATION_BYTES) throw fail("Your documents together must be 8 MB or smaller", 413);

  return asCompany(tenantId, async () => {
    const job = await prisma.jobRequisition.findFirst({
      where: { tenantId, id: requisitionId, status: "POSTED" },
      select: { id: true, jdCriteria: true, careerDetails: true, roleScorecard: true },
    });
    if (!openJob(job)) throw fail("This job is no longer open for applications", 404);
    // HR-REC-GUIDE B4/B5: Form F2. A careers form that sends it gets the full
    // rules (starred fields, truth and privacy confirmations); an older form that
    // does not still works. A "No" on hours or location flags, never rejects.
    const f2 = guide
      ? cleanGuideAnswers(guide, { strict: true, roleQuestion: applicationFormFor(job.roleScorecard).questionTwo })
      : { answers: null, consent: null };
    const aiOptOut = f2.consent?.aiOptOut === true;
    const flags = knockoutFlags(f2.answers);

    const existing = await prisma.candidate.findFirst({ where: { tenantId, email: mail }, select: { id: true } });
    if (existing) {
      const already = await prisma.application.findFirst({
        where: { tenantId, candidateId: existing.id, jobRequisitionId: job.id },
        select: { id: true },
      });
      if (already) throw fail("You have already applied for this job with this email address", 409);
    }

    const contact = {
      firstName: first,
      lastName: last,
      phone: cleanText(phone, 40),
      location: cleanText(location, 120),
    };
    let candidate = existing
      ? await prisma.candidate.update({ where: { id: existing.id }, data: contact })
      : await prisma.candidate.create({
          data: { ...contact, email: mail, source: sourceOf(source) === "portal" ? "Careers portal" : "Careers website", tenantId },
        });

    // The CV is stored over DAM MCP, owned by the candidate, so HR (and
    // background scoring) can read it back whichever job it was sent for.
    let stored;
    try {
      stored = await uploadDocument({
        tenantId,
        parent: damParent.candidate(candidate.id),
        fileName: cv.originalname,
        mimeType: cv.mimetype,
        buffer: cv.buffer,
        title: `CV - ${[first, last].filter(Boolean).join(" ")}`,
        tags: ["cv", "careers-portal"],
      });
    } catch (err) {
      if (!existing) await prisma.candidate.delete({ where: { id: candidate.id } }).catch(() => {});
      logger.warn({ err: err?.message }, "portal: CV upload failed");
      throw fail("Your CV could not be uploaded. Please try again.", 424);
    }
    candidate = await prisma.candidate.update({ where: { id: candidate.id }, data: { resumeMediaId: stored.id } });

    // Portfolio and cover letter: kept with the candidate in DAM. One that fails
    // to upload is left out rather than losing the application.
    const documents = [];
    for (const extra of extras) {
      try {
        const saved = await uploadDocument({
          tenantId,
          parent: damParent.candidate(candidate.id),
          fileName: extra.doc.originalname,
          mimeType: extra.doc.mimetype,
          buffer: extra.doc.buffer,
          title: `${extra.kind === "PORTFOLIO" ? "Portfolio" : "Cover letter"} - ${[first, last].filter(Boolean).join(" ")}`,
          tags: [extra.kind === "PORTFOLIO" ? "portfolio" : "cover-letter", "careers-portal"],
        });
        documents.push({ kind: extra.kind, mediaId: saved.id, fileName: extra.doc.originalname });
      } catch (err) {
        logger.warn({ err: err?.message, kind: extra.kind }, "portal: extra document upload failed");
      }
    }
    const applicationDetails =
      details || documents.length || f2.answers
        ? { ...(details || {}), documents, ...(f2.answers ? { guide: f2.answers } : {}) }
        : null;

    const application = await prisma.application.create({
      data: {
        candidateId: candidate.id,
        jobRequisitionId: job.id,
        tenantId,
        source: sourceOf(source),
        ...(applicationDetails ? { applicationDetails } : {}),
        ...(f2.consent ? { consent: f2.consent } : {}),
        aiOptOut,
        screeningFlags: flags,
        matchStatus: aiOptOut ? "OPTED_OUT" : job.jdCriteria ? "PENDING" : null,
      },
    });
    if (coverNote && cleanText(coverNote, 2000)) {
      await prisma.candidate.update({
        where: { id: candidate.id },
        data: { notes: `Cover note (job #${job.id}): ${cleanText(coverNote, 2000)}` },
      });
    }
    if (job.jdCriteria && !aiOptOut) scoreInBackground(tenantId, application.id);
    // HR-REC-CANDB: read the CV into the candidate's profile (skills, education, work history).
    // Not when the candidate opted out of AI reading their CV.
    if (!aiOptOut) import("./candidateDatabase.service.js")
      .then((m) => m.parseCandidateInBackground(tenantId, candidate.id))
      .catch((err) => logger.warn({ err: err?.message }, "portal: CV parsing not started"));
    logger.info({ requisitionId: job.id, applicationId: application.id }, "portal: application received");
    return { received: true, reference: `APP-${String(application.id).padStart(5, "0")}` };
  });
};

export const __test = { normaliseScore, decodeDocument, jdPrompt, cvPrompt, publicJob, cleanApplicationDetails, sourceOf, jdView };
