// src/services/interviewRounds.service.js — HR-REC-ROUNDS
//
// Multiple interview rounds per requisition, interviewer scorecards built from
// templates, and the hiring manager's decision prompt.
//
//   * PLAN     — each requisition has an ordered list of rounds (Screening →
//                Technical → Manager → …). A round says who interviews, for how
//                long, which scorecard template they fill in and who decides.
//   * SCORECARD— a panel member rates every criterion 1–5, recommends, and
//                writes a summary. Submitting LOCKS the card (ported Phase 3.4
//                rule): changing it later needs an amendment reason, which is
//                appended to the card's amendment log.
//   * PROMPT   — when the last panel member submits, the round's decider gets
//                an email (through Communication) and the interview appears in
//                the "Decisions waiting" queue. Notification Hub is deferred
//                ERP-wide; this is the stand-in.
//   * DECIDE   — Next round / Hold / Reject through the ported outcome gate
//                (submitted scorecard required, reason required to reject).
//                Reject closes the application; Next round hands back the next
//                round of the plan so HR can invite straight away.
//
// Sequential awaits on purpose (HR's tenant-scope extension + RLS).

import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { logAction } from "../utils/logs.js";
import { validateCriteria } from "../lib/scorecardTemplates.js";
import { upsertInterviewScorecard } from "./interview-scorecard.service.js";
import {
  createTemplate,
  deactivateTemplate,
  listTemplates,
  resolveForInterview,
  updateTemplate,
} from "./scorecardTemplate.service.js";
import { consolidateInterviewFeedback, setInterviewOutcome } from "./interviewMgmt.service.js";
import { updateApplicationStage } from "./applicationService.js";
import { checkReason, hasMustHaves } from "./screeningGuide.service.js";
import { summariesForApplications } from "./preInterviewTest.service.js";
import {
  cleanF6,
  f6Flags,
  mustHavesOf,
  GUIDE_RECOMMENDATIONS,
  EVIDENCE_REQUIRED_FOR,
  DECLARATIONS,
  QUESTION_BANK,
  SUGGESTED_PER_RATING,
  MAX_QUESTIONS_PER_RATING,
  cleanRoundQuestions,
} from "./interviewGuideRules.js";
import { sendSystemEmail } from "./commMail.client.js";
import { askJson } from "./jdMatching.service.js";
import { INTERVIEW_TYPES, inviteOrigin } from "./interviewScheduling.service.js";

