// src/services/screeningGuide.service.js
//
// HR-REC-GUIDE Sprint 1 — the HR Screening and Interview Guide v1.1 in the ERP.
//
//   B1  Must-haves on the requisition (Form F1, guide 3.2): up to five, each
//       with how it is checked and in which round. They feed the AI criteria.
//   B2  Role type and weights (guide 9.2): the role type sets the Technical,
//       Problem solving, Communication and Values weights.
//   B3  Pay, category and working terms (Form F1).
//   B4  Application form fields (Form F2, guide 4.1), consent and AI opt-out.
//   B5  Knockout flags: a "No" on hours or location flags the application for a
//       person to review. It never rejects on its own.
//   B6  Reason codes R1 to R12 (Form F12) on every rejection or close.
//
// Everything here is reached through HR MCP tools, never REST routes.

import prisma from "../lib/prisma.js";
import { Prisma } from "@prisma/client";
import { scopedWhere } from "../lib/tenancy.js";
import { logAction } from "../utils/logs.js";
import { EMPLOYMENT_TYPES, WORK_MODES } from "./careerDetails.js";

const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

const text = (value, max = 1000) => {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

// ─── Guide tables ─────────────────────────────────────────────────────────────

/** The four interview ratings (guide 9.1), in the order the guide lists them. */
export const RATINGS = Object.freeze(["technical", "problemSolving", "communication", "values"]);

export const RATING_LABELS = Object.freeze({
  technical: "Technical skills",
  problemSolving: "Problem solving",
  communication: "Communication",
  values: "Culture fit (values and ways of working)",
});

/** Guide 9.2: weights by type of role. Each row adds up to 100. */
export const ROLE_TYPES = Object.freeze({
  TECH_CREATIVE: {
    label: "Technical and creative",
    weights: { technical: 40, problemSolving: 25, communication: 20, values: 15 },
  },
  CLIENT_FACING: {
    label: "Client-facing: sales, project management, publishing",
    weights: { technical: 25, problemSolving: 25, communication: 35, values: 15 },
  },
  SUPPORT: {
    label: "Support: HR, finance, administration",
    weights: { technical: 35, problemSolving: 25, communication: 20, values: 20 },
  },
  INTERN: {
    label: "Interns",
    weights: { technical: 20, problemSolving: 35, communication: 25, values: 20 },
  },
  MANAGER: {
    label: "Managers",
    weights: { technical: 25, problemSolving: 25, communication: 25, values: 25 },
  },
});

/** Form F12: rejection and close reasons. "Not a good fit" is never a reason. */
export const REASON_CODES = Object.freeze({
  R1: { label: "Must-have not shown", noteRequired: true, notePrompt: "Name the must-have" },
  R2: { label: "Cannot work the hours or location" },
  R3: { label: "Pay expectation above the range" },
  R4: { label: "Interview score below the standard" },
  R5: { label: "Work sample below the standard" },
  R6: { label: "Reference or verification issue" },
  R7: { label: "Candidate withdrew" },
  R8: { label: "No reply after three attempts" },
  R9: { label: "Offer declined", noteRequired: true, notePrompt: "Record why the offer was declined" },
  R10: { label: "Vacancy closed or filled" },
  R11: { label: "Pre-interview test below the standard" },
  R12: { label: "Test conduct concern, confirmed by HR" },
});

export const EMPLOYEE_CATEGORIES = Object.freeze(["MANAGEMENT", "EMPLOYEE", "INTERNEE"]);

/** Form F2: "How did you hear about us?" The ERP reports which sources work. */
export const HEARD_FROM = Object.freeze([
  "Company website",
  "LinkedIn",
  "Indeed",
  "Referral",
  "Social media",
  "University or job fair",
  "Other",
]);

export const NOTICE_PERIODS = Object.freeze([
  "Available now",
  "1 week",
  "2 weeks",
  "1 month",
  "2 months",
  "3 months or more",
]);

/** Form F2 question 1 is the same for every role; question 2 comes from F1. */
export const QUESTION_ONE = "Describe work you have done that is closest to this role.";
export const ANSWER_WORDS = 150;
export const TALENT_POOL_MONTHS = 24;
export const PRIVACY_NOTICE_VERSION = "guide-v1.1";

const MAX_MUST_HAVES = 5;
const MAX_NICE_TO_HAVES = 8;

// ─── B1–B3: the role scorecard (Form F1) ──────────────────────────────────────

const wholeAmount = (value, label) => {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) throw fail(`Enter ${label} as an amount in PKR`);
  return Math.round(n);
};

