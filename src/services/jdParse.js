// src/services/jdParse.js
//
// HR-REC-JD — turns the text of an uploaded JD document into the company JD
// template (see jdDocument.js) so HR can see and edit every field.
//
// Text comes from DAM's OCR (Media.OCRText). With an AI key configured the AI
// organises it; otherwise (and whenever the AI fails) these rules read the
// template's own headings, tables and bullet lists. The rules cope with OCR text
// that has lost its line breaks (DAM joins a PDF page into one line).

const SECTIONS = [
  // About the company (optional, usually first). "company overview" outranks "overview".
  ["aboutUs", ["about us", "about the company", "about our company", "who we are", "company overview", "company profile"]],
  ["overview", ["job overview", "about the role", "role overview", "role summary", "job summary", "position summary", "job purpose"]],
  ["responsibilities", ["key responsibilities", "main responsibilities", "job responsibilities", "duties and responsibilities", "roles and responsibilities", "what you will do", "what you'll do", "what you’ll do"]],
  ["technicalSkills", ["required technical skills", "technical skills", "required skills", "technical requirements", "skills required", "must have skills", "must-have skills"]],
  ["preferredSkills", ["preferred skills", "nice to have", "nice-to-have", "good to have", "preferred qualifications", "bonus skills"]],
  ["qualifications", ["qualifications", "education and experience", "education & experience", "requirements"]],
  ["softSkills", ["soft skills", "personal attributes", "personal skills", "behavioural competencies", "behavioral competencies"]],
  ["kpis", ["key performance indicators (kpis)", "key performance indicators", "kpis"]],
  ["details", ["job details", "position details", "job information"]],
  ["offer", ["what we offer", "benefits", "perks and benefits", "we offer"]],
];

// Words that are only a heading when they start a line ("Responsibilities:").
const LINE_ONLY = [
  ["overview", ["overview", "summary"]],
  ["responsibilities", ["responsibilities", "duties"]],
  ["offer", ["perks"]],
];

const DETAIL_KEYS = [
  ["title", ["job title", "position title"]],
  ["company", ["company", "organisation", "organization"]],
  ["department", ["department"]],
  ["employmentType", ["employment type", "job type", "contract type"]],
  ["experienceLevel", ["experience level", "seniority level", "seniority"]],
  ["location", ["work location", "job location", "location"]],
  ["reportingTo", ["reporting to", "reports to", "reporting line"]],
];

