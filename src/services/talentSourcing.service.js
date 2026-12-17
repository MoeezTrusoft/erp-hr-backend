// HR-REC-SOURCE — AI talent sourcing from the company's own candidate
// database. For a requisition, every candidate whose CV has been read and who
// has not applied to it yet (past applicants to other jobs, people HR added)
// is first narrowed down by rules on their read CV (skills, years,
// education), then the AI rates the best of them against the job's criteria
// and says why. HR adds the ones they like as applicants; they are then
// scored like any other application.
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { scopedWhere } from "../lib/tenancy.js";
import { skillVariants } from "./cvMatch.js";
import { EDUCATION_LEVELS } from "./cvProfile.js";
import { askJson, normaliseCriteria, scoreInBackground } from "./jdMatching.service.js";

const fail = (message, status = 409, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const text = (v, max) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};
const fullName = (c) => [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || c?.email || "Candidate";
const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9+#]+/g, " ")
    .trim();

/** How many candidates the AI is shown, and how many suggestions come back. */
export const SHORTLIST = 25;
export const DEFAULT_LIMIT = 10;
export const MAX_ADD = 50;

// What the sourcing needs to know about each candidate.
export const POOL_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  headline: true,
  experienceYears: true,
  highestEducation: true,
  source: true,
  parsedResume: true,
  candidateSkills: { select: { name: true } },
  applications: { select: { jobRequisition: { select: { title: true } } }, take: 3, orderBy: { appliedAt: "desc" } },
};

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

/** Does one of the candidate's skills name this required skill (or a spelling of it)? */
export function hasSkill(candidateSkills, skill) {
  const theirs = candidateSkills.map((s) => ` ${norm(s)} `);
  return skillVariants(skill).some((v) => {
    const n = norm(v);
    return n && theirs.some((t) => t.includes(` ${n} `));
  });
}

/**
 * The rule-based first pass, 0-100: share of skills named on the CV (must-haves
 * 80%, nice-to-haves 20%), years against the minimum, education against the
 * minimum. Weighted like the requisition's fit score.
 */
export function quickFit(candidate, criteria, weights = { skills: 40, experience: 40, education: 20 }) {
  const names = (candidate.candidateSkills || []).map((s) => s.name);
  const must = criteria.skills.mustHave;
  const nice = criteria.skills.niceToHave;
  const covered = [...must, ...nice].filter((s) => hasSkill(names, s));
  const share = (list) => (list.length ? list.filter((s) => covered.includes(s)).length / list.length : null);
  const m = share(must);
  const n = share(nice);
  const skills = m == null && n == null ? 1 : n == null ? m : m == null ? n : m * 0.8 + n * 0.2;

  const min = criteria.experience.minYears;
  const years = candidate.experienceYears;
  const experience = !min ? 1 : years == null ? 0.3 : Math.min(1, years / min);

  const need = EDUCATION_LEVELS.indexOf(criteria.education.minimumLevel);
  const have = EDUCATION_LEVELS.indexOf(candidate.highestEducation);
  const education = need <= 0 ? 1 : have < 0 ? 0.4 : have >= need ? 1 : 0.5;

  const fit = Math.round(skills * weights.skills + experience * weights.experience + education * weights.education);
  return { fit, covered, gaps: must.filter((s) => !covered.includes(s)) };
}

const profileFor = (c) => ({
  id: c.id,
  title: c.headline,
  years: c.experienceYears,
  education: c.highestEducation,
  skills: (c.candidateSkills || []).map((s) => s.name).slice(0, 30),
  summary: text(c.parsedResume?.summary, 400),
  recentJobs: (c.parsedResume?.experience || []).slice(0, 3).map((e) => [e.title, e.company].filter(Boolean).join(" at ")),
});

const sourcingPrompt = (title, criteria, profiles) => `You are an experienced recruiter sourcing candidates for the role "${title}" from the company's own candidate database.
Rate how well each candidate below fits the REQUIREMENTS, from 0 to 100, using only their profile. A closely related skill counts for most of a required one (e.g. Express.js for Node.js backend). Be consistent and strict: 70+ means worth contacting now.

REQUIREMENTS:
${JSON.stringify(criteria, null, 2)}

CANDIDATES:
${JSON.stringify(profiles)}

Return ONLY a JSON object: { "candidates": [{ "id": number, "fit": 0, "strengths": ["up to 4 short points"], "gaps": ["up to 3 short points"], "reason": "one sentence for HR" }] } with every candidate listed once.`;

/**
 * Suggested candidates for a requisition, best fit first. Candidates who
 * already applied to it, or whose CV has not been read, are left out.
 */