const isoDay = (value, label) => {
  if (value == null || value === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw fail(`Enter a valid date for ${label}`);
  return d.toISOString().slice(0, 10);
};

const oneOf = (value, list, label) => {
  if (value == null || value === "") return null;
  const v = String(value).toUpperCase();
  if (!list.includes(v)) throw fail(`Choose a valid ${label}`);
  return v;
};

/** Weights are whole percentages for the four ratings and must add up to 100. */
export function normaliseRoleWeights(raw) {
  const w = {};
  for (const key of RATINGS) {
    const n = Number(raw?.[key]);
    if (!Number.isInteger(n) || n < 0 || n > 100) throw fail(`The ${RATING_LABELS[key]} weight must be a whole number from 0 to 100`);
    w[key] = n;
  }
  const total = RATINGS.reduce((sum, key) => sum + w[key], 0);
  if (total !== 100) throw fail(`The role weights must add up to 100 (they add up to ${total})`);
  return w;
}

/** The weights a role type gives, or the plain average when no type is chosen. */
export function weightsForRoleType(roleType) {
  return ROLE_TYPES[roleType]?.weights ? { ...ROLE_TYPES[roleType].weights } : null;
}

export function normaliseRoleScorecard(raw = {}) {
  const mustHaves = (Array.isArray(raw.mustHaves) ? raw.mustHaves : [])
    .map((m) => ({ text: text(m?.text, 200), howChecked: text(m?.howChecked, 300), round: text(m?.round, 80) }))
    .filter((m) => m.text || m.howChecked || m.round);
  if (mustHaves.length > MAX_MUST_HAVES) throw fail(`Keep to ${MAX_MUST_HAVES} must-haves or fewer (guide 3.2)`);
  mustHaves.forEach((m, i) => {
    if (!m.text) throw fail(`Must-have ${i + 1} needs a description`);
    if (!m.howChecked) throw fail(`Say how must-have ${i + 1} will be checked`);
  });

  const niceToHaves = (Array.isArray(raw.niceToHaves) ? raw.niceToHaves : [])
    .slice(0, MAX_NICE_TO_HAVES)
    .map((n) => ({
      text: text(n?.text, 200),
      teachable: n?.teachable === true || n?.teachable === false ? n.teachable : null,
      teachTime: text(n?.teachTime, 80),
    }))
    .filter((n) => n.text);

  const roleType = raw.roleType ? oneOf(raw.roleType, Object.keys(ROLE_TYPES), "role type") : null;
  // A role type sets the weights; HR may adjust them as long as they add to 100.
  const weights = raw.weights ? normaliseRoleWeights(raw.weights) : weightsForRoleType(roleType);

  const whatA3 = {};
  for (const key of RATINGS) whatA3[key] = text(raw.whatA3?.[key], 300);

  const t = raw.terms || {};
  const payMin = wholeAmount(t.payMin, "the lowest pay");
  const payMax = wholeAmount(t.payMax, "the highest pay");
  if (payMin != null && payMax != null && payMin > payMax) throw fail("The lowest pay must not be above the highest pay");
  const terms = {
    employeeCategory: oneOf(t.employeeCategory, EMPLOYEE_CATEGORIES, "employee category"),
    employmentType: oneOf(t.employmentType, EMPLOYMENT_TYPES, "employment type"),
    workMode: oneOf(t.workMode, WORK_MODES, "work arrangement"),
    hoursAndDays: text(t.hoursAndDays, 160),
    location: text(t.location, 160),
    payMin,
    payMax,
    payCurrency: "PKR",
    payBasis: "MONTHLY_GROSS",
    budgetConfirmedBy: text(t.budgetConfirmedBy, 120),
    newOrReplacement: oneOf(t.newOrReplacement, ["NEW", "REPLACEMENT"], "new or replacement"),
    neededBy: isoDay(t.neededBy, "needed by"),
  };

  const p = raw.purpose || {};
  const purpose = {
    whyNow: text(p.whyNow, 600),
    results90Days: text(p.results90Days, 600),
    resultsOneYear: text(p.resultsOneYear, 600),
  };

  return {
    mustHaves,
    niceToHaves,
    roleType,
    weights,
    whatA3,
    terms,
    purpose,
    roleQuestion: text(raw.roleQuestion, 300),
    // Guide 4.2 step 6: every CV rejection for a hard-to-fill role gets a second check.
    hardToFill: raw.hardToFill === true,
  };
}

/** What F1 still lacks before the vacancy is advertised (shown to HR, not enforced). */
export function scorecardGaps(sc) {
  if (!sc) return ["The role scorecard (Form F1) has not been filled in"];
  const gaps = [];
  if (!sc.mustHaves?.length) gaps.push("Add at least one must-have and how it will be checked");
  if (!sc.roleType) gaps.push("Choose the type of role so the interview weights are set");
  if (sc.terms?.payMin == null || sc.terms?.payMax == null) gaps.push("Enter the approved pay range (PKR, monthly gross)");
  if (!sc.terms?.employeeCategory) gaps.push("Choose the employee category");
  if (!sc.terms?.hoursAndDays) gaps.push("Enter the exact hours and days");
  if (!sc.terms?.location) gaps.push("Enter the location, or say it is remote");
  if (!sc.roleQuestion) gaps.push("Set the role question candidates answer on the application form");
  return gaps;
}

function scorecardView(requisition) {
  const scorecard = requisition.roleScorecard ? normaliseRoleScorecard(requisition.roleScorecard) : null;
  return {
    requisitionId: requisition.id,
    title: requisition.title,
    status: requisition.status,
    scorecard,
    gaps: scorecardGaps(scorecard),
    effectiveWeights: scorecard?.weights ?? null,
  };
}

/** Choices the F1 form offers. */
export const SCORECARD_OPTIONS = Object.freeze({
  roleTypes: Object.entries(ROLE_TYPES).map(([value, r]) => ({ value, label: r.label, weights: r.weights })),
  ratings: RATINGS.map((value) => ({ value, label: RATING_LABELS[value] })),
  employeeCategories: EMPLOYEE_CATEGORIES,
  employmentTypes: EMPLOYMENT_TYPES,
  workModes: WORK_MODES,
  maxMustHaves: MAX_MUST_HAVES,
  reasonCodes: Object.entries(REASON_CODES).map(([code, r]) => ({ code, ...r })),
});

async function loadRequisition(tenantId, requisitionId) {
  const requisition = await prisma.jobRequisition.findFirst({
    where: scopedWhere(tenantId, { id: Number(requisitionId) }),
  });
  if (!requisition) throw fail("Requisition not found", 404);
  return requisition;
}

export async function getRoleScorecard({ tenantId, requisitionId }) {
  return scorecardView(await loadRequisition(tenantId, requisitionId));
}

export async function saveRoleScorecard({ tenantId, requisitionId, scorecard, actorId = null }) {
  const requisition = await loadRequisition(tenantId, requisitionId);
  if (requisition.status === "CLOSED") throw fail("This requisition is closed", 409);
  // B3: the approvers are signing this scorecard; it changes only after they return it.
  if (requisition.status === "PENDING_APPROVAL")
    throw fail("The requisition is waiting for approval. Ask for it to be returned before changing the role scorecard", 409);
  const clean = scorecard ? normaliseRoleScorecard(scorecard) : null;
  const updated = await prisma.jobRequisition.update({
    where: { id: requisition.id },
    data: { roleScorecard: clean ?? Prisma.DbNull },
  });
  await logAction({
    employeeId: Number(actorId) || null,
    type: "UPDATE",
    module: "JobRequisition",
    result: "SUCCESS",
    notes: `Role scorecard (F1) saved for requisition "${requisition.id}".`,
    tenantId: tenantId ?? null,
  });
  return scorecardView(updated);
}

/**
 * B1: the must-haves, as lines the CV scoring prompt reads alongside the JD
 * criteria. Empty when F1 has none.
 */
export function mustHavesForScoring(roleScorecard) {
  const list = Array.isArray(roleScorecard?.mustHaves) ? roleScorecard.mustHaves : [];
  return list.map((m) => text(m?.text, 200)).filter(Boolean);
}

// ─── B4–B5: the application form (Form F2) ────────────────────────────────────

const yesNo = (value) => {
  if (value === true) return "YES";
  if (value === false) return "NO";
  const v = String(value ?? "").trim().toUpperCase();
  return v === "YES" || v === "NO" ? v : null;
};

const words = (s) => (s ? s.split(/\s+/).filter(Boolean).length : 0);

/** What the careers page needs to show Form F2 for one vacancy. */
export function applicationFormFor(roleScorecard) {
  const sc = roleScorecard ? normaliseRoleScorecard(roleScorecard) : null;
  return {
    questionOne: QUESTION_ONE,
    questionTwo: sc?.roleQuestion ?? null,
    answerWords: ANSWER_WORDS,
    hoursAndDays: sc?.terms?.hoursAndDays ?? null,
    location: sc?.terms?.location ?? null,
    heardFrom: HEARD_FROM,
    noticePeriods: NOTICE_PERIODS,
    talentPoolMonths: TALENT_POOL_MONTHS,
    privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
  };
}

/**
 * Clean the F2 answers a candidate sent. Strict mode (the full F2 form) makes
 * the starred fields and both confirmations required; without it, answers are
 * kept when present so an older careers form still works.
 */
export function cleanGuideAnswers(raw = {}, { strict = false, roleQuestion = null } = {}) {
  const heard = text(raw.heardFrom, 60);
  const answers = {
    city: text(raw.city, 80),
    heardFrom: heard ? HEARD_FROM.find((h) => h.toLowerCase() === heard.toLowerCase()) ?? "Other" : null,
    referredBy: text(raw.referredBy, 120),
    noticePeriod: text(raw.noticePeriod, 40),
    earliestStart: isoDay(raw.earliestStart, "your earliest start date"),
    canWorkHours: yesNo(raw.canWorkHours),
    canWorkHoursComment: text(raw.canWorkHoursComment, 300),
    canWorkLocation: yesNo(raw.canWorkLocation),
    canWorkLocationComment: text(raw.canWorkLocationComment, 300),
    answerOne: text(raw.answerOne, 2000),
    answerTwo: text(raw.answerTwo, 2000),
    adjustments: text(raw.adjustments, 600),
  };
  for (const [key, label] of [["answerOne", "question 1"], ["answerTwo", "question 2"]]) {
    if (words(answers[key]) > ANSWER_WORDS + 25) throw fail(`Keep your answer to ${label} to about ${ANSWER_WORDS} words`);
  }
  const consent = {
    truthful: raw.confirmTrue === true,
    privacy: raw.privacyConsent === true,
    talentPool: raw.talentPool === true,
    aiOptOut: raw.aiOptOut === true,
    noticeVersion: PRIVACY_NOTICE_VERSION,
    at: new Date().toISOString(),
  };
  if (strict) {
    const missing = [];
    if (!answers.city) missing.push("your city");
    if (!answers.heardFrom) missing.push("how you heard about us");
    if (!answers.noticePeriod) missing.push("your notice period");
    if (!answers.earliestStart) missing.push("your earliest start date");
    if (!answers.canWorkHours) missing.push("whether you can work the advertised hours");
    if (!answers.canWorkLocation) missing.push("whether you can work at the advertised location");
    if (!answers.answerOne) missing.push("an answer to question 1");
    if (roleQuestion && !answers.answerTwo) missing.push("an answer to question 2");
    if (missing.length) throw fail(`Please add ${missing.join(", ")}`);
    if (!consent.truthful) throw fail("Please confirm that the information is true");
    if (!consent.privacy) throw fail("Please agree to the candidate privacy notice to apply");
  }
  const answered = Object.values(answers).some((v) => v != null);
  const consented = consent.truthful || consent.privacy || consent.talentPool || consent.aiOptOut;
  return { answers: answered ? answers : null, consent: consented ? consent : null };
}

/** B5: a "No" on hours or location flags the application. It never rejects. */
export function knockoutFlags(answers) {
  const flags = [];
  if (answers?.canWorkHours === "NO") flags.push("HOURS");
  if (answers?.canWorkLocation === "NO") flags.push("LOCATION");
  return flags;
}

export const FLAG_LABELS = Object.freeze({
  HOURS: "Said no to the advertised hours",
  LOCATION: "Said no to the advertised location",
});

// ─── B6: reason codes on every rejection or close ─────────────────────────────

/** Check a reason code and its note. Returns the clean pair. */
export function checkReason(code, note) {
  const c = String(code ?? "").trim().toUpperCase();
  if (!c) throw fail("Choose a reason code (R1 to R12) to reject or close an application", 400, "HR-REC-REASON-REQUIRED");
  const rule = REASON_CODES[c];
  if (!rule) throw fail(`"${code}" is not a reason code. Use R1 to R12.`, 400, "HR-REC-REASON-INVALID");
  const n = text(note, 500);
  if (rule.noteRequired && !n) throw fail(`${c} ${rule.label}: ${rule.notePrompt}`, 400, "HR-REC-REASON-NOTE");
  if (n && /not a good fit|not the right fit|poor fit/i.test(n)) {
    // Guide F12: "Never use 'not a good fit' as a reason. Name the requirement."
    throw fail('Name the requirement instead of "not a good fit"', 400, "HR-REC-REASON-VAGUE");
  }
  return { code: c, note: n };
}

const STOPPED = new Set(["hired", "rejected"]);

/** Reasons that do not judge the CV, so need no CV screening first (guide 4.4). */
export const NO_CV_READING_CODES = Object.freeze(["R7", "R8", "R10"]);

export const hasMustHaves = (roleScorecard) =>
  Array.isArray(roleScorecard?.mustHaves) && roleScorecard.mustHaves.some((m) => String(m?.text ?? "").trim());

/**
 * Reject an application, or close it without rejecting (R7 withdrew, R8 no
 * reply, R10 vacancy closed), always with a reason code.
 */
export async function closeApplication({ tenantId, applicationId, code, note = null, actorId = null, db = prisma }) {
  const reason = checkReason(code, note);
  const app = await db.application.findFirst({
    where: scopedWhere(tenantId, { id: Number(applicationId) }),
    select: { id: true, stage: true, status: true, cvScreen: true, jobRequisition: { select: { roleScorecard: true } } },
  });
  if (!app) throw fail("Application not found", 404);
  if (app.stage === "hired") throw fail("This candidate has been hired; the application cannot be closed", 409);
  // HR-REC-GUIDE B8: a person reads every CV before any rejection, so a new
  // application is rejected through the CV screening checklist (Form F3), never
  // from an AI score alone. Withdrew, no reply and vacancy closed are exempt.
  if (
    app.stage === "applied" &&
    !NO_CV_READING_CODES.includes(reason.code) &&
    hasMustHaves(app.jobRequisition?.roleScorecard) &&
    app.cvScreen?.decision !== "REJECT"
  ) {
    throw fail(
      "Screen the CV (Form F3) to reject a new application: a person reads every CV before any rejection. Only R7, R8 and R10 skip the screening.",
      409,
      "HR-REC-F3-REQUIRED",
    );
  }
  const now = new Date();
  await db.application.update({
    where: { id: app.id },
    data: {
      stage: "rejected",
      status: "closed",
      closeReasonCode: reason.code,
      closeReasonNote: reason.note,
      closedAt: now,
      closedById: Number(actorId) || null,
    },
  });
  await logAction({
    employeeId: Number(actorId) || null,
    type: "UPDATE",
    module: "Application",
    result: "SUCCESS",
    notes: `Application "${app.id}" closed with ${reason.code} (${REASON_CODES[reason.code].label}).`,
    tenantId: tenantId ?? null,
  });
  return { id: app.id, stage: "rejected", status: "closed", reasonCode: reason.code, reasonNote: reason.note, closedAt: now };
}

/** When a vacancy closes, every application still open closes with R10. */
export async function closeOpenApplicationsForRequisition({ tenantId, requisitionId, actorId = null, db = prisma }) {
  const open = await db.application.findMany({
    where: scopedWhere(tenantId, { jobRequisitionId: Number(requisitionId), status: "open" }),
    select: { id: true, stage: true },
  });
  const ids = open.filter((a) => !STOPPED.has(a.stage)).map((a) => a.id);
  if (!ids.length) return { closed: 0 };
  await db.application.updateMany({
    where: scopedWhere(tenantId, { id: { in: ids } }),
    data: {
      stage: "rejected",
      status: "closed",
      closeReasonCode: "R10",
      closeReasonNote: null,
      closedAt: new Date(),
      closedById: Number(actorId) || null,
    },
  });
  return { closed: ids.length };
}

/** How an application's reason reads on screens. */
export function reasonView(app) {
  if (!app?.closeReasonCode) return null;
  return {
    code: app.closeReasonCode,
    label: app.closeReasonCode === "TP" ? "Moved to the talent pool" : REASON_CODES[app.closeReasonCode]?.label ?? app.closeReasonCode,
    note: app.closeReasonNote ?? null,
    at: app.closedAt ?? null,
  };
}

export const __test = { text, words, yesNo };