const EDUCATION = [
  ["Doctorate", /\b(ph\.?\s?d|doctorate|doctoral)\b/i],
  ["Master's", /\b(master'?s?|m\.?s\.?c?|mba|m\.?phil)\b/i],
  ["Bachelor's", /\b(bachelor'?s?|b\.?s\.?c?|b\.?e\.?|b\.?tech|undergraduate degree)\b/i],
  ["Associate", /\bassociate(?:'s)? degree\b/i],
  ["Diploma", /\bdiploma\b/i],
  ["High school", /\b(high school|intermediate|matric|a-levels?)\b/i],
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const clean = (s) =>
  String(s ?? "")
    .replace(/\*\*|__|`/g, "")
    .replace(/[ \t]+/g, " ")
    // "TruSoft Technologies ." — the PDF text puts a space where bold text ends.
    .replace(/ +([.,;:!?])(?=\s|$)/g, "$1")
    .trim();

// A page number in a running header or footer: "2 / 2", "Page 2 of 3".
const PAGE_MARK = /(?:\bpage\s+)?\b\d{1,3}\s*(?:\/|of)\s*\d{1,3}\b/i;

/**
 * DAM's PDF text (pdfjs, like erp-media-backend utils/ocr.js) puts each page on
 * one line and pages one blank line apart. Within a page two spaces end a line
 * and three or more separate table cells.
 */
function looksLikePdfText(text) {
  const lines = text.split("\n").filter((l) => l.trim());
  const doubles = (text.match(/\S {2}\S/g) || []).length;
  return lines.length > 0 && doubles >= lines.length * 3 && text.length / lines.length > 300;
}

/** Drops the header/footer each page repeats (same opening words, ending in a page number). */
function stripRunningHeaders(pages) {
  const firstWords = (t) => t.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase();
  const head = firstWords(pages[0] || "");
  return pages.map((page, i) => {
    const mark = page.slice(0, 400).match(PAGE_MARK);
    if (!mark) return page;
    const repeated = pages.length > 1 && pages.some((other, j) => j !== i && firstWords(other) === firstWords(page));
    if (i > 0 && !repeated && firstWords(page) !== head) return page;
    return page.slice(mark.index + mark[0].length);
  });
}

/** Every heading in the text, in order, as { key, start, end }. */
function findHeadings(text) {
  const hits = [];
  for (const [key, names] of SECTIONS) {
    for (const name of names) {
      // A heading: the phrase, an optional colon, then no lowercase word glued on
      // ("Requirements gathering" in a sentence is not a heading).
      const re = new RegExp(`(^|[\\n.:!?#*|]\\s*|\\s{2,}|\\s)${esc(name)}\\s*:?(?=\\s|$)`, "gi");
      let m;
      while ((m = re.exec(text))) {
        const start = m.index + m[1].length;
        const after = text.slice(re.lastIndex).trimStart();
        const lineStart = m[1] === "" || /\n|#/.test(m[1]);
        const capitalised = /^[A-Z]/.test(text.slice(start));
        // Mid-sentence lowercase mentions ("strong qualifications in…") are not headings.
        if (!lineStart && !capitalised) continue;
        if (!lineStart && /^[a-z]/.test(after) && !/^(and|or)\b/.test(after) && name !== "requirements") continue;
        if (name === "requirements" && !lineStart) continue;
        hits.push({ key, start, end: re.lastIndex, len: name.length });
      }
    }
  }
  for (const [key, names] of LINE_ONLY) {
    for (const name of names) {
      const re = new RegExp(`(^|\\n)\\s*#*\\s*\\**${esc(name)}\\**\\s*:?\\s*(?=\\n|$)`, "gi");
      let m;
      while ((m = re.exec(text))) hits.push({ key, start: m.index + m[1].length, end: re.lastIndex, len: name.length });
    }
  }
  // Longest match wins where two overlap; one hit per section (the first).
  hits.sort((a, b) => a.start - b.start || b.len - a.len);
  const out = [];
  const seen = new Set();
  for (const h of hits) {
    const last = out[out.length - 1];
    if (last && h.start < last.end) continue;
    if (seen.has(h.key)) continue;
    seen.add(h.key);
    out.push(h);
  }
  return out;
}

const BULLET = /(?:^|\s)[•●▪◦‣∙·*–—-]\s+|(?:^|\s)\d{1,2}[.)]\s+(?=[A-Z])/;

/** Bullet points from a section: lines, bullet characters, or sentences. */
export function splitItems(body) {
  const text = String(body || "").replace(/\|/g, "\n");
  let parts = text.split(/\n+/).map(clean).filter(Boolean);
  if (parts.length <= 1 && BULLET.test(` ${text}`)) {
    parts = ` ${text}`.split(/\s[•●▪◦‣∙·*–—-]\s+|\s\d{1,2}[.)]\s+(?=[A-Z])/).map(clean).filter(Boolean);
  } else {
    parts = parts.map((p) => p.replace(/^(?:[•●▪◦‣∙·*–—-]|\d{1,2}[.)])\s+/, "").trim());
  }
  if (parts.length <= 1 && parts[0] && parts[0].length > 160) {
    parts = parts[0].split(/(?<=[.!?])\s+(?=[A-Z])/).map(clean);
  }
  return parts.filter((p) => p.length > 1 && !/^[-|:\s]+$/.test(p)).map((p) => p.slice(0, 300));
}

// Table headers that the OCR flattens into the text.
const TABLE_HEADERS = /\b(technology|skill|skills|tool)\s*[|\t ]\s*(requirements?|level|proficiency|details?)\b|\bcategory\s*[|\t ]\s*details\b/gi;
const LEVEL_WORDS =
  /(strong proficiency|strong understanding|strong knowledge|working knowledge|good knowledge|basic knowledge|hands-on experience|proficiency|proficient|familiarity|experience with|experience in|understanding|integration and|component-based|modern web|responsive|version control|design interpretation|debugging|package and|mobile-first|expert|advanced|intermediate|basic)/i;

const LOWER = /^[a-z][a-z'’-]*[,.;]?$/;
const JOINER = /^(?:&|\/|\+|\(.*|.*\))$/;

/**
 * A table the OCR flattened into one line: "HTML5 & CSS3 Strong proficiency
 * JavaScript (ES6+) Strong proficiency …". A requirement starts at a capitalised
 * word followed by lowercase words; the words before it are the technology.
 */
export function splitFlatTable(line) {
  const words = clean(line).split(" ").filter(Boolean);
  const rows = [];
  let skill = [];
  let req = [];
  const close = () => {
    if (skill.length) rows.push({ skill: skill.join(" "), requirement: req.join(" ").replace(/[.;,]$/, "") || null });
    skill = [];
    req = [];
  };
  words.forEach((w, i) => {
    const next = words[i + 1] || "";
    if (req.length) {
      // A lowercase word before "/" or "&" starts the next technology ("npm / pnpm").
      if (LOWER.test(w) && !JOINER.test(next)) return void req.push(w);
      close();
      return void skill.push(w);
    }
    if (skill.length && /^[A-Z]/.test(w) && LOWER.test(next) && !JOINER.test(w)) return void req.push(w);
    skill.push(w);
  });
  close();
  return rows;
}

/** Required Technical Skills: table rows ("Skill | Requirement"), "Skill: requirement", or plain skills. */
export function parseSkills(body) {
  const text = String(body || "").replace(TABLE_HEADERS, "\n");
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  const piped = lines.filter((l) => l.includes("|") && !/^\|?\s*:?-{2,}/.test(l));
  if (piped.length) {
    for (const l of piped) {
      const cells = l.split("|").map(clean).filter(Boolean);
      if (cells.length >= 1 && !/^-+$/.test(cells[0])) rows.push({ skill: cells[0], requirement: cells[1] || null });
    }
    return rows;
  }
  // One long line with no bullets and no separators: a flattened table.
  if (lines.length === 1 && lines[0].length > 80 && !BULLET.test(` ${lines[0]}`) && !/[:\t]|\s-\s/.test(lines[0])) {
    const flat = splitFlatTable(lines[0]);
    if (flat.length > 1) return flat.filter((r) => r.skill.length <= 120);
  }
  const items = lines.length > 1 ? lines : splitItems(text);
  for (const item of items) {
    const tab = item.split(/\t+|\s{3,}/).filter((c) => c.trim());
    const sep = clean(item).match(/^(.{1,60}?)\s*(?::|—|–|\s-\s)\s*(.+)$/);
    if (tab.length > 1) rows.push({ skill: clean(tab[0]), requirement: clean(tab.slice(1).join(" ")) || null });
    else if (sep) rows.push({ skill: clean(sep[1]), requirement: clean(sep[2]) });
    else {
      // "React.js Component-based application development": split at the first level word.
      const lvl = item.match(LEVEL_WORDS);
      if (lvl && lvl.index > 1)
        rows.push({ skill: clean(item.slice(0, lvl.index)), requirement: clean(item.slice(lvl.index)) });
      else rows.push({ skill: clean(item), requirement: null });
    }
  }
  return rows.filter((r) => r.skill && r.skill.length <= 120);
}

/** Job Details: "Key: value" pairs, from a table, lines or one flattened line. */
export function parseDetails(body) {
  const text = clean(String(body || "").replace(TABLE_HEADERS, " ").replace(/[|\n]+/g, "  "));
  const names = DETAIL_KEYS.flatMap(([key, labels]) => labels.map((label) => ({ key, label })))
    .sort((a, b) => b.label.length - a.label.length);
  const hits = [];
  for (const { key, label } of names) {
    const re = new RegExp(`\\b${esc(label)}\\b\\s*:?`, "gi");
    let m;
    while ((m = re.exec(text))) {
      if (hits.some((h) => m.index < h.end && re.lastIndex > h.start)) continue;
      hits.push({ key, start: m.index, end: re.lastIndex });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const out = {};
  hits.forEach((h, i) => {
    if (out[h.key]) return;
    const value = clean(text.slice(h.end, hits[i + 1]?.start ?? text.length)).replace(/^[:\-–\s]+|[\s.;,]+$/g, "");
    if (value) out[h.key] = value.slice(0, 160);
  });
  return out;
}

/** Years of experience: "1–3 years", "3+ years", "at least 2 years". */
export function parseYears(text) {
  const range = String(text).match(/(\d{1,2})\s*(?:–|—|-|to)\s*(\d{1,2})\s*\+?\s*(?:years?|yrs)/i);
  if (range) return { minYears: Number(range[1]), maxYears: Number(range[2]) };
  const min = String(text).match(/(?:at least|minimum(?: of)?|over)?\s*(\d{1,2})\s*\+?\s*(?:years?|yrs)/i);
  return min ? { minYears: Number(min[1]), maxYears: null } : { minYears: null, maxYears: null };
}

/** Education: the minimum level and fields of study ("in Computer Science, IT, or a related field"). */
export function parseEducation(text) {
  const t = String(text);
  const level = EDUCATION.find(([, re]) => re.test(t))?.[0] ?? null;
  let fields = [];
  const m = t.match(/\b(?:degree|bachelor'?s?|master'?s?|diploma|bs|ms)\b[^.]*?\bin\s+([^.;]+?)(?:,?\s+or\s+(?:a\s+)?(?:related|equivalent|similar)|[.;]|$)/i);
  if (m) {
    fields = m[1]
      .split(/,|\bor\b|\band\b|\//)
      .map((f) => clean(f).replace(/^(?:a|an|the)\s+/i, ""))
      .filter((f) => f && f.length <= 60 && !/related|equivalent|field/i.test(f));
  }
  return { level, fields: [...new Set(fields)].slice(0, 10) };
}

/** The rule-based parse: text → the template's fields. */
export function parseJdText(raw) {
  let text = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    // Markdown / Word emphasis and heading markers.
    .replace(/\*\*|__/g, "")
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, "")
    .trim();
  if (looksLikePdfText(text)) {
    const pages = stripRunningHeaders(text.split(/\n{2,}/));
    // Two spaces end a line; three or more (table cells) stay for the table readers.
    text = pages
      .join("\n")
      .replace(/(?<! ) {2}(?! )/g, "\n")
      .trim();
  }
  const heads = findHeadings(text);
  const body = {};
  heads.forEach((h, i) => {
    body[h.key] = text.slice(h.end, heads[i + 1]?.start ?? text.length).trim();
  });
  const preamble = text.slice(0, heads[0]?.start ?? text.length).trim();

  let overview = clean((body.overview || "").replace(/\n+/g, " "));
  if (!overview) {
    // No overview heading: the opening paragraph, without a "Job Description – X" title.
    overview = clean(preamble.replace(/^#*\s*\**\s*job description\s*[–—:-]?[^\n]*\n?/i, "").replace(/\n+/g, " "));
    if (!heads.length) overview = overview.slice(0, 1500);
  }

  const qualText = body.qualifications || "";
  const years = parseYears(qualText || text);
  const education = parseEducation(qualText || text);
  const qualItems = splitItems(qualText).filter(
    (q) => !EDUCATION.some(([, re]) => re.test(q)) && !/\d+\s*\+?\s*(?:–|-|to)?\s*\d*\s*years?/i.test(q),
  );
  const details = parseDetails(body.details || "");

  return {
    // A "Job Description – X" title line after the company text is not part of it.
    aboutUs:
      clean(
        (body.aboutUs || "")
          .replace(/^\s*#*\s*\**\s*job description\s*[–—:-][^\n]*$/gim, "")
          .replace(/\n+/g, " "),
      ).slice(0, 3000) || null,
    overview: overview.slice(0, 3000) || null,
    responsibilities: splitItems(body.responsibilities),
    technicalSkills: parseSkills(body.technicalSkills),
    preferredSkills: splitItems(body.preferredSkills),
    qualifications: {
      educationLevel: education.level,
      educationFields: education.fields,
      minYears: years.minYears,
      maxYears: years.maxYears,
      items: qualItems,
    },
    softSkills: splitItems(body.softSkills),
    kpis: splitItems(body.kpis),
    details: {
      employmentType: details.employmentType ?? null,
      experienceLevel: details.experienceLevel ?? null,
      location: details.location ?? null,
      reportingTo: details.reportingTo ?? null,
      company: details.company ?? null,
      department: details.department ?? null,
    },
    offer: splitItems(body.offer).filter((o) => !/^note\b/i.test(o)),
    // For the response: how much of the template the rules found.
    _title: details.title ?? null,
    _sections: heads.map((h) => h.key),
  };
}

/** The AI prompt that organises any JD into the template. */
export const jdTemplatePrompt = (text, educationLevels) => `You are an experienced HR recruiter. Organise this JOB DESCRIPTION into the company's JD template.

Return ONLY a JSON object with exactly this shape:
{
  "aboutUs": "the About Us / company introduction paragraph(s), word for word; null if the JD has none",
  "overview": "the job overview paragraph(s): what the role is and what the person will do",
  "responsibilities": ["each key responsibility as one sentence"],
  "technicalSkills": [{ "skill": "short standard name, e.g. React.js", "requirement": "the expected level or use, e.g. Strong proficiency" }],
  "preferredSkills": ["each preferred / nice-to-have skill as one short sentence"],
  "qualifications": {
    "educationLevel": one of ${JSON.stringify(educationLevels)} or null if not stated,
    "educationFields": ["fields of study, e.g. Computer Science"],
    "minYears": minimum years of relevant experience as a number, or null,
    "maxYears": maximum years if a range is given, else null,
    "items": ["other qualifications, e.g. A portfolio or GitHub profile"]
  },
  "softSkills": ["each soft skill as one short sentence"],
  "kpis": ["each key performance indicator"],
  "details": { "employmentType": "e.g. Full-time or null", "experienceLevel": "e.g. Junior to Mid-Level or null", "location": "city, country or null", "reportingTo": "role the person reports to or null", "company": "company name or null", "department": "department or null" },
  "offer": ["each thing the company offers"]
}
Keep the JD's own wording. Do not invent anything the JD does not say; use [] or null for missing parts. Put required technical skills in "technicalSkills" and only clearly optional ones in "preferredSkills". Ignore notes addressed to the person who wrote the JD.

JOB DESCRIPTION:
"""
${text}
"""`;
