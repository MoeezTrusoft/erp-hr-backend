// HR-REC-JD — rule-based CV screening. Scores the CV text (read by DAM's OCR)
// against the requisition's JD criteria without an AI model: required and
// preferred skills, years of relevant experience and the kinds of work asked
// for, and the education level and field. Returns the same shape the AI
// scorer returns, so the ranking page shows both the same way.

const LEVELS = ["None", "High school", "Diploma", "Associate", "Bachelor's", "Master's", "Doctorate"];
const rank = (level) => LEVELS.indexOf(level);

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };

const STOP = new Set(
  ("a an and are as at be been by can for from has have in into is it its of on or our such that the their these this to " +
    "using use used via was we were will with within your you experience experienced knowledge understanding familiarity " +
    "strong good working ability able skills skill basic proficiency high keep established other well including e.g eg etc " +
    "building build design write")
    .split(/\s+/),
);

// Whole-word search in normalised text. Terms keep . + # / - so "node.js", "c#", "ci/cd" work.
const norm = (s) =>
  ` ${String(s || "")
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9.+#/\-' ]+/g, " ")
    .replace(/\s+/g, " ")} `;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const has = (text, term) => {
  const t = norm(term).trim();
  if (!t) return false;
  return new RegExp(`(^|[\\s/(,])${esc(t)}(?=$|[\\s/),.:;])`).test(text);
};

