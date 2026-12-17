// src/services/careerDetails.js
//
// HR-REC-POST — what the company website's careers page shows for a posted
// requisition, on top of its JD: how and where the job is done, the shifts, an
// optional salary range and a closing date. Type, level and location default
// to the JD template's "Job details" (an uploaded JD has none, so HR sets them
// here). Values use the schema.org JobPosting vocabulary, which Google for Jobs
// and Indeed read from the job page.

export const EMPLOYMENT_TYPES = ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"];
export const EXPERIENCE_LEVELS = ["ENTRY", "JUNIOR", "MID", "SENIOR", "LEAD"];
export const WORK_MODES = ["ONSITE", "HYBRID", "REMOTE"];
export const SALARY_PERIODS = ["HOUR", "MONTH", "YEAR"];

const fail = (message, status = 422) => Object.assign(new Error(message), { status });

const text = (value, max) => {
  const s = String(value ?? "").trim().replace(/\s+/g, " ");
  return s ? s.slice(0, max) : null;
};

const oneOf = (value, allowed, label) => {
  if (value == null || value === "") return null;
  const v = String(value).trim().toUpperCase();
  if (!allowed.includes(v)) throw fail(`${label} must be one of ${allowed.join(", ")}`);
  return v;
};

const money = (value, label) => {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) throw fail(`${label} must be a positive amount`);
  return Math.round(n);
};

/** HR's careers-page details, checked and in one stable shape. */
export function cleanCareerDetails(raw = {}) {
  const shiftTimings = [...new Set((Array.isArray(raw.shiftTimings) ? raw.shiftTimings : []).map((s) => text(s, 80)).filter(Boolean))].slice(0, 6);
  const s = raw.salary || {};
  const min = money(s.min, "The lowest salary");
  const max = money(s.max, "The highest salary");
  if (min != null && max != null && max < min) throw fail("The highest salary can't be below the lowest");
  const salary =
    min == null && max == null
      ? null
      : {
          min,
          max,
          currency: (text(s.currency, 3) || "PKR").toUpperCase(),
          period: oneOf(s.period, SALARY_PERIODS, "The salary period") || "MONTH",
          show: s.show !== false,
        };
  if (salary && !/^[A-Z]{3}$/.test(salary.currency)) throw fail("The currency must be a 3-letter code, like PKR or USD");
  let closingDate = null;
  if (raw.closingDate) {
    const d = new Date(raw.closingDate);
    if (Number.isNaN(d.getTime())) throw fail("The closing date is not a valid date");
    closingDate = d.toISOString().slice(0, 10);
  }
  return {
    employmentType: oneOf(raw.employmentType, EMPLOYMENT_TYPES, "Employment type"),
    experienceLevel: oneOf(raw.experienceLevel, EXPERIENCE_LEVELS, "Experience level"),
    workMode: oneOf(raw.workMode, WORK_MODES, "Work mode") || "ONSITE",
    location: text(raw.location, 120),
    shiftTimings,
    salary,
    closingDate,
  };
}

// Free text from the JD template ("Full time", "Mid level") read as a value.
const guess = (value, table) => {
  const v = String(value || "").toLowerCase();
  if (!v) return null;
  return table.find(([pattern]) => pattern.test(v))?.[1] ?? null;
};

export function employmentTypeFromText(value) {
  return guess(value, [
    [/part/, "PART_TIME"],
    [/contract|freelance|consult/, "CONTRACTOR"],
    [/temp/, "TEMPORARY"],
    [/intern/, "INTERN"],
    [/full|permanent/, "FULL_TIME"],
  ]);
}

export function experienceLevelFromText(value) {
  return guess(value, [
    [/lead|principal|head|manager/, "LEAD"],
    [/senior|sr\b/, "SENIOR"],
    [/mid|intermediate/, "MID"],
    [/junior|jr\b|associate/, "JUNIOR"],
    [/entry|fresh|graduate|trainee/, "ENTRY"],
  ]);
}

/** What the careers page uses: HR's details, filled in from the JD's job details. */
export function effectiveCareerDetails(careerDetails, jdDocument) {
  const c = careerDetails ? cleanCareerDetails(careerDetails) : cleanCareerDetails({});
  const d = jdDocument?.details || {};
  return {
    ...c,
    employmentType: c.employmentType || employmentTypeFromText(d.employmentType) || "FULL_TIME",
    experienceLevel: c.experienceLevel || experienceLevelFromText(d.experienceLevel),
    location: c.location || d.location || null,
  };
}

/** "Senior Backend Developer" #42 → "senior-backend-developer-42". The id keeps it unique. */
export function jobSlug(title, id) {
  const base = String(title || "job")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${base || "job"}-${id}`;
}

/** The requisition id at the end of a slug, or null. */
export function idFromSlug(slug) {
  const m = String(slug || "").match(/-(\d{1,9})$/) || String(slug || "").match(/^(\d{1,9})$/);
  return m ? Number(m[1]) : null;
}

/** Closed for applications once the closing date has passed (end of that day, UTC). */
export function isPastClosing(details, now = new Date()) {
  if (!details?.closingDate) return false;
  return new Date(`${details.closingDate}T23:59:59.999Z`) < now;
}
