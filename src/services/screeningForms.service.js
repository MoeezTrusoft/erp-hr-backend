// src/services/screeningForms.service.js
//
// HR-REC-GUIDE Sprint 2 — the two screening forms of the HR Screening and
// Interview Guide v1.1, kept on the application.
//
//   B7  Form F3, the CV screening checklist (guide 4.2): each F1 must-have is
//       marked Shown, Unclear or Missing with the evidence; four criteria are
//       scored 0 to 5 (out of 20); the recruiter confirms they read the whole
//       CV, did not decide from an AI score and do not know the candidate.
//       Any Missing must-have means reject with R1. Every tenth CV rejection,
//       and every rejection for a hard-to-fill role, waits for a second person.
//   B9  Form F4, the HR phone screen (guide 5): the 14 questions, practical fit
//       (hours, location, pay, notice, must-haves), a three-line summary, then
//       Go forward, Hold with a date (5 working days at most), Talent pool or
//       Reject. Go forward needs every practical-fit answer to be Yes; with a
//       pre-interview test the candidate stays in Screening until it is passed.
//
// Everything here is reached through HR MCP tools, never REST routes.

import prisma from "../lib/prisma.js";
import { scopedWhere, scopedData } from "../lib/tenancy.js";
import { logAction } from "../utils/logs.js";
import { assertInterviewGate } from "./preInterviewTest.service.js";
import { normaliseRoleScorecard, checkReason, closeApplication, REASON_CODES } from "./screeningGuide.service.js";

const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

