/**
 * HR-REC-GUIDE B10/B11 — pure rules for the pre-interview test (guide 6.1,
 * 6.5, Forms F13 and F14). No database access here, so both the test service
 * and the F13/F14 service can import it without a cycle.
 */
import crypto from "node:crypto";

// Guide 6.1: the Recommendation's default values.
export const RETAKE_WAIT_DAYS = 180;
export const RESULT_VALID_DAYS = 90;
export const MAX_EXTRA_TIME_PCT = 50;
export const DAY_MS = 24 * 3600 * 1000;

export const addDays = (date, days) => new Date(new Date(date).getTime() + days * DAY_MS);
export const isoDay = (date) => (date ? new Date(date).toISOString().slice(0, 10) : null);

export const extraTimeOf = (attempt) => {
  const n = Number(attempt?.dayRecord?.issue?.extraTimePct);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_EXTRA_TIME_PCT) : 0;
};

/** Minutes this candidate gets: the test's limit plus any extra time agreed before the test. */
export const allowedMinutes = (test, attempt) => Math.round((test.durationMinutes * (100 + extraTimeOf(attempt))) / 100);

/**
 * Where a finished attempt falls (guide 6.5):
 *   PASSED         pass mark met: interview
 *   BORDERLINE     from the borderline start up to the pass mark: interview, ask about weak topics
 *   BELOW          below the band: release, or interview anyway with a written reason
 *   NOT_COMPLETED  code expired or revoked: new code, or release
 * The band is read from the score percentage, whatever rule passed or failed
 * the attempt (a count of correct answers, or every section).
 */
export function bandOf(test, attempt) {
  if (!attempt) return null;
  if (attempt.status === "PASSED") return "PASSED";
  if (attempt.status === "FAILED") {
    const from = test?.borderlinePct;
    return from != null && attempt.scorePct != null && attempt.scorePct >= from ? "BORDERLINE" : "BELOW";
  }
  if (["EXPIRED", "REVOKED"].includes(attempt.status)) return "NOT_COMPLETED";
  return null;
}

export const BAND_LABELS = Object.freeze({
  PASSED: "Passed",
  BORDERLINE: "Borderline",
  BELOW: "Below the standard",
  NOT_COMPLETED: "Not completed",
});

// ── Form F13, test day record ────────────────────────────────────────────────

export const DOCUMENT_TYPES = Object.freeze(["CNIC", "PASSPORT", "DRIVING_LICENCE", "OTHER"]);

export const RECEPTION_CHECKS = Object.freeze([
  { key: "faceMatches", label: "Face and name match the document" },
  { key: "agreed", label: "Candidate agreed to take the test" },
  { key: "phoneAway", label: "Phone and notes put away" },
  { key: "adjustments", label: "Extra time or help arranged, if agreed" },
]);

export const RECRUITER_DECISIONS = Object.freeze({
  INTERVIEW: "Interview",
  INTERVIEW_WEAK: "Interview, ask about weak topics",
  RELEASE: "Release",
  INTERVIEW_ANYWAY: "Interview anyway",
  NEW_CODE: "New code",
});

/** The decisions F13 allows for a result. A recorded fault always allows a new code. */
export function decisionsFor(band, { fault = false } = {}) {
  const base = {
    PASSED: ["INTERVIEW"],
    BORDERLINE: ["INTERVIEW_WEAK"],
    BELOW: ["RELEASE", "INTERVIEW_ANYWAY"],
    NOT_COMPLETED: ["NEW_CODE", "RELEASE"],
  }[band] || [];
  return fault && band !== "PASSED" && !base.includes("NEW_CODE") ? [...base, "NEW_CODE"] : base;
}

export const RECRUITER_CHECKS = Object.freeze([
  { key: "interviewerTold", label: "Interviewer told the result" },
  { key: "candidateTold", label: "Candidate told in private, without the score" },
  { key: "interviewBooked", label: "Interview booked, or time released" },
]);

// ── Form F14, test approval ──────────────────────────────────────────────────

export const APPROVAL_CHECKS = Object.freeze([
  { key: "mustHaveLinked", label: "Every question relates to a must-have" },
  { key: "oneCorrectAnswer", label: "Each has one clearly correct answer" },
  { key: "answersChecked", label: "Answers checked by the reviewer" },
  { key: "noTrickWording", label: "No trick wording or cultural assumptions" },
  { key: "bankThreeTimes", label: "Bank is at least 3 times the test length" },
  { key: "plainInstructions", label: "Instructions are in plain language" },
  { key: "twoColleaguesTimed", label: "Two colleagues finished it within the time" },
  { key: "markingGuide", label: "Written answers have a marking guide" },
]);

export const SIGN_ROLES = Object.freeze({
  WRITER: "Writer",
  REVIEWER: "Reviewer",
  HIRING_MANAGER: "Hiring manager",
  HR: "HR",
});

/** Changes whenever a question, answer or point value changes: a signed approval covers this exact test. */
export function questionsFingerprint(test) {
  const qs = [...(test?.questions || [])]
    .sort((a, b) => a.position - b.position)
    .map((q) => [q.kind, q.prompt, q.points, q.options ?? null, q.correctOptionId ?? null, q.sectionKey ?? null]);
  const basis = JSON.stringify([test?.durationMinutes, test?.passMarkPct, test?.borderlinePct ?? null, test?.minCorrect ?? null, qs]);
  return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

/** Who still has to sign, and whether the test changed after the reviewer signed. */
export function approvalState(test) {
  const approval = test?.approval && typeof test.approval === "object" ? test.approval : {};
  const signoffs = approval.signoffs && typeof approval.signoffs === "object" ? approval.signoffs : {};
  const missing = Object.keys(SIGN_ROLES).filter((r) => !signoffs[r]);
  const stale = Boolean(signoffs.REVIEWER && signoffs.REVIEWER.fingerprint !== questionsFingerprint(test));
  return { complete: !missing.length && !stale, missing, stale, signoffs };
}