export async function sourceCandidates({ tenantId, requisitionId, limit = DEFAULT_LIMIT }) {
  const job = await loadRequisition(tenantId, requisitionId);
  if (!job.jdCriteria) throw fail("Attach the job description first: candidates are matched against its criteria.", 409, "HR-SOURCE-NO-JD");
  const criteria = normaliseCriteria(job.jdCriteria);
  const size = Math.min(25, Math.max(1, Number(limit) || DEFAULT_LIMIT));

  const pool = await prisma.candidate.findMany({
    where: scopedWhere(tenantId, {
      status: { not: "deleted" },
      cvParseStatus: "PARSED",
      applications: { none: { jobRequisitionId: job.id } },
    }),
    select: POOL_SELECT,
  });

  const { method, items } = await rankPool({ job, criteria, pool, size });
  return {
    requisition: { id: job.id, title: job.title, status: job.status },
    method,
    considered: pool.length,
    items,
  };
}

/** Rules first, then the AI on the best of them; best fit first. */
export async function rankPool({ job, criteria, pool, size = DEFAULT_LIMIT }) {
  const ranked = pool
    .map((c) => ({ c, quick: quickFit(c, criteria) }))
    .sort((a, b) => b.quick.fit - a.quick.fit || b.c.id - a.c.id)
    .slice(0, SHORTLIST);

  let method = "RULES";
  let rated = new Map();
  if (ranked.length && process.env.OPENAI_API_KEY) {
    try {
      const answer = await askJson(sourcingPrompt(job.title, criteria, ranked.map((r) => profileFor(r.c))), 4000);
      for (const r of Array.isArray(answer?.candidates) ? answer.candidates : []) {
        const id = Number(r?.id);
        const fit = Math.round(Number(r?.fit));
        if (!ranked.some((x) => x.c.id === id) || !Number.isFinite(fit) || rated.has(id)) continue;
        rated.set(id, {
          fit: Math.max(0, Math.min(100, fit)),
          strengths: (Array.isArray(r.strengths) ? r.strengths : []).map((s) => text(s, 100)).filter(Boolean).slice(0, 4),
          gaps: (Array.isArray(r.gaps) ? r.gaps : []).map((s) => text(s, 100)).filter(Boolean).slice(0, 3),
          reason: text(r.reason, 300),
        });
      }
      method = "AI";
    } catch (err) {
      // Suggestions still come back, ranked by the rules.
      logger.warn({ err: err?.message, requisitionId: job.id }, "source: AI rating failed, using the rule-based fit");
      rated = new Map();
    }
  }

  const items = ranked
    .map(({ c, quick }) => {
      const ai = rated.get(c.id);
      return {
        candidateId: c.id,
        name: fullName(c),
        email: c.email,
        headline: c.headline,
        experienceYears: c.experienceYears,
        highestEducation: c.highestEducation,
        source: c.source,
        otherJobs: c.applications.map((a) => a.jobRequisition?.title).filter(Boolean),
        fit: ai ? ai.fit : quick.fit,
        strengths: ai ? ai.strengths : quick.covered.slice(0, 4).map((s) => `Has ${s}`),
        gaps: ai ? ai.gaps : quick.gaps.slice(0, 3).map((s) => `No ${s} on the CV`),
        reason: ai?.reason ?? null,
        skillsCovered: quick.covered,
      };
    })
    .sort((a, b) => b.fit - a.fit || a.candidateId - b.candidateId)
    .slice(0, size);
  return { method, items };
}

/** HR adds suggested candidates as applicants; each is scored against the JD. */
export async function addSourcedApplicants({ tenantId, requisitionId, candidateIds }) {
  const job = await loadRequisition(tenantId, requisitionId);
  if (job.status === "CLOSED") throw fail("This requisition is closed", 409);
  const ids = [...new Set((candidateIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw fail("Choose at least one candidate", 400);
  if (ids.length > MAX_ADD) throw fail(`Add at most ${MAX_ADD} candidates at a time`, 400);

  const candidates = await prisma.candidate.findMany({
    where: scopedWhere(tenantId, { id: { in: ids }, status: { not: "deleted" } }),
    select: { id: true, applications: { where: { jobRequisitionId: job.id }, select: { id: true } } },
  });
  const added = [];
  const skipped = [];
  for (const c of candidates) {
    if (c.applications.length) {
      skipped.push(c.id);
      continue;
    }
    const application = await prisma.application.create({
      data: { candidateId: c.id, jobRequisitionId: job.id, tenantId, source: "sourced", matchStatus: "PENDING" },
    });
    scoreInBackground(tenantId, application.id);
    added.push({ candidateId: c.id, applicationId: application.id });
  }
  const unknown = ids.filter((id) => !candidates.some((c) => c.id === id));
  return { requisitionId: job.id, added, skipped, notFound: unknown };
}