const fail = (message, status = 409, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

export const MAX_ROUNDS = 8;
export const MAX_PANEL = 6;
export const RECOMMENDATIONS = ["STRONG_HIRE", "HIRE", "HOLD", "REJECTED", "STRONG_NO_HIRE"];
export const DECISIONS = ["NEXT_ROUND", "HOLD", "REJECTED"];
const CLOSED = new Set(["hired", "rejected"]);

// No template on the round → the four ratings the legacy screen always used,
// so old interviews and new ones read the same.
export const DEFAULT_CRITERIA = [
  { key: "technicalSkills", label: "Technical skills", weight: null, required: true, numeric: false, guidance: null },
  { key: "problemSolving", label: "Problem solving", weight: null, required: true, numeric: false, guidance: null },
  { key: "communication", label: "Communication", weight: null, required: true, numeric: false, guidance: null },
  { key: "cultureFit", label: "Culture fit", weight: null, required: true, numeric: false, guidance: null },
];

const ids = (list) => [...new Set((Array.isArray(list) ? list : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
const personName = (e) =>
  (e?.employee_name || [e?.first_name, e?.last_name].filter(Boolean).join(" ")).trim() || (e?.id ? `Employee ${e.id}` : null);
const candidateName = (c) => [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || "Candidate";
const NAME_SELECT = { id: true, employee_name: true, first_name: true, last_name: true };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const round1 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10) / 10);

async function employeeNames(tenantId, list) {
  const all = ids(list);
  if (!all.length) return new Map();
  const rows = await prisma.employee.findMany({ where: { id: { in: all }, tenant_id: tenantId }, select: NAME_SELECT });
  return new Map(rows.map((r) => [r.id, personName(r)]));
}

async function loadRequisition(tenantId, jobRequisitionId) {
  const req = await prisma.jobRequisition.findFirst({
    where: { tenantId, id: Number(jobRequisitionId) || -1 },
    select: { id: true, title: true, requestedById: true, jdText: true, description: true, jdCriteria: true },
  });
  if (!req) throw fail("Job requisition not found", 404);
  return req;
}

// ── Plan ─────────────────────────────────────────────────────────────────────

function roundView(r, names) {
  return {
    id: r.id,
    position: r.position,
    name: r.name,
    interviewType: r.interviewType,
    durationMinutes: r.durationMinutes,
    interviewerIds: r.interviewerIds,
    interviewers: r.interviewerIds.map((id) => ({ id, name: names.get(id) || `Employee ${id}` })),
    templateId: r.templateId,
    template: r.template ? { id: r.template.id, name: r.template.name, criteriaCount: Array.isArray(r.template.criteria) ? r.template.criteria.length : 0 } : null,
    deciderId: r.deciderId,
    decider: r.deciderId ? names.get(r.deciderId) || `Employee ${r.deciderId}` : null,
    questions: Array.isArray(r.questions) ? r.questions : [],
  };
}

export async function listRounds({ tenantId, jobRequisitionId }) {
  const req = await loadRequisition(tenantId, jobRequisitionId);
  const rounds = await prisma.interviewRound.findMany({
    where: { tenantId, jobRequisitionId: req.id, isActive: true },
    orderBy: { position: "asc" },
    include: { template: { select: { id: true, name: true, criteria: true } } },
  });
  const names = await employeeNames(tenantId, [req.requestedById, ...rounds.flatMap((r) => [...r.interviewerIds, r.deciderId])]);
  return {
    requisition: {
      id: req.id,
      title: req.title,
      defaultDeciderId: req.requestedById ?? null,
      defaultDecider: req.requestedById ? names.get(req.requestedById) || null : null,
    },
    rounds: rounds.map((r) => roundView(r, names)),
    // HR-REC-GUIDE B13: questions from guide section 7 to choose from (Form F5).
    questionBank: QUESTION_BANK,
    questionRules: { suggestedPerRating: SUGGESTED_PER_RATING, maxPerRating: MAX_QUESTIONS_PER_RATING },
  };
}

/** Replace the plan with `rounds` (in order). Removed rounds are retired, not deleted, so past interviews keep their round. */
export async function saveRounds({ tenantId, jobRequisitionId, rounds, actorId = null }) {
  const req = await loadRequisition(tenantId, jobRequisitionId);
  if (!Array.isArray(rounds)) throw fail("Send the rounds as a list.", 400);
  if (rounds.length > MAX_ROUNDS) throw fail(`A plan can have at most ${MAX_ROUNDS} rounds.`, 400);

  const clean = rounds.map((r, i) => {
    const label = `Round ${i + 1}`;
    const name = String(r?.name ?? "").trim().slice(0, 80);
    if (!name) throw fail(`${label}: give the round a name.`, 400);
    const interviewType = String(r?.interviewType || "PANEL").toUpperCase();
    if (!INTERVIEW_TYPES.includes(interviewType)) throw fail(`${label}: unknown interview type.`, 400);
    const durationMinutes = Number(r?.durationMinutes ?? 60);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 480)
      throw fail(`${label}: length must be between 15 minutes and 8 hours.`, 400);
    const interviewerIds = ids(r?.interviewerIds);
    if (interviewerIds.length > MAX_PANEL) throw fail(`${label}: at most ${MAX_PANEL} interviewers.`, 400);
    // HR-REC-GUIDE B13: questions chosen per rating. Not sent = keep what the round has.
    const questions = cleanRoundQuestions(r?.questions, label);
    return {
      questions,
      id: Number(r?.id) || null,
      name,
      interviewType,
      durationMinutes,
      interviewerIds,
      templateId: Number(r?.templateId) || null,
      deciderId: Number(r?.deciderId) || null,
    };
  });

  // Every person and template must belong to this tenant.
  const people = ids(clean.flatMap((r) => [...r.interviewerIds, r.deciderId]));
  if (people.length) {
    const found = await prisma.employee.findMany({ where: { id: { in: people }, tenant_id: tenantId }, select: { id: true } });
    const missing = people.filter((id) => !found.some((f) => f.id === id));
    if (missing.length) throw fail("Some interviewers or deciders were not found.", 400);
  }
  const templateIds = ids(clean.map((r) => r.templateId));
  if (templateIds.length) {
    const found = await prisma.scorecardTemplate.findMany({ where: { tenantId, id: { in: templateIds }, isActive: true }, select: { id: true } });
    if (found.length !== templateIds.length) throw fail("A chosen scorecard template no longer exists.", 400);
  }

  const existing = await prisma.interviewRound.findMany({ where: { tenantId, jobRequisitionId: req.id, isActive: true }, select: { id: true } });
  const keep = new Set();
  for (const [i, r] of clean.entries()) {
    const data = {
      position: i + 1,
      name: r.name,
      interviewType: r.interviewType,
      durationMinutes: r.durationMinutes,
      interviewerIds: r.interviewerIds,
      templateId: r.templateId,
      deciderId: r.deciderId,
      ...(r.questions ? { questions: r.questions } : {}),
    };
    if (r.id && existing.some((e) => e.id === r.id)) {
      await prisma.interviewRound.update({ where: { id: r.id }, data });
      keep.add(r.id);
    } else {
      const row = await prisma.interviewRound.create({ data: { ...data, tenantId, jobRequisitionId: req.id } });
      keep.add(row.id);
    }
  }
  const retired = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
  if (retired.length) await prisma.interviewRound.updateMany({ where: { tenantId, id: { in: retired } }, data: { isActive: false } });

  await logAction({
    employeeId: Number(actorId) || null,
    type: "UPDATE",
    module: "Interview Rounds",
    result: "SUCCESS",
    notes: `Interview plan for requisition "${req.id}" saved (${clean.length} round(s)${retired.length ? `, ${retired.length} retired` : ""}).`,
    tenantId,
  });
  return listRounds({ tenantId, jobRequisitionId: req.id });
}

// ── One candidate's progress through the plan ───────────────────────────────

const submittedOf = (iv) => (iv?.scorecards || []).filter((c) => c.submittedAt);
const panelHeard = (iv) => {
  const done = new Set(submittedOf(iv).map((c) => c.reviewerId));
  return (iv?.interviewers || []).every((x) => done.has(x.employeeId));
};

function roundState(iv, invite, now) {
  if (iv) {
    if (iv.decision === "NEXT_ROUND") return "PASSED";
    if (iv.decision === "REJECTED") return "REJECTED";
    if (iv.decision === "HOLD") return "ON_HOLD";
    if (iv.status === "NO_SHOW") return "NO_SHOW";
    if (iv.scheduledAt > now) return "SCHEDULED";
    if (submittedOf(iv).length && panelHeard(iv)) return "AWAITING_DECISION";
    return "AWAITING_FEEDBACK";
  }
  if (invite) return "INVITED";
  return "NOT_STARTED";
}

export async function applicationRounds({ tenantId, applicationId, now = new Date() }) {
  const app = await prisma.application.findFirst({
    where: { tenantId, id: Number(applicationId) || -1 },
    select: { id: true, stage: true, jobRequisitionId: true, candidate: { select: { firstName: true, lastName: true } } },
  });
  if (!app) throw fail("Application not found", 404);
  const plan = await listRounds({ tenantId, jobRequisitionId: app.jobRequisitionId });
  const interviews = await prisma.interview.findMany({
    where: { tenantId, applicationId: app.id, status: { not: "CANCELLED" } },
    orderBy: { scheduledAt: "desc" },
    select: {
      id: true,
      roundId: true,
      scheduledAt: true,
      status: true,
      decision: true,
      interviewType: true,
      interviewers: { select: { employeeId: true } },
      scorecards: { select: { reviewerId: true, submittedAt: true, overallScore: true } },
    },
  });
  const invites = await prisma.interviewInvite.findMany({
    where: { tenantId, applicationId: app.id, status: "SENT", expiresAt: { gt: now } },
    select: { id: true, roundId: true, expiresAt: true },
  });

  let blocked = CLOSED.has(app.stage);
  const rounds = plan.rounds.map((r) => {
    const iv = interviews.find((x) => x.roundId === r.id) || null;
    const invite = invites.find((x) => x.roundId === r.id) || null;
    const state = roundState(iv, invite, now);
    const submitted = submittedOf(iv);
    const out = {
      ...r,
      state,
      interviewId: iv?.id ?? null,
      scheduledAt: iv?.scheduledAt ?? null,
      inviteId: invite?.id ?? null,
      feedback: iv ? { panel: iv.interviewers.length, submitted: submitted.length } : null,
      averageScore: round1(submitted.length ? submitted.reduce((s, c) => s + (c.overallScore || 0), 0) / submitted.length : null),
      canInvite: !blocked && (state === "NOT_STARTED" || state === "INVITED"),
    };
    // A round can only start once every earlier round has been passed.
    if (state !== "PASSED") blocked = true;
    return out;
  });
  const next = rounds.find((r) => r.canInvite) || null;
  return {
    applicationId: app.id,
    candidate: candidateName(app.candidate),
    stage: app.stage,
    requisition: plan.requisition,
    rounds,
    nextRoundId: next?.id ?? null,
    allPassed: rounds.length > 0 && rounds.every((r) => r.state === "PASSED"),
    unplanned: interviews
      .filter((x) => !x.roundId)
      .map((x) => ({ interviewId: x.id, scheduledAt: x.scheduledAt, interviewType: x.interviewType, status: x.status, decision: x.decision })),
  };
}

// ── Scorecards ──────────────────────────────────────────────────────────────

async function templateFor(tenantId, interviewId) {
  let t = null;
  try {
    t = await resolveForInterview({ interviewId, tenantId });
  } catch {
    t = null;
  }
  if (t && Array.isArray(t.criteria) && t.criteria.length) return { id: t.id, name: t.name, source: t.source, criteria: t.criteria };
  return { id: null, name: "Standard scorecard", source: "DEFAULT", criteria: DEFAULT_CRITERIA };
}

async function loadInterview(tenantId, interviewId) {
  const iv = await prisma.interview.findFirst({
    where: { tenantId, id: Number(interviewId) || -1 },
    select: {
      id: true,
      applicationId: true,
      scheduledAt: true,
      durationMinutes: true,
      interviewType: true,
      status: true,
      decision: true,
      decisionPromptedAt: true,
      decidedAt: true,
      decidedById: true,
      roundId: true,
      round: { select: { id: true, name: true, position: true, deciderId: true, jobRequisitionId: true, questions: true } },
      application: {
        select: {
          id: true,
          stage: true,
          candidate: { select: { firstName: true, lastName: true } },
          jobRequisition: { select: { id: true, title: true, requestedById: true, roleScorecard: true } },
        },
      },
      interviewers: { select: { employeeId: true, employee: { select: NAME_SELECT } } },
      scorecards: {
        select: {
          reviewerId: true,
          scores: true,
          overallScore: true,
          recommendation: true,
          notes: true,
          submittedAt: true,
          amendmentLog: true,
          lastAmendedAt: true,
          guide: true,
        },
      },
    },
  });
  if (!iv) throw fail("Interview not found", 404);
  return iv;
}

function interviewHeader(iv) {
  return {
    id: iv.id,
    applicationId: iv.applicationId,
    requisitionId: iv.application?.jobRequisition?.id ?? null,
    candidate: candidateName(iv.application?.candidate),
    jobTitle: iv.application?.jobRequisition?.title ?? null,
    round: iv.round ? { id: iv.round.id, name: iv.round.name, position: iv.round.position } : null,
    interviewType: iv.interviewType,
    scheduledAt: iv.scheduledAt,
    durationMinutes: iv.durationMinutes,
    status: iv.status,
    decision: iv.decision,
  };
}

// HR-REC-GUIDE B12: a requisition with F1 must-haves uses Form F6. The
// interviewer sees the must-haves and the weak topics from the test.
async function guideContext(tenantId, iv) {
  const roleScorecard = iv.application?.jobRequisition?.roleScorecard;
  if (!hasMustHaves(roleScorecard)) return null;
  let test = null;
  try {
    test = (await summariesForApplications(tenantId, [iv.applicationId])).get(iv.applicationId) || null;
  } catch (err) {
    logger.warn?.(`[interview-rounds] test summary unavailable for application ${iv.applicationId}: ${err.message}`);
  }
  return {
    mustHaves: mustHavesOf(roleScorecard),
    recommendations: GUIDE_RECOMMENDATIONS,
    evidenceRequiredFor: EVIDENCE_REQUIRED_FOR,
    declarations: DECLARATIONS,
    test: test && test.status !== "NOT_REQUIRED"
      ? { band: test.band ?? null, scorePct: test.scorePct ?? null, weakTopics: test.weakTopics || [] }
      : null,
  };
}

export async function scorecardForm({ tenantId, interviewId, reviewerId, now = new Date() }) {
  const iv = await loadInterview(tenantId, interviewId);
  const template = await templateFor(tenantId, iv.id);
  const me = Number(reviewerId) || null;
  const mine = me ? iv.scorecards.find((c) => c.reviewerId === me) : null;
  const names = await employeeNames(tenantId, (mine?.amendmentLog || []).map((a) => a.by));
  const done = new Set(submittedOf(iv).map((c) => c.reviewerId));
  return {
    interview: interviewHeader(iv),
    template,
    guide: await guideContext(tenantId, iv),
    questions: Array.isArray(iv.round?.questions) ? iv.round.questions : [],
    reviewerId: me,
    onPanel: Boolean(me && iv.interviewers.some((x) => x.employeeId === me)),
    opensAt: iv.scheduledAt,
    open: iv.scheduledAt <= now && iv.status !== "CANCELLED",
    scorecard: mine
      ? {
          scores: mine.scores || {},
          overallScore: round1(mine.overallScore),
          recommendation: mine.recommendation,
          notes: mine.notes,
          guide: mine.guide && typeof mine.guide === "object" ? mine.guide : null,
          submittedAt: mine.submittedAt,
          locked: Boolean(mine.submittedAt),
          lastAmendedAt: mine.lastAmendedAt,
          amendments: (Array.isArray(mine.amendmentLog) ? mine.amendmentLog : []).map((a) => ({
            at: a.at,
            by: a.by ? names.get(Number(a.by)) || `Employee ${a.by}` : null,
            reason: a.reason,
            replaced: a.replaced || null,
          })),
        }
      : null,
    panel: iv.interviewers.map((x) => ({ id: x.employeeId, name: personName(x.employee), submitted: done.has(x.employeeId) })),
  };
}

export async function submitScorecard({
  tenantId,
  interviewId,
  reviewerId,
  scores,
  recommendation,
  notes,
  guide = null,
  amendmentReason = null,
  appOrigin = null,
  now = new Date(),
}) {
  const me = Number(reviewerId);
  if (!Number.isInteger(me) || me <= 0)
    throw fail("Your account is not linked to an employee record, so this scorecard can't be attributed to you. Ask HR to link it.", 400);
  const iv = await loadInterview(tenantId, interviewId);
  if (!iv.interviewers.some((x) => x.employeeId === me)) throw fail("Only the interview panel can fill in this scorecard.", 403);
  if (iv.status === "CANCELLED") throw fail("This interview was cancelled.", 409);
  if (iv.scheduledAt > now) throw fail("The scorecard opens when the interview starts.", 409, "HR-SCORECARD-NOT-OPEN");

  const template = await templateFor(tenantId, iv.id);
  const clean = {};
  for (const c of template.criteria) {
    const v = scores?.[c.key];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw fail(`"${c.label}" must be rated 1 to 5.`, 400);
    clean[c.key] = n;
  }
  const missing = template.criteria.filter((c) => c.required && clean[c.key] === undefined);
  if (missing.length) throw fail(`Rate every required criterion: ${missing.map((c) => c.label).join(", ")}.`, 400, "HR-SCORECARD-INCOMPLETE");
  const rec = String(recommendation || "").toUpperCase();
  if (!RECOMMENDATIONS.includes(rec)) throw fail("Choose your recommendation.", 400);
  const summary = String(notes ?? "").trim();
  if (summary.length < 10) throw fail("Write a short summary of your feedback (at least 10 characters).", 400);
  // HR-REC-GUIDE B12: Form F6 rules (guide 9.4) when the requisition has F1 must-haves.
  const roleScorecard = iv.application?.jobRequisition?.roleScorecard;
  const f6 = hasMustHaves(roleScorecard)
    ? cleanF6({ mustHaves: mustHavesOf(roleScorecard), criteria: template.criteria, scores: clean, recommendation: rec, guide })
    : null;

  const previous = iv.scorecards.find((c) => c.reviewerId === me);
  // The default scorecard has no template behind it, so the writer would not
  // compute the overall: do it here with the same equal-weight rule.
  const values = Object.values(clean);
  const data = {
    scores: clean,
    recommendation: rec,
    notes: summary.slice(0, 5000),
    ...(f6 ? { guide: f6 } : {}),
    ...(template.source === "DEFAULT" ? { overallScore: values.reduce((a, b) => a + b, 0) / values.length } : {}),
    ...(previous?.submittedAt ? {} : { submittedAt: now }),
  };
  try {
    await upsertInterviewScorecard({
      interviewId: iv.id,
      reviewerId: me,
      data,
      tenantId,
      amendment: amendmentReason && String(amendmentReason).trim() ? { reason: String(amendmentReason).trim().slice(0, 500), by: me } : null,
    });
  } catch (err) {
    if (err?.code === "HR-RECRUITMENT-SCORECARD-LOCKED")
      throw fail("Your scorecard is submitted and locked. Give a reason for the change to amend it.", 409, err.code);
    if (err?.details?.code) throw fail(err.message, err.status || 400, err.details.code);
    throw err;
  }

  await logAction({
    employeeId: me,
    type: previous?.submittedAt ? "UPDATE" : "CREATE",
    module: "Interview Scorecard",
    result: "SUCCESS",
    notes: `Scorecard ${previous?.submittedAt ? "amended" : "submitted"} for interview "${iv.id}".`,
    tenantId,
  });

  const prompt = await maybePromptDecision({ tenantId, interviewId: iv.id, appOrigin, now });
  return { ...(await scorecardForm({ tenantId, interviewId: iv.id, reviewerId: me, now })), decisionPrompt: prompt };
}

// ── Decision prompt ─────────────────────────────────────────────────────────

const deciderIdOf = (iv) => iv.round?.deciderId ?? iv.application?.jobRequisition?.requestedById ?? null;

function decisionEmail({ decider, candidate, jobTitle, round, summary, link }) {
  const recs = Object.entries(summary.recommendations || {})
    .map(([k, n]) => `${n} × ${REC_LABEL[k] || k}`)
    .join(", ");
  const what = `${round ? `${round} – ` : ""}${candidate} for ${jobTitle}`;
  const text = `Hello ${decider},

Every interviewer has submitted their scorecard for ${what}.

Average score: ${summary.averageOverall != null ? `${round1(summary.averageOverall)} / 5` : "—"}
Recommendations: ${recs || "—"}
${summary.advisory ? `\nNote: ${summary.advisory}\n` : ""}
Please review the scorecards and decide: next round, hold, or reject.
${link}

Thank you.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937;line-height:1.55;max-width:560px">
<p>Hello ${esc(decider)},</p>
<p>Every interviewer has submitted their scorecard for <strong>${esc(what)}</strong>.</p>
<table style="border-collapse:collapse;margin:8px 0">
<tr><td style="padding:4px 12px 4px 0;color:#6b7280">Average score</td><td><strong>${summary.averageOverall != null ? `${round1(summary.averageOverall)} / 5` : "—"}</strong></td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#6b7280">Recommendations</td><td>${esc(recs || "—")}</td></tr>
</table>
${summary.advisory ? `<p style="background:#fef9c3;padding:8px 12px;border-radius:6px">${esc(summary.advisory)}</p>` : ""}
<p>Please review the scorecards and decide: next round, hold, or reject.</p>
<p><a href="${esc(link)}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Review and decide</a></p></div>`;
  return { subject: `Decision needed: ${what}`, text, html };
}
const REC_LABEL = { STRONG_HIRE: "Strong hire", HIRE: "Hire", HOLD: "Unsure", REJECTED: "No hire", STRONG_NO_HIRE: "Strong no hire" };

/** Once the whole panel has submitted: email the decider (once) and mark the interview prompted. */
export async function maybePromptDecision({ tenantId, interviewId, appOrigin = null, now = new Date() }) {
  const iv = await loadInterview(tenantId, interviewId);
  if (iv.decision || iv.decisionPromptedAt) return { prompted: false, reason: iv.decision ? "decided" : "already" };
  if (!iv.interviewers.length || !panelHeard(iv)) return { prompted: false, reason: "waiting" };
  // Claim the prompt so two last-second submissions can't both email.
  const claimed = await prisma.interview.updateMany({
    where: { id: iv.id, tenantId, decisionPromptedAt: null, decision: null },
    data: { decisionPromptedAt: now },
  });
  if (!claimed.count) return { prompted: false, reason: "already" };

  const deciderId = deciderIdOf(iv);
  if (!deciderId) return { prompted: true, emailed: false, reason: "no decider" };
  const person = await prisma.employee.findFirst({
    where: { id: deciderId, tenant_id: tenantId },
    select: { ...NAME_SELECT, work_email: true, email: true },
  });
  const to = person?.work_email || person?.email;
  if (!to) return { prompted: true, emailed: false, deciderId, reason: "decider has no email" };
  try {
    const template = await templateFor(tenantId, iv.id);
    const summary = await consolidateInterviewFeedback({ id: iv.id, tenantId, criteria: template.criteria });
    const link = `${inviteOrigin(appOrigin)}/hr/interview-calendar?decide=${iv.id}`;
    const mail = decisionEmail({
      decider: personName(person),
      candidate: candidateName(iv.application?.candidate),
      jobTitle: iv.application?.jobRequisition?.title || "the role",
      round: iv.round?.name || null,
      summary,
      link,
    });
    await sendSystemEmail({ tenantId, to: [to], ...mail });
    return { prompted: true, emailed: true, deciderId };
  } catch (err) {
    logger.warn({ err: err?.message, interviewId: iv.id }, "rounds: decision prompt email failed");
    return { prompted: true, emailed: false, deciderId, reason: "email failed" };
  }
}

/** Interviews with feedback in and no decision yet. `deciderId` narrows to one person's queue. */
export async function decisionQueue({ tenantId, deciderId = null, now = new Date() }) {
  const rows = await prisma.interview.findMany({
    where: {
      tenantId,
      decision: null,
      status: { in: ["SCHEDULED", "COMPLETED"] },
      scheduledAt: { lt: now },
      scorecards: { some: { submittedAt: { not: null } } },
    },
    orderBy: { scheduledAt: "asc" },
    select: {
      id: true,
      applicationId: true,
      scheduledAt: true,
      interviewType: true,
      decisionPromptedAt: true,
      round: { select: { id: true, name: true, position: true, deciderId: true } },
      application: {
        select: {
          stage: true,
          candidate: { select: { firstName: true, lastName: true } },
          jobRequisition: { select: { id: true, title: true, requestedById: true } },
        },
      },
      interviewers: { select: { employeeId: true, employee: { select: NAME_SELECT } } },
      scorecards: { select: { reviewerId: true, submittedAt: true, overallScore: true, recommendation: true } },
    },
  });
  const open = rows.filter((r) => !CLOSED.has(r.application?.stage));
  const names = await employeeNames(tenantId, open.map(deciderIdOf));
  const items = open
    .map((iv) => {
      const submitted = submittedOf(iv);
      const done = new Set(submitted.map((c) => c.reviewerId));
      const did = deciderIdOf(iv);
      const recs = submitted.reduce((acc, c) => ({ ...acc, [c.recommendation || "UNSPECIFIED"]: (acc[c.recommendation || "UNSPECIFIED"] || 0) + 1 }), {});
      return {
        interviewId: iv.id,
        applicationId: iv.applicationId,
        requisitionId: iv.application?.jobRequisition?.id ?? null,
        candidate: candidateName(iv.application?.candidate),
        jobTitle: iv.application?.jobRequisition?.title ?? null,
        round: iv.round ? { id: iv.round.id, name: iv.round.name, position: iv.round.position } : null,
        interviewType: iv.interviewType,
        scheduledAt: iv.scheduledAt,
        panelSize: iv.interviewers.length,
        submitted: submitted.length,
        outstanding: iv.interviewers.filter((x) => !done.has(x.employeeId)).map((x) => personName(x.employee)),
        allHeard: iv.interviewers.every((x) => done.has(x.employeeId)),
        averageScore: round1(submitted.reduce((s, c) => s + (c.overallScore || 0), 0) / submitted.length),
        recommendations: recs,
        deciderId: did,
        decider: did ? names.get(did) || null : null,
        promptedAt: iv.decisionPromptedAt,
        waitingSince: submitted.reduce((m, c) => (!m || c.submittedAt > m ? c.submittedAt : m), null),
      };
    })
    .filter((x) => !deciderId || x.deciderId === Number(deciderId));
  items.sort((a, b) => Number(b.allHeard) - Number(a.allHeard) || new Date(a.waitingSince) - new Date(b.waitingSince));
  return { items, total: items.length, ready: items.filter((x) => x.allHeard).length };
}

/** Everything the decider needs on one screen: consolidated scorecards + what happens next. */
export async function decisionView({ tenantId, interviewId }) {
  const iv = await loadInterview(tenantId, interviewId);
  const template = await templateFor(tenantId, iv.id);
  const summary = await consolidateInterviewFeedback({ id: iv.id, tenantId, criteria: template.criteria });
  const label = new Map(template.criteria.map((c) => [c.key, c.label]));
  const cards = iv.scorecards.filter((c) => c.submittedAt);
  let nextRound = null;
  if (iv.round) {
    const next = await prisma.interviewRound.findFirst({
      where: { tenantId, jobRequisitionId: iv.round.jobRequisitionId, isActive: true, position: { gt: iv.round.position } },
      orderBy: { position: "asc" },
      select: { id: true, name: true, position: true },
    });
    nextRound = next || null;
  }
  // HR-REC-GUIDE B12: declared conflicts and must-haves not shown, from Form F6.
  const names = new Map(iv.interviewers.map((x) => [x.employeeId, personName(x.employee)]));
  const flags = f6Flags(cards, (id) => names.get(id) || `Employee ${id}`);
  return {
    interview: interviewHeader(iv),
    template: { name: template.name, source: template.source },
    guideFlags: flags,
    decider: deciderIdOf(iv),
    decidedAt: iv.decidedAt,
    feedback: summary.feedback,
    averageScore: round1(summary.averageOverall),
    recommendations: summary.recommendations,
    advisory: summary.advisory
      ? `Reviewers disagree by 2 points or more on: ${summary.divergentCriteria.map((k) => label.get(k) || k).join(", ")}`
      : null,
    criteria: template.criteria.map((c) => ({
      key: c.key,
      label: c.label,
      weight: c.weight,
      average: round1(summary.criteria[c.key]?.average),
      min: summary.criteria[c.key]?.min ?? null,
      max: summary.criteria[c.key]?.max ?? null,
      divergent: summary.divergentCriteria.includes(c.key),
      values: (summary.criteria[c.key]?.values || []).map((v) => ({ reviewer: v.reviewer, value: v.value })),
    })),
    reviewers: summary.reviewers.map((r) => {
      const card = cards.find((c) => c.reviewerId === r.reviewerId);
      return { ...r, overallScore: round1(r.overallScore), scores: card?.scores || {}, guide: card?.guide || null };
    }),
    nextRound,
    isLastRound: Boolean(iv.round) && !nextRound,
  };
}

export async function decide({ tenantId, interviewId, decision, reason = null, reasonCode = null, overrideReason = null, actorId = null }) {
  const d = String(decision || "").toUpperCase();
  if (!DECISIONS.includes(d)) throw fail("Choose next round, hold or reject.", 400);
  // HR-REC-GUIDE B6: check the reason code before anything is recorded.
  if (d === "REJECTED") checkReason(reasonCode, reason);
  const iv = await loadInterview(tenantId, interviewId);
  if (iv.decision && iv.decision !== "HOLD") throw fail("This interview has already been decided.", 409, "HR-DECISION-DONE");
  await setInterviewOutcome({ interviewId: iv.id, decision: d, reason, overrideReason, actorId, tenantId });

  if (d === "REJECTED" && !CLOSED.has(iv.application?.stage)) {
    await updateApplicationStage({ id: iv.applicationId, tenantId, stage: "rejected", updatedById: actorId, reasonCode, reasonNote: reason });
    await prisma.interviewInvite.updateMany({ where: { tenantId, applicationId: iv.applicationId, status: "SENT" }, data: { status: "CANCELLED" } });
  }
  const view = await decisionView({ tenantId, interviewId: iv.id });
  return { ...view, decision: d, stage: d === "REJECTED" ? "rejected" : iv.application?.stage };
}

// ── Scorecard templates ─────────────────────────────────────────────────────

export async function templatesWithUsage({ tenantId }) {
  const rows = await listTemplates({ tenantId });
  const used = await prisma.interviewRound.groupBy({ by: ["templateId"], where: { tenantId, isActive: true, templateId: { not: null } }, _count: { _all: true } });
  const count = new Map(used.map((u) => [u.templateId, u._count._all]));
  return rows.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    criteria: t.criteria,
    roundsUsing: count.get(t.id) || 0,
    updatedAt: t.updated_at,
  }));
}

