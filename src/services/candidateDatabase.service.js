// src/services/candidateDatabase.service.js — HR-REC-CANDB: the central
// candidate database.
//
// Every candidate the company has (careers-portal applicants, people HR adds
// from a CV, talent-pool entries) in one searchable list. Each CV is read by AI
// into an ATS profile (cvProfile.js): contact details, current title, years of
// experience, work history, education, rated skills and competencies,
// certifications and languages. The searchable parts are copied onto the
// candidate (headline, experienceYears, highestEducation, searchText) and the
// skills into CandidateSkill, so the list can filter without reading JSON.
//
// Parsing runs automatically when a CV arrives (in the background for portal
// applications and replaced CVs) and again on HR's request. The sha256 of the
// CV text is kept, so an unchanged CV is not sent to the AI twice.
import crypto from "node:crypto";
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { mcpCtx } from "../mcp/context.js";
import { scopedWhere } from "../lib/tenancy.js";
import { callDamTool, damParent, uploadDocument } from "./damMcp.client.js";
import { askJson, cvText, decodeDocument, scoreInBackground } from "./jdMatching.service.js";
import { MAX_RESUME_CHARS, OPENAI_MODEL, extractResumeText } from "./resumeParsing.service.js";
import { EDUCATION_LEVELS, cvProfilePrompt, normaliseCvProfile, searchTextOf } from "./cvProfile.js";