const text = (value, max = 1000) => {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

// ─── Guide tables ─────────────────────────────────────────────────────────────

export const MUST_HAVE_MARKS = Object.freeze(["SHOWN", "UNCLEAR", "MISSING"]);

/** Guide 4.2: the four CV criteria, each scored 0 to 5. */
export const CV_CRITERIA = Object.freeze([
  { key: "experience", label: "Relevant experience", levels: ["None", "Related work or study", "Did most of this job", "Did this job well, with results"] },
  { key: "results", label: "Evidence of results", levels: ["Duties only", "Some outcomes", "Clear outcomes", "Measured outcomes"] },
  { key: "skills", label: "Skill match", levels: ["Below must-haves", "Meets the minimum", "Meets all comfortably", "Adds useful extras"] },
  { key: "portfolio", label: "Portfolio or application answers", levels: ["Not supplied or off topic", "Basic", "Good and relevant", "Excellent, own role clear"] },
]);

export const CV_DECISIONS = Object.freeze({
  PHONE_SCREEN: "Phone screen",
  HOLD: "Hold until a date",
  TALENT_POOL: "Talent pool, with consent",
  REJECT: "Reject with a reason code",
});

export const PHONE_DECISIONS = Object.freeze({
  GO: "Go forward to interview",
  HOLD: "Hold until a date",
  TALENT_POOL: "Talent pool, with consent",
  REJECT: "Reject with a reason code",
});

/** Guide 4.2: what the CV score suggests. A suggestion only; the recruiter decides. */
export function cvScoreAction(total) {
  if (total == null) return null;
  if (total >= 14) return { band: "14 to 20", action: "Phone screen within 3 working days", decision: "PHONE_SCREEN" };
  if (total >= 9) return { band: "9 to 13", action: "Phone screen if there are fewer than five stronger candidates; otherwise hold", decision: null };
  return { band: "0 to 8", action: "Reject, or offer the talent pool if they suit a different role", decision: null };
}

/** Guide 4.2 step 6: every tenth CV rejection goes to a second person. */
export const SECOND_CHECK_EVERY = 10;

/** Guide 5.4: a hold is 5 working days at most. */
export const HOLD_WORKING_DAYS = 5;

export const FIT_KEYS = Object.freeze([
  { key: "hours", label: "Hours and days" },
  { key: "location", label: "Location" },
  { key: "pay", label: "Pay within range" },
  { key: "notice", label: "Notice period" },
  { key: "mustHaves", label: "Must-haves confirmed" },
]);

/** The pool a candidate joins from a screening form. */
export const SCREENING_POOL = "Screening: other roles";

/** Not a reason code: shown on the closed card when the candidate joined the talent pool. */
export const TALENT_POOL_CLOSE = "TP";

/** Form F4: the 14 questions, filled in from the role scorecard (F1). */
export function phoneQuestions(roleScorecard) {
  const sc = roleScorecard ? normaliseRoleScorecard(roleScorecard) : null;
  const mh = sc?.mustHaves ?? [];
  const terms = sc?.terms ?? {};
  const mode = { ONSITE: "on-site", HYBRID: "hybrid", REMOTE: "remote" }[String(terms.workMode ?? "").toUpperCase()] ?? terms.workMode;
  const place = mode && terms.location ? `${mode} at ${terms.location}` : mode ? mode : terms.location ? `based at ${terms.location}` : "[on-site, hybrid or remote] at [location]";
  return [
    { no: 1, group: "Role and motivation", text: "What do you understand this role to involve, and what made you apply?" },
    { no: 2, group: "Role and motivation", text: "What are you doing at the moment, and which part of it is closest to this role?", followUp: 'Says "we" throughout? Ask: what did you personally do?' },
    { no: 3, group: "Role and motivation", text: "What would make you leave your current role, or what led you to leave the last one?", followUp: "Do not press on health or family reasons." },
    { no: 4, group: "Must-have requirements", text: mh[0] ? `The role needs this: "${mh[0].text}". Tell me about the last time you used it.` : "The role needs [must-have 1]. Tell me about the last time you used it." },
    { no: 5, group: "Must-have requirements", text: mh[1]
      ? `The role also needs this: "${mh[1].text}". How would you rate yourself, and what example supports that rating?`
      : "How would you rate yourself on the main skill this role needs, and what example supports that rating?", followUp: "High rating with no example? Note it for the technical interviewer." },
    { no: 6, group: "Must-have requirements", text: "Which requirement in the job description are you least confident about?", followUp: '"None" is worth one follow-up.' },
    { no: 7, group: "Working arrangements", text: `This role works ${terms.hoursAndDays ?? "[shift and days]"}. Can you work those hours reliably?`, followUp: "Ask only about availability. Do not ask why they cannot." },
    { no: 8, group: "Working arrangements", text: `The role is ${place}. Does that work for you?` },
    { no: 9, group: "Working arrangements", text: "What is your notice period, and when could you start?" },
    { no: 10, group: "Working arrangements", text: "Do you have any outside work or agreement that could conflict with this role?", followUp: "Record facts only and pass to HR for review." },
    { no: 11, group: "Pay and process", text: "What monthly salary are you expecting, and is that gross or net?", followUp: "If outside the approved range, say so now. Current salary is optional." },
    { no: 12, group: "Pay and process", text: "Are you in other interview processes with a deadline we should know about?", followUp: "Never use this to pressure the candidate." },
    { no: 13, group: "Pay and process", text: "Do you need any adjustment to take part fully in our interviews or tests?", followUp: "Never score this answer. Arrange the adjustment." },
    { no: 14, group: "Pay and process", text: "What would you like to ask me about the role or Trusoft?", followUp: "No questions is not a fail." },
  ];
}

// ─── helpers ──────────────────────────────────────────────────────────────────

const isoDay = (value, label) => {
  if (value == null || value === "") return null;
  const s = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw fail(`Give ${label} as a date (YYYY-MM-DD)`);
  return s;
};

const pktToday = (now = new Date()) => new Date(now.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10);

/** The date `days` working days (Monday to Friday) after `from` (YYYY-MM-DD). */
export function addWorkingDays(from, days) {
  const d = new Date(`${from}T00:00:00Z`);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return d.toISOString().slice(0, 10);
}

function checkHoldDate(value, { maxWorkingDays = null, now = new Date() } = {}) {
  const day = isoDay(value, "the hold date");
  if (!day) throw fail("Set the date the hold ends", 400, "HR-REC-HOLD-DATE");
  const today = pktToday(now);
  if (day <= today) throw fail("The hold date must be after today");
  if (maxWorkingDays) {
    const latest = addWorkingDays(today, maxWorkingDays);
    if (day > latest) throw fail(`A hold is ${maxWorkingDays} working days at most (until ${latest})`, 400, "HR-REC-HOLD-DATE");
  }
  return day;
}

const STOPPED = new Set(["hired", "rejected"]);

async function loadApplication(db, tenantId, applicationId) {
  const app = await db.application.findFirst({
    where: scopedWhere(tenantId, { id: Number(applicationId) }),
    select: {
      id: true,
      stage: true,
      status: true,
      candidateId: true,
      jobRequisitionId: true,
      applicationDetails: true,
      consent: true,
      aiOptOut: true,
      screeningFlags: true,
      matchScore: true,
      cvScreen: true,
      phoneScreen: true,
      closeReasonCode: true,
      closeReasonNote: true,
      candidate: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
      jobRequisition: { select: { id: true, title: true, roleScorecard: true } },
    },
  });
  if (!app) throw fail("Application not found", 404);
  return app;
}

const isOpen = (app) => app.status !== "closed" && !STOPPED.has(app.stage);

const who = (actor) => ({ employeeId: actor?.employeeId ?? null, userId: actor?.userId != null ? String(actor.userId) : null, name: actor?.name ?? null });

const samePerson = (a, b) =>
  (a?.userId && b?.userId && a.userId === b.userId) || (a?.employeeId && b?.employeeId && Number(a.employeeId) === Number(b.employeeId));

async function moveToScreening(db, app) {
  if (app.stage === "applied") await db.application.update({ where: { id: app.id }, data: { stage: "screening" } });
}

async function joinTalentPool(db, tenantId, app, actorId, from, confirmed) {
  const consent = app.consent && typeof app.consent === "object" ? app.consent : null;
  if (!consent?.talentPool && !confirmed)
      throw fail("The candidate has not agreed to the talent pool. Ask them first, then tick that they agreed.", 400, "HR-REC-POOL-CONSENT");
    const existing = await db.talentPool.findFirst({ where: scopedWhere(tenantId, { candidateId: app.candidateId, poolName: SCREENING_POOL }) });
    if (!existing) {
      await db.talentPool.create({
        data: scopedData(tenantId, {
          candidateId: app.candidateId,
          poolName: SCREENING_POOL,
          notes: `From ${from} for ${app.jobRequisition?.title ?? "a vacancy"}${consent?.talentPool ? "" : " (agreed on the call)"}`,
          addedById: Number(actorId) || null,
        }),
      });
    }
    await db.application.update({
      where: { id: app.id },
      data: { stage: "rejected", status: "closed", closeReasonCode: TALENT_POOL_CLOSE, closeReasonNote: `Moved to the talent pool after ${from}`, closedAt: new Date(), closedById: Number(actorId) || null },
    });
}

// ─── B7: Form F3, the CV screening checklist ─────────────────────────────────

/** Clean the F3 marks and scores against the vacancy's F1 must-haves. */
export function cleanCvScreen(raw = {}, mustHaveTexts = []) {
  const given = Array.isArray(raw.mustHaves) ? raw.mustHaves : [];
  const mustHaves = mustHaveTexts.map((label, i) => {
    const entry = given.find((g) => text(g?.text, 200) === label) ?? given[i] ?? {};
    const mark = entry.mark ? String(entry.mark).toUpperCase() : null;
    if (mark && !MUST_HAVE_MARKS.includes(mark)) throw fail(`Mark must-have ${i + 1} Shown, Unclear or Missing`);
    return { text: label, mark, evidence: text(entry.evidence, 400) };
  });
  const scores = {};
  for (const c of CV_CRITERIA) {
    const s = raw.scores?.[c.key] ?? {};
    const v = s.score === "" || s.score == null ? null : Number(s.score);
    if (v != null && !(Number.isInteger(v) && v >= 0 && v <= 5)) throw fail(`Score ${c.label} from 0 to 5`);
    scores[c.key] = { score: v, evidence: text(s.evidence, 400) };
  }
  const all = Object.values(scores).map((s) => s.score);
  const total = all.every((v) => v != null) ? all.reduce((a, b) => a + b, 0) : null;
  const a = raw.attest ?? {};
  return {
    mustHaves,
    scores,
    total,
    phonePoints: text(raw.phonePoints, 800),
    attest: {
      readWholeCv: a.readWholeCv === true,
      noAiScore: a.noAiScore === true,
      notKnown: a.notKnown === true,
      replySent: a.replySent === true,
    },
  };
}

/** What F3 still lacks before a decision can be recorded. */
export function cvScreenGaps(f3, { decision } = {}) {
  const gaps = [];
  f3.mustHaves.forEach((m, i) => {
    if (!m.mark) gaps.push(`mark must-have ${i + 1}`);
    else if (m.mark === "SHOWN" && !m.evidence) gaps.push(`add the CV evidence for must-have ${i + 1}`);
  });
  const missing = f3.mustHaves.some((m) => m.mark === "MISSING");
  // A Missing must-have is enough to reject: the score is not needed then.
  if (!(decision === "REJECT" && missing)) {
    for (const c of CV_CRITERIA) if (f3.scores[c.key].score == null) gaps.push(`score ${c.label.toLowerCase()}`);
  }
  if (f3.mustHaves.some((m) => m.mark === "UNCLEAR") && !f3.phonePoints) gaps.push("write the points to check on the phone");
  if (!f3.attest.readWholeCv) gaps.push("confirm you read the whole CV yourself");
  if (!f3.attest.noAiScore) gaps.push("confirm you did not use an AI score to decide");
  return gaps;
}

async function cvRejectionNeedsCheck(db, tenantId, hardToFill) {
  if (hardToFill) return { needed: true, why: "Hard-to-fill role: every rejection is checked by a second person" };
  const before = await db.application.count({ where: scopedWhere(tenantId, { cvScreen: { path: ["decision"], equals: "REJECT" } }) });
  const no = before + 1;
  return no % SECOND_CHECK_EVERY === 0
    ? { needed: true, why: `CV rejection number ${no}: every tenth rejection is checked by a second person`, no }
    : { needed: false, no };
}

/**
 * Save Form F3. Without a decision it is a draft. With one, the rules apply:
 * a Missing must-have means reject with R1; Phone screen and Hold move the
 * application to Screening; Talent pool needs the candidate's consent; a
 * rejection closes the application unless a second person must check it first.
 */
export async function saveCvScreen({ tenantId, applicationId, form = {}, decision = null, holdUntil = null, reasonCode = null, reasonNote = null, talentPoolConfirmed = false, actor = {}, db = prisma, now = new Date() }) {
  const app = await loadApplication(db, tenantId, applicationId);
  if (!isOpen(app)) throw fail("This application is closed; its CV screening cannot change", 409);
  const prev = app.cvScreen && typeof app.cvScreen === "object" ? app.cvScreen : null;
  if (prev?.status === "AWAITING_SECOND_CHECK") throw fail("This rejection is waiting for a second person to check it", 409, "HR-REC-SECOND-CHECK");
  if (prev?.status === "DONE" && prev.decision && prev.decision !== "HOLD") throw fail("The CV screening decision is already recorded", 409);

  const sc = app.jobRequisition?.roleScorecard ? normaliseRoleScorecard(app.jobRequisition.roleScorecard) : null;
  const mustHaveTexts = (sc?.mustHaves ?? []).map((m) => m.text);
  if (!mustHaveTexts.length) throw fail("Fill in the role scorecard (Form F1) must-haves first: F3 screens the CV against them", 409, "HR-REC-F1-MISSING");

  const f3 = cleanCvScreen(form, mustHaveTexts);
  const d = decision ? String(decision).toUpperCase() : null;
  if (d && !CV_DECISIONS[d]) throw fail("Choose Phone screen, Hold, Talent pool or Reject");

  const record = {
    ...f3,
    suggestion: cvScoreAction(f3.total),
    decision: null,
    status: "DRAFT",
    screenedBy: who(actor),
    screenedAt: now.toISOString(),
    secondCheck: prev?.secondCheck?.agree === false ? prev.secondCheck : null,
  };

  if (d) {
    const gaps = cvScreenGaps(f3, { decision: d });
    if (gaps.length) throw fail(`Before deciding: ${gaps.join("; ")}.`, 400, "HR-REC-F3-INCOMPLETE");
    if (!f3.attest.notKnown)
      throw fail("You know this candidate personally. Tell HR and step out: someone else must screen this CV (guide 4.3).", 409, "HR-REC-CONFLICT");
    const missing = f3.mustHaves.filter((m) => m.mark === "MISSING");
    if (missing.length && d !== "REJECT")
      throw fail(`A must-have is missing (${missing.map((m) => m.text).join(", ")}). Reject with R1 (guide 4.2).`, 400, "HR-REC-MUST-HAVE-MISSING");
    record.decision = d;
    record.decidedAt = now.toISOString();

    if (d === "PHONE_SCREEN") {
      await moveToScreening(db, app);
      record.status = "DONE";
    } else if (d === "HOLD") {
      record.holdUntil = checkHoldDate(holdUntil, { now });
      await moveToScreening(db, app);
      record.status = "DONE";
    } else if (d === "TALENT_POOL") {
      await joinTalentPool(db, tenantId, app, actor.employeeId, "CV screening", talentPoolConfirmed === true);
      record.status = "DONE";
    } else {
      const reason = checkReason(reasonCode || (missing.length ? "R1" : null), reasonNote || (missing.length ? missing.map((m) => m.text).join(", ") : null));
      record.reason = reason;
      const check = await cvRejectionNeedsCheck(db, tenantId, sc?.hardToFill === true);
      record.rejectionNo = check.no ?? null;
      if (check.needed) {
        record.status = "AWAITING_SECOND_CHECK";
        record.secondCheck = { required: true, why: check.why, agree: null };
      } else {
        record.status = "DONE";
      }
    }
  }

  await db.application.update({ where: { id: app.id }, data: { cvScreen: record } });
  if (d === "REJECT" && record.status === "DONE") {
    await closeApplication({ tenantId, applicationId: app.id, code: record.reason.code, note: record.reason.note, actorId: actor.employeeId, db });
  }
  if (d) {
    await logAction({
      employeeId: Number(actor.employeeId) || null,
      type: "UPDATE",
      module: "Application",
      result: "SUCCESS",
      notes: `Application "${app.id}" CV screening (F3): ${CV_DECISIONS[d]}${record.status === "AWAITING_SECOND_CHECK" ? ", waiting for a second check" : ""}.`,
      tenantId: tenantId ?? null,
    });
  }
  return getScreening({ tenantId, applicationId: app.id, db, viewer: actor });
}

/**
 * Guide 4.2 step 6: a second person checks a CV rejection. Agreeing closes the
 * application with the screener's reason; disagreeing returns F3 to the
 * screener with the checker's note.
 */
export async function checkCvRejection({ tenantId, applicationId, agree, note = null, actor = {}, db = prisma, now = new Date() }) {
  const app = await loadApplication(db, tenantId, applicationId);
  const f3 = app.cvScreen && typeof app.cvScreen === "object" ? app.cvScreen : null;
  if (f3?.status !== "AWAITING_SECOND_CHECK") throw fail("This CV rejection is not waiting for a second check", 409);
  if (samePerson(f3.screenedBy, who(actor)))
    throw fail("A second person must check this rejection, not the recruiter who screened the CV", 403, "HR-REC-SECOND-CHECK-SELF");
  const n = text(note, 500);
  if (agree !== true && !n) throw fail("Say why you disagree, so the recruiter can look again");
  const secondCheck = { ...f3.secondCheck, agree: agree === true, note: n, by: who(actor), at: now.toISOString() };
  if (agree === true) {
    await db.application.update({ where: { id: app.id }, data: { cvScreen: { ...f3, status: "DONE", secondCheck } } });
    await closeApplication({ tenantId, applicationId: app.id, code: f3.reason.code, note: f3.reason.note, actorId: actor.employeeId, db });
  } else {
    await db.application.update({
      where: { id: app.id },
      data: { cvScreen: { ...f3, status: "RETURNED", decision: null, reason: null, secondCheck } },
    });
  }
  await logAction({
    employeeId: Number(actor.employeeId) || null,
    type: "UPDATE",
    module: "Application",
    result: "SUCCESS",
    notes: `Application "${app.id}" CV rejection second check: ${agree === true ? "agreed" : "returned to the recruiter"}.`,
    tenantId: tenantId ?? null,
  });
  return getScreening({ tenantId, applicationId: app.id, db, viewer: actor });
}

/**
 * HR-REC-GUIDE B7/B8: a new application moves on (shortlist, next stage) only
 * after its CV screening (F3) ends in Phone screen or Hold. Vacancies without
 * F1 must-haves keep the old behaviour, since F3 needs them.
 */
export async function assertCvScreenedForMove({ tenantId, applicationId, db = prisma }) {
  const app = await db.application.findFirst({
    where: scopedWhere(tenantId, { id: Number(applicationId) }),
    select: { stage: true, cvScreen: true, jobRequisition: { select: { roleScorecard: true } } },
  });
  if (!app || app.stage !== "applied") return;
  const sc = app.jobRequisition?.roleScorecard;
  const mustHaves = Array.isArray(sc?.mustHaves) && sc.mustHaves.some((m) => String(m?.text ?? "").trim());
  if (!mustHaves) return;
  const f3 = app.cvScreen;
  if (f3?.status === "DONE" && ["PHONE_SCREEN", "HOLD"].includes(f3.decision)) return;
  throw fail("Screen the CV (Form F3) first: a new application moves on only after a person has read the CV and chosen Phone screen or Hold.", 409, "HR-REC-F3-REQUIRED");
}

/** CV rejections waiting for a second person, newest first. */
export async function listSecondChecks({ tenantId, actor = {}, db = prisma }) {
  const rows = await db.application.findMany({
    where: scopedWhere(tenantId, { cvScreen: { path: ["status"], equals: "AWAITING_SECOND_CHECK" } }),
    select: {
      id: true,
      cvScreen: true,
      candidate: { select: { firstName: true, lastName: true } },
      jobRequisition: { select: { id: true, title: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: 100,
  });
  return rows.map((r) => ({
    applicationId: r.id,
    candidate: [r.candidate?.firstName, r.candidate?.lastName].filter(Boolean).join(" "),
    vacancy: r.jobRequisition?.title ?? null,
    requisitionId: r.jobRequisition?.id ?? null,
    reason: r.cvScreen?.reason ?? null,
    why: r.cvScreen?.secondCheck?.why ?? null,
    screenedBy: r.cvScreen?.screenedBy ?? null,
    screenedAt: r.cvScreen?.screenedAt ?? null,
    mine: samePerson(r.cvScreen?.screenedBy, who(actor)),
  }));
}

// ─── B9: Form F4, the HR phone screen ────────────────────────────────────────

const yesNo = (v) => (v === true || v === "YES" ? true : v === false || v === "NO" ? false : null);

export function cleanPhoneScreen(raw = {}) {
  const answers = {};
  for (let i = 1; i <= 14; i += 1) answers[i] = text(raw.answers?.[i] ?? raw.answers?.[String(i)], 1200);
  const fit = {};
  for (const { key } of FIT_KEYS) fit[key] = { ok: yesNo(raw.fit?.[key]?.ok), detail: text(raw.fit?.[key]?.detail, 300) };
  const summary = text(raw.summary, 600);
  return {
    calledAt: raw.calledAt ? new Date(raw.calledAt).toISOString() : null,
    opening: { goodTime: raw.opening?.goodTime === true, explained: raw.opening?.explained === true },
    answers,
    fit,
    adjustment: text(raw.adjustment, 600),
    summary,
  };
}

export function phoneScreenGaps(f4) {
  const gaps = [];
  if (!f4.calledAt || Number.isNaN(Date.parse(f4.calledAt))) gaps.push("the date and time of the call");
  if (!f4.opening.goodTime) gaps.push("confirm it was a good time to talk");
  if (!f4.opening.explained) gaps.push("confirm you explained the notes and next steps");
  const unanswered = Object.entries(f4.answers).filter(([, v]) => !v).map(([k]) => k);
  if (unanswered.length) gaps.push(`answers to question${unanswered.length > 1 ? "s" : ""} ${unanswered.join(", ")}`);
  const unfit = FIT_KEYS.filter(({ key }) => f4.fit[key].ok == null).map(({ label }) => label.toLowerCase());
  if (unfit.length) gaps.push(`Yes or No for ${unfit.join(", ")}`);
  if (!f4.summary) gaps.push("the three-line summary");
  else if (f4.summary.split(/(?<=[.!?])\s+/).filter(Boolean).length > 3 && f4.summary.length > 450) gaps.push("a summary of three lines at most");
  return gaps;
}

/** Guide 5.4: the reason code that matches a practical-fit "No". */
export function suggestedReason(fit) {
  if (fit?.mustHaves?.ok === false) return "R1";
  if (fit?.hours?.ok === false || fit?.location?.ok === false) return "R2";
  if (fit?.pay?.ok === false) return "R3";
  return null;
}

/**
 * Save Form F4. Without a decision it is a draft. Go forward needs every
 * practical-fit answer to be Yes; it moves the candidate to Interview, or keeps
 * them in Screening while a pre-interview test is not passed.
 */
export async function savePhoneScreen({ tenantId, applicationId, form = {}, decision = null, holdUntil = null, reasonCode = null, reasonNote = null, talentPoolConfirmed = false, actor = {}, db = prisma, now = new Date() }) {
  const app = await loadApplication(db, tenantId, applicationId);
  if (!isOpen(app)) throw fail("This application is closed; its phone screen cannot change", 409);
  const prev = app.phoneScreen && typeof app.phoneScreen === "object" ? app.phoneScreen : null;
  if (prev?.decision && prev.decision !== "HOLD") throw fail("The phone screen decision is already recorded", 409);
  const f3 = app.cvScreen && typeof app.cvScreen === "object" ? app.cvScreen : null;

  const f4 = cleanPhoneScreen(form);
  const d = decision ? String(decision).toUpperCase() : null;
  if (d && !PHONE_DECISIONS[d]) throw fail("Choose Go forward, Hold, Talent pool or Reject");
  const record = { ...f4, decision: null, recruiter: who(actor), savedAt: now.toISOString() };
  let note = null;

  if (d) {
    if (!f3 || !["PHONE_SCREEN", "HOLD"].includes(f3.decision) || f3.status !== "DONE")
      throw fail("Finish the CV screening (Form F3) with Phone screen or Hold before recording the call", 409, "HR-REC-F3-FIRST");
    const gaps = phoneScreenGaps(f4);
    if (gaps.length) throw fail(`Ask every question before deciding. Still missing: ${gaps.join("; ")}.`, 400, "HR-REC-F4-INCOMPLETE");
    record.decision = d;
    record.decidedAt = now.toISOString();
    if (d === "GO") {
      const noes = FIT_KEYS.filter(({ key }) => f4.fit[key].ok === false).map(({ label }) => label.toLowerCase());
      if (noes.length)
        throw fail(`Go forward needs every practical-fit answer to be Yes. No for: ${noes.join(", ")}. Hold to check a fact, or reject.`, 400, "HR-REC-F4-FIT");
      await moveToScreening(db, app);
      try {
        await assertInterviewGate(db, tenantId, app.id);
        await db.application.update({ where: { id: app.id }, data: { stage: "interview" } });
        note = "Moved to Interview.";
      } catch (e) {
        if (e?.code !== "HR-REC-TEST-GATE") throw e;
        note = "Stays in Screening until the pre-interview test is passed.";
      }
    } else if (d === "HOLD") {
      record.holdUntil = checkHoldDate(holdUntil, { maxWorkingDays: HOLD_WORKING_DAYS, now });
      await moveToScreening(db, app);
      note = `On hold until ${record.holdUntil}.`;
    } else if (d === "TALENT_POOL") {
      await joinTalentPool(db, tenantId, app, actor.employeeId, "the phone screen", talentPoolConfirmed === true);
      note = "Added to the talent pool.";
    } else {
      const code = reasonCode || suggestedReason(f4.fit);
      const reason = checkReason(code, reasonNote);
      record.reason = reason;
      note = `Rejected: ${reason.code} ${REASON_CODES[reason.code].label}.`;
    }
  }

  await db.application.update({ where: { id: app.id }, data: { phoneScreen: record } });
  if (d === "REJECT") {
    await closeApplication({ tenantId, applicationId: app.id, code: record.reason.code, note: record.reason.note, actorId: actor.employeeId, db });
  }
  if (d) {
    await logAction({
      employeeId: Number(actor.employeeId) || null,
      type: "UPDATE",
      module: "Application",
      result: "SUCCESS",
      notes: `Application "${app.id}" HR phone screen (F4): ${PHONE_DECISIONS[d]}.`,
      tenantId: tenantId ?? null,
    });
  }
  return { ...(await getScreening({ tenantId, applicationId: app.id, db, viewer: actor })), note };
}

// ─── read ─────────────────────────────────────────────────────────────────────

/** Both screening forms for one application, with what the forms need from F1 and F2. */
export async function getScreening({ tenantId, applicationId, db = prisma, viewer = null }) {
  const app = await loadApplication(db, tenantId, applicationId);
  const sc = app.jobRequisition?.roleScorecard ? normaliseRoleScorecard(app.jobRequisition.roleScorecard) : null;
  const details = app.applicationDetails && typeof app.applicationDetails === "object" ? app.applicationDetails : {};
  const expected = Number(details.expectedSalary ?? details.salaryExpectation ?? NaN);
  const payMin = sc?.terms?.payMin ?? null;
  const payMax = sc?.terms?.payMax ?? null;
  const f3 = app.cvScreen && typeof app.cvScreen === "object" ? app.cvScreen : null;
  return {
    applicationId: app.id,
    stage: app.stage,
    status: app.status,
    open: isOpen(app),
    candidate: {
      id: app.candidate?.id ?? app.candidateId,
      name: [app.candidate?.firstName, app.candidate?.lastName].filter(Boolean).join(" "),
      email: app.candidate?.email ?? null,
      phone: app.candidate?.phone ?? null,
    },
    vacancy: { id: app.jobRequisition?.id ?? null, title: app.jobRequisition?.title ?? null, hardToFill: sc?.hardToFill === true },
    f1: sc
      ? { mustHaves: sc.mustHaves, terms: sc.terms, roleQuestion: sc.roleQuestion }
      : null,
    f2: {
      answers: details.guide && typeof details.guide === "object" ? details.guide : null,
      flags: app.screeningFlags ?? [],
      talentPoolConsent: app.consent?.talentPool === true,
      aiOptOut: app.aiOptOut === true,
      expectedSalary: Number.isFinite(expected) ? expected : null,
      payInRange: Number.isFinite(expected) && (payMin != null || payMax != null)
        ? (payMin == null || expected >= payMin) && (payMax == null || expected <= payMax)
        : null,
    },
    // B8: the AI match score is a reading order, never a reason to reject.
    aiMatchScore: app.aiOptOut ? null : app.matchScore ?? null,
    cvScreen: f3,
    canSecondCheck: f3?.status === "AWAITING_SECOND_CHECK" && viewer ? !samePerson(f3.screenedBy, who(viewer)) : false,
    phoneScreen: app.phoneScreen ?? null,
    phoneQuestions: phoneQuestions(app.jobRequisition?.roleScorecard),
    closed: app.closeReasonCode
      ? { code: app.closeReasonCode, label: app.closeReasonCode === TALENT_POOL_CLOSE ? "Moved to the talent pool" : REASON_CODES[app.closeReasonCode]?.label ?? app.closeReasonCode, note: app.closeReasonNote }
      : null,
  };
}

export const SCREENING_OPTIONS = Object.freeze({
  mustHaveMarks: MUST_HAVE_MARKS,
  cvCriteria: CV_CRITERIA,
  cvDecisions: CV_DECISIONS,
  phoneDecisions: PHONE_DECISIONS,
  fitKeys: FIT_KEYS,
  secondCheckEvery: SECOND_CHECK_EVERY,
  holdWorkingDays: HOLD_WORKING_DAYS,
});

export const __test = { checkHoldDate, samePerson, pktToday };