const keyOf = (label, i) =>
  String(label || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 40) || `criterion_${i + 1}`;

/** Labels are what HR types; keys are derived (and kept unique) so they never have to think about them. */
function withKeys(criteria) {
  const seen = new Set();
  return (Array.isArray(criteria) ? criteria : []).map((c, i) => {
    let key = typeof c?.key === "string" && c.key.trim() ? c.key.trim() : keyOf(c?.label, i);
    while (seen.has(key)) key = `${key}_${i + 1}`;
    seen.add(key);
    return { ...c, key };
  });
}

export async function saveTemplate({ tenantId, id = null, name, description = null, criteria, actorId = null }) {
  const list = withKeys(criteria);
  if (list.length > 15) throw fail("A scorecard can have at most 15 criteria.", 400);
  try {
    const row = id
      ? await updateTemplate({ templateId: id, name, description, criteria: list, tenantId, actorId })
      : await createTemplate({ name, description, criteria: list, tenantId, actorId });
    return { id: row.id, name: row.name, description: row.description, criteria: row.criteria };
  } catch (err) {
    if (err?.name === "TemplateError") throw fail(err.message, err.status || 400, err.details?.code);
    throw err;
  }
}

export async function removeTemplate({ tenantId, id, actorId = null }) {
  const inUse = await prisma.interviewRound.count({ where: { tenantId, templateId: Number(id) || -1 } });
  if (inUse) {
    // Rounds (and their past scorecards) still point at it: retire, never delete.
    const t = await prisma.scorecardTemplate.findFirst({ where: { tenantId, id: Number(id) }, select: { id: true } });
    if (!t) throw fail("Template not found", 404);
    await prisma.scorecardTemplate.update({ where: { id: t.id }, data: { isActive: false } });
    return { id: t.id, deleted: false, deactivated: true };
  }
  try {
    return await deactivateTemplate({ templateId: id, tenantId, actorId });
  } catch (err) {
    if (err?.name === "TemplateError") throw fail(err.message, err.status || 400);
    throw err;
  }
}

