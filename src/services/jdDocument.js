// src/services/jdDocument.js
//
// HR-REC-JD — the job description HR adds manually in the requisition form,
// following the company's JD template (an uploaded JD document can be in any
// format; AI reads its criteria instead):
//
//   Job Overview · Key Responsibilities · Required Technical Skills (skill +
//   requirement) · Preferred Skills · Qualifications (education, years of
//   experience, other) · Soft Skills · KPIs · Job Details · What We Offer
//
// The CV-scoring criteria (education / experience / skills) are derived from it.

const text = (value, max = 2000) => {
  const s = String(value ?? "").trim();
  return s ? s.slice(0, max) : null;
};

const list = (value, max = 25, len = 300) =>
  [...new Set((Array.isArray(value) ? value : []).map((x) => String(x ?? "").trim()).filter(Boolean))]
    .slice(0, max)
    .map((x) => x.slice(0, len));

const years = (value) => {
  if (value == null || value === "") return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(60, Math.max(0, n)) : null;
};

/** One stable shape from HR's form or the AI's answer. */
export function normaliseJdDocument(raw = {}) {
  const q = raw.qualifications || {};
  const d = raw.details || {};
  const minYears = years(q.minYears);
  const maxYears = years(q.maxYears);
  const seen = new Set();
  const technicalSkills = (Array.isArray(raw.technicalSkills) ? raw.technicalSkills : [])
    .map((row) => (typeof row === "string" ? { skill: row } : row || {}))
    .map((row) => ({ skill: text(row.skill, 120), requirement: text(row.requirement, 200) }))
    .filter((row) => row.skill && !seen.has(row.skill.toLowerCase()) && seen.add(row.skill.toLowerCase()))
    .slice(0, 30);
  return {
    // About Us: the company introduction (optional).
    aboutUs: text(raw.aboutUs, 3000),
    overview: text(raw.overview, 3000),
    responsibilities: list(raw.responsibilities),
    technicalSkills,
    preferredSkills: list(raw.preferredSkills),
    qualifications: {
      educationLevel: text(q.educationLevel, 40),
      educationFields: list(q.educationFields, 10, 120),
      minYears,
      maxYears: maxYears != null && minYears != null && maxYears < minYears ? null : maxYears,
      items: list(q.items, 15),
    },
    softSkills: list(raw.softSkills),
    kpis: list(raw.kpis),
    details: {
      employmentType: text(d.employmentType, 60),
      experienceLevel: text(d.experienceLevel, 60),
      location: text(d.location, 120),
      reportingTo: text(d.reportingTo, 120),
      company: text(d.company, 160),
      department: text(d.department, 160),
    },
    offer: list(raw.offer),
  };
}

/** What is still missing before the JD can be used ("" when complete). */
export function jdDocumentProblem(doc) {
  if (!doc?.overview) return "Add the job overview";
  if (!doc.responsibilities?.length) return "Add at least one key responsibility";
  if (!doc.technicalSkills?.length) return "Add at least one required technical skill";
  return "";
}

/** The education / experience / skills criteria CVs are scored against. */
export function criteriaFromJdDocument(doc) {
  const q = doc.qualifications;
  const overview = doc.overview || "";
  return {
    summary: overview.length > 600 ? `${overview.slice(0, 597)}...` : overview || null,
    skills: {
      mustHave: doc.technicalSkills.map((row) => row.skill),
      niceToHave: doc.preferredSkills,
    },
    experience: {
      minYears: q.minYears,
      maxYears: q.maxYears,
      areas: doc.responsibilities.slice(0, 10),
      required: q.minYears != null,
      notes: doc.details.experienceLevel ? `Experience level: ${doc.details.experienceLevel}` : null,
    },
    education: {
      minimumLevel: q.educationLevel,
      fields: q.educationFields,
      required: Boolean(q.educationLevel),
      notes: q.items.length ? q.items.join("; ").slice(0, 400) : null,
    },
  };
}

const bullets = (items) => items.map((x) => `- ${x}`).join("\n");

/** The JD as plain Markdown, for the requisition's description text and search. */
export function jdDocumentMarkdown(doc, title) {
  const q = doc.qualifications;
  const parts = [];
  if (title) parts.push(`# Job Description – ${title}`);
  if (doc.aboutUs) parts.push(`## About Us\n${doc.aboutUs}`);
  if (doc.overview) parts.push(`## Job Overview\n${doc.overview}`);
  if (doc.responsibilities.length) parts.push(`## Key Responsibilities\n${bullets(doc.responsibilities)}`);
  if (doc.technicalSkills.length)
    parts.push(
      `## Required Technical Skills\n${doc.technicalSkills
        .map((r) => `- ${r.skill}${r.requirement ? ` — ${r.requirement}` : ""}`)
        .join("\n")}`,
    );
  if (doc.preferredSkills.length) parts.push(`## Preferred Skills\n${bullets(doc.preferredSkills)}`);
  const quals = [];
  if (q.educationLevel)
    quals.push(`${q.educationLevel} degree${q.educationFields.length ? ` in ${q.educationFields.join(", ")}` : ""}`);
  if (q.minYears != null)
    quals.push(`${q.minYears}${q.maxYears != null ? `–${q.maxYears}` : "+"} years of relevant experience`);
  quals.push(...q.items);
  if (quals.length) parts.push(`## Qualifications\n${bullets(quals)}`);
  if (doc.softSkills.length) parts.push(`## Soft Skills\n${bullets(doc.softSkills)}`);
  if (doc.kpis.length) parts.push(`## Key Performance Indicators (KPIs)\n${bullets(doc.kpis)}`);
  const d = doc.details;
  const rows = [
    ["Job Title", title],
    ["Company", d.company],
    ["Department", d.department],
    ["Employment Type", d.employmentType],
    ["Experience Level", d.experienceLevel],
    ["Location", d.location],
    ["Reporting To", d.reportingTo],
  ].filter(([, v]) => v);
  if (rows.length) parts.push(`## Job Details\n${rows.map(([k, v]) => `- ${k}: ${v}`).join("\n")}`);
  if (doc.offer.length) parts.push(`## What We Offer\n${bullets(doc.offer)}`);
  return parts.join("\n\n");
}