/** The ways a skill can be written in a CV: "Node.js" → node.js, nodejs, node js. */
export function skillVariants(skill) {
  const base = String(skill || "").trim();
  const out = new Set();
  const add = (v) => {
    const t = norm(v).trim();
    if (t && t.length > 1) out.add(t);
  };
  add(base);
  const plain = base
    .replace(/\b(orm|framework|library|language|database|db)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  add(plain);
  for (const v of [base, plain]) {
    if (/\.js\b/i.test(v)) {
      add(v.replace(/\.js\b/gi, "js"));
      add(v.replace(/\.js\b/gi, " js"));
      add(v.replace(/\.js\b/gi, ""));
    }
    if (/\bapis?\b/i.test(v)) {
      add(v.replace(/\bapis\b/gi, "api"));
      add(v.replace(/\bapis?\b/gi, "").trim() + " api");
      if (/\brest\b/i.test(v)) {
        add("restful");
        add("rest");
      }
    }
  }
  if (/^postgre/i.test(plain)) add("postgres");
  if (/^javascript$/i.test(plain)) add("js");
  if (/^typescript$/i.test(plain)) add("ts");
  return [...out];
}

/** "JavaScript / TypeScript", "Git & GitHub" → each alternative; one of them is enough. */
const alternatives = (skill) =>
  String(skill)
    .split(/\s*(?:\/|&|,|\bor\b)\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);

/** Distinctive terms of a sentence-style requirement ("Knowledge of message brokers such as RabbitMQ or Kafka"). */
export function keyTerms(sentence) {
  const raw = String(sentence || "").replace(/[()]/g, " ");
  const terms = new Set();
  // Product / acronym words keep their case in the JD: Kafka, AWS, CI/CD, JSON-RPC, OWASP, ERP, HR.
  for (const m of raw.matchAll(/\b[A-Za-z][A-Za-z0-9.+#]*(?:[/-][A-Za-z0-9.+#]+)*\b/g)) {
    const w = m[0];
    if (m.index === 0) continue; // the sentence's first word is capitalised anyway
    if (/[A-Z]/.test(w) && !STOP.has(w.toLowerCase())) terms.add(w);
  }
  for (const w of raw.toLowerCase().match(/\b[a-z]+(?:-[a-z]+)+\b/g) || []) terms.add(w); // event-driven
  for (const w of ["microservices", "microservice", "caching", "testing", "kubernetes", "graphql", "websocket", "websockets"])
    if (raw.toLowerCase().includes(w)) terms.add(w);
  return [...terms];
}

const isSentence = (s) => String(s).trim().split(/\s+/).length > 4;

/** Content-word stems of a sentence, for "kinds of experience" matching. */
const stems = (s) =>
  [
    ...new Set(
      (String(s).toLowerCase().match(/[a-z][a-z0-9-]+/g) || [])
        .filter((w) => w.length > 3 && !STOP.has(w))
        .map((w) => w.slice(0, 5)),
    ),
  ];

// ─── sections of the CV ───────────────────────────────────────────────────────

const HEADINGS = {
  experience: /^(professional experience|work experience|experience|employment history|employment|work history|career history)\b/i,
  education: /^(education|academic background|academic qualifications|qualifications|education and training)\b/i,
  skills: /^(technical skills|skills|core skills|key skills|tools and technologies)\b/i,
  other: /^(professional summary|summary|profile|objective|projects?|selected projects?|certifications?|languages|interests|achievements|awards|references)\b/i,
};

/** DAM's PDF text puts each page on one line; two spaces end a line. */
export function cvLines(text) {
  const t = String(text || "").replace(/\r\n?/g, "\n");
  const lines = t.split("\n").filter((l) => l.trim());
  const pdfLike = lines.length && t.length / lines.length > 300;
  return (pdfLike ? t.replace(/(?<! ) {2}(?! )/g, "\n") : t)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export function cvSections(text) {
  const out = { head: [], experience: [], education: [], skills: [], other: [] };
  let current = "head";
  for (const line of cvLines(text)) {
    const key = Object.keys(HEADINGS).find((k) => HEADINGS[k].test(line) && line.length < 60);
    if (key) {
      current = key;
      continue;
    }
    out[current].push(line);
  }
  return out;
}

// ─── experience ──────────────────────────────────────────────────────────────

const DATE = String.raw`(?:(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+|(\d{1,2})[/.-])?((?:19|20)\d{2})`;
const RANGE = new RegExp(
  `${DATE}\\s*(?:-|–|—|to|till)\\s*(?:${DATE}|(present|current|now|till date|to date|ongoing))`,
  "gi",
);

const monthIndex = (name, num, year, end, now) => {
  const y = Number(year);
  let m = name ? MONTHS[name.toLowerCase().slice(0, 4) === "sept" ? "sept" : name.toLowerCase().slice(0, 3)] : num ? Number(num) - 1 : end ? 11 : 0;
  if (!Number.isInteger(m) || m < 0 || m > 11) m = end ? 11 : 0;
  const idx = y * 12 + m;
  return Math.min(idx, now);
};

/** Months covered by the date ranges in some lines, overlaps counted once. */
export function monthsFromRanges(lines, now = new Date()) {
  const nowIdx = now.getFullYear() * 12 + now.getMonth();
  const spans = [];
  for (const line of lines)
    for (const m of String(line).matchAll(RANGE)) {
      const start = monthIndex(m[1], m[2], m[3], false, nowIdx);
      const end = m[7] ? nowIdx : monthIndex(m[4], m[5], m[6], true, nowIdx);
      if (end >= start && end - start < 50 * 12) spans.push([start, end + 1]);
    }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur = null;
  for (const s of spans) {
    if (!cur || s[0] > cur[1]) {
      if (cur) total += cur[1] - cur[0];
      cur = [...s];
    } else cur[1] = Math.max(cur[1], s[1]);
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

/** "3 years and 2 months of experience", "5+ years experience", "10 months of experience". */
export function claimedMonths(text) {
  let best = null;
  const t = String(text || "").toLowerCase();
  for (const m of t.matchAll(/(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)(?:\s*(?:and|,)?\s*(\d{1,2})\s*months?)?(?:\s+of)?(?:\s+[a-z-]+){0,3}?\s+experience/g)) {
    const months = Math.round(Number(m[1]) * 12) + Number(m[2] || 0);
    best = Math.max(best ?? 0, months);
  }
  for (const m of t.matchAll(/(\d{1,2})\s*months?(?:\s+of)?(?:\s+[a-z-]+){0,3}?\s+experience/g)) best = Math.max(best ?? 0, Number(m[1]));
  return best;
}

// ─── education ───────────────────────────────────────────────────────────────

const EDUCATION = [
  ["Doctorate", /\b(ph\.?\s?d|doctorate|doctor of)\b/i],
  ["Master's", /\b(master'?s?|m\.?\s?sc?|m\.?\s?s\.?(?=\s)|mba|mcs|mphil|m\.?\s?phil|m\.?\s?tech|m\.?\s?e\.?(?=\s))\b/i],
  ["Bachelor's", /\b(bachelor'?s?|b\.?\s?sc?|b\.?\s?s\.?(?=\s)|bscs|bsse|bsit|bcs|bba|b\.?\s?e\.?(?=\s)|b\.?\s?tech|be\s+(?:in\s+)?(?:computer|software|electrical))\b/i],
  ["Associate", /\b(associate degree|associate of)\b/i],
  ["Diploma", /\b(diploma|dae)\b/i],
  ["High school", /\b(intermediate|f\.?\s?sc|i\.?\s?cs|a[- ]levels?|o[- ]levels?|matric(?:ulation)?|high school|hssc|ssc)\b/i],
];
const FIELD_ALIASES = {
  "computer science": ["bscs", "bcs", "mcs", "cs"],
  "software engineering": ["bsse", "se"],
  "information technology": ["bsit", "it"],
};

export function educationOf(lines) {
  let level = null;
  let line = null;
  for (const l of lines) {
    const found = EDUCATION.find(([, re]) => re.test(l));
    if (found && (level == null || rank(found[0]) > rank(level))) {
      level = found[0];
      line = l;
    }
  }
  return { level, line };
}

const fieldMatches = (lines, fields) => {
  const text = norm(lines.join(" "));
  return fields.filter((f) => has(text, f) || (FIELD_ALIASES[f.toLowerCase()] || []).some((a) => has(text, a)));
};

// ─── scoring ─────────────────────────────────────────────────────────────────

const pct = (n, d) => (d ? Math.round((n / d) * 100) : 100);
const yearsText = (months) => {
  if (months == null) return "unknown";
  const y = Math.floor(months / 12);
  const m = months % 12;
  return [y ? `${y} year${y === 1 ? "" : "s"}` : "", m ? `${m} month${m === 1 ? "" : "s"}` : ""].filter(Boolean).join(" ") || "0 months";
};

/**
 * Score a CV against normalised JD criteria. `text` is the CV text from DAM OCR.
 * Returns { skills, experience, education, candidate, summary } in the AI scorer's shape.
 */
export function matchCv(text, criteria, { now = new Date() } = {}) {
  const sections = cvSections(text);
  const all = norm(cvLines(text).join(" "));

  // Skills: required skills carry 85% of the section, preferred 15%.
  const must = criteria?.skills?.mustHave || [];
  const nice = criteria?.skills?.niceToHave || [];
  const skillFound = (skill) => {
    if (isSentence(skill)) {
      const terms = keyTerms(skill);
      return terms.length ? terms.some((t) => skillVariants(t).some((v) => has(all, v))) : false;
    }
    return alternatives(skill).some((alt) => skillVariants(alt).some((v) => has(all, v)));
  };
  const mustMatched = must.filter(skillFound);
  const mustMissing = must.filter((s) => !mustMatched.includes(s));
  const niceMatched = nice.filter(skillFound);
  const mustPct = pct(mustMatched.length, must.length);
  const nicePct = nice.length ? pct(niceMatched.length, nice.length) : 100;
  const skillsScore = must.length ? Math.round(0.85 * mustPct + 0.15 * nicePct) : nice.length ? nicePct : 100;
  const skillParts = must.length
    ? [
        { label: "Required skills", detail: `${mustMatched.length} of ${must.length} found`, score: mustPct, weight: nice.length ? 85 : 100 },
        ...(nice.length ? [{ label: "Preferred skills", detail: `${niceMatched.length} of ${nice.length} found`, score: nicePct, weight: 15 }] : []),
      ]
    : [{ label: "Preferred skills", detail: `${niceMatched.length} of ${nice.length} found`, score: nicePct, weight: 100 }];

  // Experience: dated roles under the experience heading, or the years the CV states.
  const fromDates = sections.experience.length ? monthsFromRanges(sections.experience, now) : 0;
  const claimed = claimedMonths(text);
  const months = fromDates || claimed || null;
  const minYears = criteria?.experience?.minYears ?? null;
  const maxYears = criteria?.experience?.maxYears ?? null;
  let yearsScore;
  let yearsReason;
  if (minYears == null || minYears === 0) {
    yearsScore = 100;
    yearsReason = `About ${yearsText(months)} of experience; no minimum is set.`;
  } else if (months == null) {
    yearsScore = 25;
    yearsReason = `No dated work experience found; the role asks for ${minYears}+ years.`;
  } else {
    yearsScore = Math.min(100, Math.round((months / (minYears * 12)) * 100));
    const range = maxYears != null ? `${minYears}–${maxYears}` : `${minYears}+`;
    yearsReason =
      months >= minYears * 12
        ? `About ${yearsText(months)} of experience, meeting the ${range} years asked for${maxYears != null && months > (maxYears + 2) * 12 ? " (more senior than the range)" : ""}.`
        : `About ${yearsText(months)} of experience; the role asks for ${range} years.`;
  }
  const areas = criteria?.experience?.areas || [];
  const workText = sections.experience.length ? sections.experience.join(" ") : cvLines(text).join(" ");
  const workStems = new Set(stems(workText));
  const areaMatched = areas.filter((a) => {
    const s = stems(a);
    const hit = s.filter((x) => workStems.has(x)).length;
    return s.length && (hit >= 3 || hit / s.length >= 0.45);
  });
  const areaPct = areas.length ? pct(areaMatched.length, areas.length) : null;
  const experienceScore = areaPct == null ? yearsScore : Math.round(0.7 * yearsScore + 0.3 * areaPct);
  const wanted = minYears ? (maxYears != null ? `${minYears}–${maxYears} years asked` : `${minYears}+ years asked`) : "no minimum";
  const experienceParts = [
    { label: "Years of experience", detail: `${yearsText(months)} · ${wanted}`, score: yearsScore, weight: areaPct == null ? 100 : 70 },
    ...(areaPct == null ? [] : [{ label: "Kinds of work", detail: `${areaMatched.length} of ${areas.length} shown`, score: areaPct, weight: 30 }]),
  ];

  // Education: highest level found against the minimum, and whether the field is related.
  const eduLines = sections.education.length ? sections.education : cvLines(text);
  const edu = educationOf(eduLines);
  const minLevel = criteria?.education?.minimumLevel || null;
  const fields = criteria?.education?.fields || [];
  const fieldHits = edu.line ? fieldMatches([edu.line], fields) : fieldMatches(eduLines, fields);
  let educationScore;
  let eduReason;
  if (!minLevel || minLevel === "None") {
    educationScore = 100;
    eduReason = edu.level ? `${edu.level}; no minimum is set.` : "No minimum education is set.";
  } else if (!edu.level) {
    educationScore = 20;
    eduReason = `No degree found; the role asks for ${minLevel}.`;
  } else {
    const gap = rank(minLevel) - rank(edu.level);
    const fieldOk = !fields.length || fieldHits.length > 0;
    educationScore = gap <= 0 ? (fieldOk ? 100 : 70) : gap === 1 ? (fieldOk ? 50 : 35) : 15;
    eduReason =
      gap <= 0
        ? `${edu.level}${fieldHits.length ? ` in ${fieldHits[0]}` : ""}${fieldOk ? ", as asked for." : `; the field isn't one of ${fields.join(", ")}.`}`
        : `${edu.level}${fieldHits.length ? ` in ${fieldHits[0]}` : ""}; the role asks for ${minLevel}.`;
  }

  const fieldOkAll = !fields.length || fieldHits.length > 0;
  const educationParts = [
    {
      label: "Degree level",
      detail: `${edu.level || "None found"}${minLevel && minLevel !== "None" ? ` · ${minLevel} asked` : ""}`,
      met: !minLevel || minLevel === "None" || (edu.level != null && rank(edu.level) >= rank(minLevel)),
    },
    ...(fields.length
      ? [{ label: "Field of study", detail: fieldHits[0] || "Not a listed field", met: fieldOkAll && edu.level != null }]
      : []),
  ];

  const name = sections.head.find((l) => /^[A-Z][a-zA-Z'.-]+(?:\s+[A-Z][a-zA-Z'.-]+){1,3}$/.test(l) && !/profile|resume|curriculum|developer|engineer/i.test(l)) || null;

  return {
    skills: {
      score: skillsScore,
      parts: skillParts,
      matched: [...mustMatched, ...niceMatched.map((s) => `Preferred: ${s}`)],
      missing: mustMissing,
      reason: must.length
        ? `Has ${mustMatched.length} of ${must.length} required skills${nice.length ? ` and ${niceMatched.length} of ${nice.length} preferred` : ""}.`
        : `${niceMatched.length} of ${nice.length} preferred skills.`,
    },
    experience: {
      score: experienceScore,
      parts: experienceParts,
      matched: areaMatched,
      missing: areas.filter((a) => !areaMatched.includes(a)),
      reason: `${yearsReason}${areas.length ? ` Shows ${areaMatched.length} of ${areas.length} kinds of work asked for.` : ""}`,
    },
    education: {
      score: educationScore,
      parts: educationParts,
      matched: edu.level ? [`${edu.level}${fieldHits.length ? ` in ${fieldHits[0]}` : ""}`] : [],
      missing: edu.level && rank(edu.level) >= rank(minLevel || "None") ? (fields.length && !fieldHits.length ? fields : []) : minLevel ? [minLevel] : [],
      reason: eduReason,
    },
    candidate: {
      name,
      totalYears: months == null ? null : Math.round(months / 12),
      highestEducation: edu.level,
      educationField: fieldHits[0] || null,
    },
    summary: `${mustMatched.length}/${must.length} required skills · ${yearsText(months)} experience · ${edu.level || "no degree found"}${fieldHits.length ? ` in ${fieldHits[0]}` : ""}.`,
  };
}