const fail = (message, status = 409, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

export const PARSE_STATUSES = ["NONE", "PENDING", "PARSED", "FAILED"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PAGE_SIZE = 100;

const clean = (v, max = 200) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};
const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex");
const fullName = (c) => [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || c?.email || "Candidate";

// The signed-in HR user, forwarded to DAM so it applies the asset's own access.
const currentUser = () => {
  const user = mcpCtx.getStore()?.user;
  return user?.userId != null ? { userId: user.userId, email: user.email } : null;
};

async function loadCandidate(tenantId, candidateId) {
  const id = Number(candidateId);
  if (!Number.isInteger(id) || id <= 0) throw fail("Choose a candidate", 400);
  const candidate = await prisma.candidate.findFirst({ where: scopedWhere(tenantId, { id }) });
  if (!candidate) throw fail("Candidate not found", 404);
  return candidate;
}

// HR-facing wording for an AI failure; the JD helper's messages talk about scoring.
const aiProblem = (err) => {
  if (err?.code === "HR-JD-AI-NOT-CONFIGURED")
    return "CV reading isn't set up yet: the OpenAI API key is missing. Ask your administrator to add it.";
  if (err?.code === "HR-JD-AI-UNAVAILABLE") return "The AI service could not be reached. Try reading the CV again in a moment.";
  if (err?.code === "HR-JD-BAD-JSON") return "The AI returned an unreadable answer. Try reading the CV again.";
  return clean(err?.message, 300) || "The CV could not be read.";
};

/** Reads CV text with AI into the stored profile shape. */
export async function profileFromText(text) {
  const answer = await askJson(cvProfilePrompt(text, MAX_RESUME_CHARS), 4000);
  return normaliseCvProfile(answer);
}

// Writes a parsed profile onto the candidate: the snapshot, the searchable
// columns and the AI-rated skills. Contact details only fill gaps; HR's own
// edits are never overwritten.
async function saveProfile(candidate, profile, { textHash, mediaId }) {
  const contact = profile.contact;
  const gaps = {};
  if (!candidate.lastName && contact.lastName) gaps.lastName = contact.lastName;
  if (!candidate.phone && contact.phone) gaps.phone = contact.phone;
  if (!candidate.location && contact.location) gaps.location = contact.location;

  const skills = [...profile.skills, ...profile.competencies];
  // One step after another, not an array $transaction: HR's tenant-scope
  // extension starts each query as soon as it is built, so an array batch would
  // not keep the delete before the insert.
  await prisma.candidateSkill.deleteMany({ where: { candidateId: candidate.id, source: "ai-resume" } });
  // Skills HR typed in by hand keep their row; the AI's copy is skipped.
  await prisma.candidateSkill.createMany({
      data: skills.map((s) => ({
        candidateId: candidate.id,
        name: s.name,
        category: s.category,
        score: s.score,
        level: s.level,
        source: "ai-resume",
        tenantId: candidate.tenantId,
      })),
      skipDuplicates: true,
    });
  await prisma.candidate.update({
      where: { id: candidate.id },
      data: {
        ...gaps,
        parsedResume: { ...profile, mediaId: mediaId ?? candidate.resumeMediaId ?? null, model: OPENAI_MODEL, parsedAt: new Date().toISOString() },
        headline: profile.headline,
        experienceYears: profile.experienceYears,
        highestEducation: profile.highestEducation,
        searchText: searchTextOf(profile),
        cvParseStatus: "PARSED",
        cvParseError: null,
        cvParsedAt: new Date(),
        cvTextHash: textHash,
      },
    });
}

const markFailed = (candidateId, message) =>
  prisma.candidate
    .update({ where: { id: candidateId }, data: { cvParseStatus: "FAILED", cvParseError: clean(message, 300) } })
    .catch((err) => logger.warn({ err: err?.message, candidateId }, "candb: could not record the parse failure"));

/**
 * Read a candidate's CV into their profile. Skips a CV whose text is unchanged
 * since the last successful read unless `force` is set. Throws for HR to see;
 * the failure is also stored on the candidate.
 */
export async function parseCandidateCv({ tenantId, candidateId, force = false }) {
  const candidate = await loadCandidate(tenantId, candidateId);
  if (!candidate.resumeMediaId) {
    await prisma.candidate.update({ where: { id: candidate.id }, data: { cvParseStatus: "NONE", cvParseError: null } });
    throw fail("This candidate has no CV yet. Upload one first.", 400);
  }
  let text;
  try {
    text = await cvText(tenantId, candidate);
  } catch (err) {
    await markFailed(candidate.id, err?.message);
    throw err;
  }
  const textHash = hashOf(text);
  if (!force && candidate.cvParseStatus === "PARSED" && candidate.cvTextHash === textHash) {
    return { candidateId: candidate.id, skipped: true, status: "PARSED" };
  }
  try {
    const profile = await profileFromText(text);
    await saveProfile(candidate, profile, { textHash });
    logger.info({ candidateId: candidate.id, skills: profile.skills.length }, "candb: CV read");
    return { candidateId: candidate.id, skipped: false, status: "PARSED" };
  } catch (err) {
    const message = aiProblem(err);
    await markFailed(candidate.id, message);
    throw fail(message, err?.status && err.status < 500 ? err.status : 424, err?.code);
  }
}

/** Mark the CV as waiting and read it after the current request finishes. */
export function parseCandidateInBackground(tenantId, candidateId) {
  const store = mcpCtx.getStore();
  const id = Number(candidateId);
  prisma.candidate
    .update({ where: { id }, data: { cvParseStatus: "PENDING", cvParseError: null } })
    .catch(() => {});
  setImmediate(() => {
    mcpCtx
      .run({ ...(store || {}), user: { ...(store?.user || {}), tenantId } }, () => parseCandidateCv({ tenantId, candidateId: id }))
      .catch((err) => logger.warn({ err: err?.message, candidateId: id }, "candb: background CV reading failed"));
  });
}

/**
 * HR adds a candidate from a CV. The CV is read first, so name, email and
 * phone can come from it; anything HR typed wins. An email already in the
 * database is refused with that candidate's id, so HR can open them instead.
 */
export async function addCandidateFromCv({ tenantId, file, firstName, lastName, email, phone, location, source, notes, requisitionId }) {
  const cv = decodeDocument(file, "CV");
  // HR adds a candidate while looking at one requisition: they apply to it.
  const job = requisitionId ? await loadRequisition(tenantId, requisitionId) : null;
  const text = await extractResumeText(cv.buffer, cv.mimetype, cv.originalname).catch(() => "");
  if (!text || text.length < 40) {
    throw fail("This CV has no readable text. Upload a PDF or Word file that is not a scanned image.", 422, "HR-CANDB-NO-TEXT");
  }
  let profile;
  let parseError = null;
  try {
    profile = await profileFromText(text);
  } catch (err) {
    // The candidate is still added from what HR typed; the CV can be read again later.
    parseError = aiProblem(err);
    profile = null;
  }
  const contact = profile?.contact || {};
  const mail = (clean(email, 160) || contact.email || "").toLowerCase();
  if (!EMAIL.test(mail)) {
    throw fail(
      profile ? "The CV has no email address. Enter the candidate's email." : `Enter the candidate's email. ${parseError}`,
      400,
      "HR-CANDB-EMAIL",
    );
  }
  const first = clean(firstName, 80) || contact.firstName;
  if (!first) throw fail("Enter the candidate's first name", 400);

  const existing = await prisma.candidate.findFirst({ where: scopedWhere(tenantId, { email: mail }), select: { id: true } });
  if (existing && job) {
    // Already in the database: they apply to this requisition with the CV on file.
    const applied = await prisma.application.findFirst({ where: scopedWhere(tenantId, { candidateId: existing.id, jobRequisitionId: job.id }), select: { id: true } });
    if (applied) {
      throw Object.assign(fail(`${mail} has already applied to ${job.title} (candidate #${existing.id})`, 409, "HR-CANDB-APPLIED"), {
        candidateId: existing.id,
      });
    }
    const application = await applyTo(tenantId, existing.id, job);
    return { candidateId: existing.id, applicationId: application.id, existing: true, status: "EXISTING" };
  }
  if (existing) {
    throw Object.assign(fail(`A candidate with ${mail} is already in the database (candidate #${existing.id})`, 409, "HR-CANDB-EXISTS"), {
      candidateId: existing.id,
    });
  }

  let candidate = await prisma.candidate.create({
    data: {
      firstName: first,
      lastName: clean(lastName, 80) || contact.lastName || null,
      email: mail,
      phone: clean(phone, 40) || contact.phone || null,
      location: clean(location, 120) || contact.location || null,
      source: clean(source, 60) || "Added by HR",
      notes: clean(notes, 2000),
      tenantId,
      cvParseStatus: "PENDING",
    },
  });
  try {
    const stored = await uploadDocument({
      tenantId,
      user: currentUser(),
      parent: damParent.candidate(candidate.id),
      fileName: cv.originalname,
      mimeType: cv.mimetype,
      buffer: cv.buffer,
      title: `CV - ${fullName(candidate)}`,
      tags: ["cv", "candidate-database"],
    });
    candidate = await prisma.candidate.update({ where: { id: candidate.id }, data: { resumeMediaId: stored.id } });
  } catch (err) {
    await prisma.candidate.delete({ where: { id: candidate.id } }).catch(() => {});
    logger.warn({ err: err?.message }, "candb: CV upload failed");
    throw fail("The CV could not be stored. Please try again.", 424);
  }

  if (profile) await saveProfile(candidate, profile, { textHash: hashOf(text) });
  else await markFailed(candidate.id, parseError);
  const applicationId = job ? (await applyTo(tenantId, candidate.id, job)).id : null;
  return {
    candidateId: candidate.id,
    applicationId,
    status: profile ? "PARSED" : "FAILED",
    ...(parseError ? { parseError } : {}),
  };
}

/** HR replaces a candidate's CV; the new one is read straight away. */
export async function replaceCandidateCv({ tenantId, candidateId, file }) {
  const candidate = await loadCandidate(tenantId, candidateId);
  const cv = decodeDocument(file, "CV");
  const stored = await uploadDocument({
    tenantId,
    user: currentUser(),
    parent: damParent.candidate(candidate.id),
    fileName: cv.originalname,
    mimeType: cv.mimetype,
    buffer: cv.buffer,
    title: `CV - ${fullName(candidate)}`,
    tags: ["cv", "candidate-database"],
  });
  await prisma.candidate.update({ where: { id: candidate.id }, data: { resumeMediaId: stored.id } });
  try {
    return await parseCandidateCv({ tenantId, candidateId: candidate.id, force: true });
  } catch (err) {
    // The new CV is stored either way; the profile shows why it wasn't read.
    return { candidateId: candidate.id, status: "FAILED", parseError: err?.message };
  }
}

/** A short-lived link HR's browser can open the CV with. */
export async function candidateCvLink({ tenantId, candidateId }) {
  const candidate = await loadCandidate(tenantId, candidateId);
  if (!candidate.resumeMediaId) throw fail("This candidate has no CV yet", 404);
  const meta = await callDamTool(
    "dam_asset_download_url",
    { assetId: String(candidate.resumeMediaId) },
    { tenantId, user: currentUser(), parent: damParent.candidate(candidate.id) },
  );
  if (!meta?.url || !/^https?:\/\//i.test(meta.url)) throw fail("The CV link could not be made. Please try again.", 424);
  return { url: meta.url, expiresAt: meta.expiresAt ?? null };
}

// ─── listing ────────────────────────────────────────────────────────────────

const statusOf = (c) => (c.resumeMediaId ? c.cvParseStatus || "PENDING" : "NONE");

const words = (search) =>
  String(search || "")
    .toLowerCase()
    .split(/[\s,]+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
    .slice(0, 6);

// A requisition id, or "none" for candidates who have not applied to any job.
const requisitionScope = (requisitionId) => {
  if (requisitionId === "none") return { applications: { none: {} } };
  const id = Number(requisitionId);
  return Number.isInteger(id) && id > 0 ? { applications: { some: { jobRequisitionId: id } } } : null;
};

export function listWhere(tenantId, { search, skill, status, source, minYears, education, requisitionId } = {}) {
  const and = [];
  const scope = requisitionScope(requisitionId);
  if (scope) and.push(scope);
  for (const w of words(search)) {
    and.push({
      OR: [
        { firstName: { contains: w, mode: "insensitive" } },
        { lastName: { contains: w, mode: "insensitive" } },
        { email: { contains: w, mode: "insensitive" } },
        { phone: { contains: w } },
        { headline: { contains: w, mode: "insensitive" } },
        { location: { contains: w, mode: "insensitive" } },
        { searchText: { contains: w } },
      ],
    });
  }
  const skillName = clean(skill, 80);
  if (skillName) and.push({ candidateSkills: { some: { name: { contains: skillName, mode: "insensitive" } } } });
  if (status === "NONE") and.push({ resumeMediaId: null });
  else if (status === "PENDING") and.push({ resumeMediaId: { not: null }, OR: [{ cvParseStatus: "PENDING" }, { cvParseStatus: null }, { cvParseStatus: "NONE" }] });
  else if (PARSE_STATUSES.includes(status)) and.push({ resumeMediaId: { not: null }, cvParseStatus: status });
  const src = clean(source, 60);
  if (src) and.push({ source: src });
  const years = Number(minYears);
  if (minYears != null && minYears !== "" && Number.isFinite(years) && years > 0) and.push({ experienceYears: { gte: years } });
  const level = EDUCATION_LEVELS.indexOf(education);
  if (level >= 0) and.push({ highestEducation: { in: EDUCATION_LEVELS.slice(level) } });
  and.push({ status: { not: "deleted" } });
  return scopedWhere(tenantId, and.length ? { AND: and } : {});
}

const ORDER = {
  newest: [{ createdAt: "desc" }, { id: "desc" }],
  oldest: [{ createdAt: "asc" }, { id: "asc" }],
  name: [{ firstName: "asc" }, { lastName: "asc" }, { id: "asc" }],
  experience: [{ experienceYears: { sort: "desc", nulls: "last" } }, { id: "desc" }],
};

const listItem = (c) => ({
  id: c.id,
  name: fullName(c),
  firstName: c.firstName,
  lastName: c.lastName,
  email: c.email,
  phone: c.phone,
  location: c.location,
  source: c.source,
  status: c.status,
  headline: c.headline,
  experienceYears: c.experienceYears,
  highestEducation: c.highestEducation,
  topSkills: (c.candidateSkills || []).map((s) => ({ name: s.name, level: s.level, score: s.score })),
  skillCount: c._count?.candidateSkills ?? 0,
  applicationCount: c._count?.applications ?? 0,
  // The application for the requisition being viewed, when one is chosen.
  application: c.applications?.[0]
    ? {
        id: c.applications[0].id,
        stage: c.applications[0].stage,
        matchScore: c.applications[0].matchStatus === "SCORED" ? c.applications[0].matchScore : null,
        matchStatus: c.applications[0].matchStatus,
        source: c.applications[0].source,
        appliedAt: c.applications[0].appliedAt,
      }
    : null,
  hasCv: Boolean(c.resumeMediaId),
  cvStatus: statusOf(c),
  cvParsedAt: c.cvParsedAt,
  createdAt: c.createdAt,
});

export async function listCandidates({ tenantId, page = 1, pageSize = 20, sort = "newest", ...filters }) {
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(pageSize) || 20));
  const current = Math.max(1, Number(page) || 1);
  const where = listWhere(tenantId, filters);
  // The totals cover the chosen requisition (or everyone), before the other filters.
  const base = listWhere(tenantId, { requisitionId: filters.requisitionId });
  const jobId = Number(filters.requisitionId);
  const forJob = Number.isInteger(jobId) && jobId > 0;
  const requisition = forJob ? await loadRequisition(tenantId, jobId) : null;
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);

  const [total, rows, all, parsed, failed, noCv, thisMonth, sources] = await Promise.all([
    prisma.candidate.count({ where }),
    prisma.candidate.findMany({
      where,
      orderBy: ORDER[sort] || ORDER.newest,
      skip: (current - 1) * size,
      take: size,
      include: {
        candidateSkills: { where: { category: "skill" }, orderBy: [{ score: { sort: "desc", nulls: "last" } }, { name: "asc" }], take: 5 },
        _count: { select: { candidateSkills: true, applications: true } },
        ...(forJob ? { applications: { where: { jobRequisitionId: jobId }, take: 1 } } : {}),
      },
    }),
    prisma.candidate.count({ where: base }),
    prisma.candidate.count({ where: { AND: [base, { resumeMediaId: { not: null }, cvParseStatus: "PARSED" }] } }),
    prisma.candidate.count({ where: { AND: [base, { resumeMediaId: { not: null }, cvParseStatus: "FAILED" }] } }),
    prisma.candidate.count({ where: { AND: [base, { resumeMediaId: null }] } }),
    prisma.candidate.count({ where: { AND: [base, { createdAt: { gte: monthStart } }] } }),
    prisma.candidate.groupBy({ by: ["source"], where: base, _count: { _all: true } }),
  ]);

  return {
    items: rows.map(listItem),
    total,
    page: current,
    pageSize: size,
    totalPages: Math.max(1, Math.ceil(total / size)),
    summary: {
      total: all,
      parsed,
      failed,
      pending: Math.max(0, all - parsed - failed - noCv),
      noCv,
      addedThisMonth: thisMonth,
    },
    sources: sources
      .filter((s) => s.source)
      .map((s) => ({ source: s.source, count: s._count._all }))
      .sort((a, b) => b.count - a.count),
    educationLevels: EDUCATION_LEVELS,
    requisition: requisition ? { id: requisition.id, title: requisition.title, status: requisition.status, hasCriteria: Boolean(requisition.jdCriteria) } : null,
  };
}

async function applyTo(tenantId, candidateId, job) {
  const application = await prisma.application.create({
    data: { candidateId, jobRequisitionId: job.id, tenantId, source: "hr", matchStatus: job.jdCriteria ? "PENDING" : null },
  });
  // Scored against the job's JD like a careers-site application.
  if (job.jdCriteria) scoreInBackground(tenantId, application.id);
  return application;
}

async function loadRequisition(tenantId, requisitionId) {
  const id = Number(requisitionId);
  if (!Number.isInteger(id) || id <= 0) throw fail("Choose a requisition", 400);
  const job = await prisma.jobRequisition.findFirst({
    where: scopedWhere(tenantId, { id }),
    select: { id: true, title: true, status: true, jdCriteria: true },
  });
  if (!job) throw fail("Requisition not found", 404);
  return job;
}

/** Everything the profile shows: details, the read CV and the jobs applied for. */
export async function getCandidateProfile({ tenantId, candidateId }) {
  const candidate = await loadCandidate(tenantId, candidateId);
  const [skills, applications, pools] = await Promise.all([
    prisma.candidateSkill.findMany({
      where: { candidateId: candidate.id },
      orderBy: [{ score: { sort: "desc", nulls: "last" } }, { name: "asc" }],
    }),
    prisma.application.findMany({
      where: scopedWhere(tenantId, { candidateId: candidate.id }),
      orderBy: { appliedAt: "desc" },
      include: { jobRequisition: { select: { id: true, title: true, status: true } } },
    }),
    prisma.talentPool.findMany({
      where: scopedWhere(tenantId, { candidateId: candidate.id }),
      select: { id: true, poolName: true, addedAt: true },
    }),
  ]);
  const parsed = candidate.parsedResume && typeof candidate.parsedResume === "object" ? candidate.parsedResume : null;
  // Profiles read before HR-REC-CANDB only have skills and certifications.
  const profile = parsed?.contact
    ? parsed
    : parsed
      ? { ...normaliseCvProfile({ skills: parsed.skills, competencies: parsed.competencies, certifications: parsed.certifications }), legacy: true }
      : null;

  return {
    id: candidate.id,
    name: fullName(candidate),
    firstName: candidate.firstName,
    lastName: candidate.lastName,
    email: candidate.email,
    phone: candidate.phone,
    location: candidate.location,
    source: candidate.source,
    status: candidate.status,
    notes: candidate.notes,
    headline: candidate.headline,
    experienceYears: candidate.experienceYears,
    highestEducation: candidate.highestEducation,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    cv: {
      hasCv: Boolean(candidate.resumeMediaId),
      mediaId: candidate.resumeMediaId,
      status: statusOf(candidate),
      error: candidate.cvParseError,
      parsedAt: candidate.cvParsedAt,
    },
    profile,
    skills: skills.map((s) => ({ id: s.id, name: s.name, category: s.category, score: s.score, level: s.level, source: s.source })),
    applications: applications.map((a) => ({
      id: a.id,
      requisitionId: a.jobRequisitionId,
      jobTitle: a.jobRequisition?.title || "Job",
      jobStatus: a.jobRequisition?.status || null,
      stage: a.stage,
      open: a.status !== "closed",
      matchScore: a.matchStatus === "SCORED" ? a.matchScore : null,
      source: a.source,
      appliedAt: a.appliedAt,
    })),
    talentPools: pools.map((p) => ({ id: p.id, name: p.poolName, addedAt: p.addedAt })),
  };
}