export function templateDraftPrompt({ title, jd, skills, roundName, interviewType }) {
  return `You design interview scorecards for HR.

Job: ${title}
Interview round: ${roundName || "Interview"} (${interviewType || "PANEL"})
Key skills from the job description: ${skills.length ? skills.join(", ") : "not listed"}
Job description (excerpt):
${String(jd || "").slice(0, 3000)}

Write 4 to 6 criteria an interviewer in THIS round should rate 1 to 5. Make them specific to the job and the round
(e.g. a technical round rates the job's real skills; a manager round rates ownership, teamwork, communication).
For each criterion give a short label (2 to 5 words), a one-sentence "guidance" describing what a 5 looks like,
and a weight from 1 to 3 (3 = most important). Mark every criterion required.

Return JSON only: {"name": "<scorecard name>", "criteria": [{"label": "...", "guidance": "...", "weight": 2, "required": true}]}`;
}

function draftByRules({ title, skills, roundName, interviewType }) {
  const tech = skills.slice(0, 3).map((s) => ({ label: s, guidance: `Shows hands-on, correct use of ${s} on realistic problems.`, weight: 3, required: true }));
  const people = [
    { label: "Problem solving", guidance: "Breaks the problem down, weighs options and explains trade-offs.", weight: 2, required: true },
    { label: "Communication", guidance: "Clear, structured answers; listens and asks good questions.", weight: 2, required: true },
    { label: "Ownership and teamwork", guidance: "Gives concrete examples of owning outcomes and helping the team.", weight: 1, required: true },
  ];
  const technical = ["TECHNICAL", "PHONE_SCREEN"].includes(interviewType);
  return { name: `${roundName || "Interview"} – ${title}`.slice(0, 80), criteria: technical ? [...tech, ...people.slice(0, 2)] : people.concat(tech.slice(0, 1)) };
}

/** AI drafts a scorecard from the job description; HR edits before saving. Rules fallback when AI is unavailable. */
export async function draftTemplate({ tenantId, jobRequisitionId, roundName = null, interviewType = "PANEL" }) {
  const req = await loadRequisition(tenantId, jobRequisitionId);
  // jdCriteria.skills = { mustHave, niceToHave } (jdMatching.normaliseCriteria).
  const sk = req.jdCriteria?.skills || {};
  const skills = [...(Array.isArray(sk.mustHave) ? sk.mustHave : []), ...(Array.isArray(sk.niceToHave) ? sk.niceToHave : [])]
    .map((s) => (typeof s === "string" ? s : s?.name || s?.skill))
    .filter(Boolean)
    .slice(0, 12);
  const input = { title: req.title, jd: req.jdText || req.description || "", skills, roundName, interviewType };
  let draft = null;
  let aiUsed = false;
  try {
    const out = await askJson(templateDraftPrompt(input), 1500);
    const criteria = (Array.isArray(out?.criteria) ? out.criteria : [])
      .slice(0, 8)
      .map((c) => ({
        label: String(c?.label || "").trim().slice(0, 60),
        guidance: String(c?.guidance || "").trim().slice(0, 300) || null,
        weight: Math.min(3, Math.max(1, Math.round(Number(c?.weight) || 1))),
        required: c?.required !== false,
      }))
      .filter((c) => c.label);
    if (criteria.length >= 2) {
      draft = { name: String(out?.name || "").trim().slice(0, 80) || `${roundName || "Interview"} – ${req.title}`, criteria };
      aiUsed = true;
    }
  } catch (err) {
    logger.warn({ err: err?.message }, "rounds: AI scorecard draft failed; using rules");
  }
  if (!draft) draft = draftByRules(input);
  const checked = validateCriteria(withKeys(draft.criteria));
  if (!checked.ok) draft = draftByRules(input);
  return { ...draft, criteria: withKeys(draft.criteria), aiUsed };
}
