// src/services/cvProfile.js — HR-REC-CANDB: what the AI reads from a CV.
//
// The prompt asks for a full ATS profile (contact details, current title,
// summary, years of experience, work history, education, skills and
// competencies rated 0-100, certifications, languages, links) and
// `normaliseCvProfile` turns whatever the model returns into one fixed shape,
// so nothing the model invents (wrong types, extra keys, huge lists) reaches
// the database. Pure: no I/O, so it is unit-tested directly.

export const EDUCATION_LEVELS = ["High school", "Diploma", "Associate", "Bachelor's", "Master's", "Doctorate"];
const LEVELS = ["Beginner", "Intermediate", "Advanced", "Expert"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const text = (v, max = 200) => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

const list = (v, max) => (Array.isArray(v) ? v : []).slice(0, max);

const uniqueBy = (items, key) => {
  const seen = new Set();
  return items.filter((item) => {
    const k = key(item).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

const score = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
};

export const levelFor = (level, value) => {
  const hit = typeof level === "string" && LEVELS.find((l) => l.toLowerCase() === level.trim().toLowerCase());
  if (hit) return hit;
  if (value == null) return null;
  if (value >= 85) return "Expert";
  if (value >= 65) return "Advanced";
  if (value >= 40) return "Intermediate";
  return "Beginner";
};

// "2021", "2021-06", "Jun 2021", "present" → "2021", "2021-06", "2021-06", "Present".
export const cvDate = (v) => {
  const s = text(v, 40);
  if (!s) return null;
  if (/^(present|current|now|ongoing|till date|to date)$/i.test(s)) return "Present";
  if (/^\d{4}(-\d{2})?$/.test(s)) return s;
  const m = s.match(/^([a-z]{3,9})\.?\s+(\d{4})$/i);
  if (m) {
    const month = new Date(`${m[1]} 1, 2000`).getMonth();
    if (Number.isFinite(month)) return `${m[2]}-${String(month + 1).padStart(2, "0")}`;
  }
  const y = s.match(/\b(19|20)\d{2}\b/);
  return y ? y[0] : null;
};

const educationLevel = (v) => {
  const s = String(v || "").toLowerCase();
  if (!s) return null;
  const exact = EDUCATION_LEVELS.find((l) => l.toLowerCase() === s);
  if (exact) return exact;
  if (/ph\.?d|doctor/.test(s)) return "Doctorate";
  if (/master|m\.?sc|mba|m\.?s\b|m\.?phil|m\.?eng|ms\b/.test(s)) return "Master's";
  if (/bachelor|b\.?sc|b\.?s\b|b\.?e\b|b\.?tech|bba|b\.?com|bs\b/.test(s)) return "Bachelor's";
  if (/associate/.test(s)) return "Associate";
  if (/diploma|dae/.test(s)) return "Diploma";
  if (/high school|intermediate|matric|hssc|ssc|a.?level|o.?level|secondary/.test(s)) return "High school";
  return null;
};

const rank = (level) => EDUCATION_LEVELS.indexOf(level);

const skillItem = (raw, category) => {
  const name = text(typeof raw === "string" ? raw : raw?.name || raw?.skill, 80);
  if (!name) return null;
  const value = score(raw?.score);
  return { name, category, score: value, level: levelFor(raw?.level, value) };
};

/** Turns the model's answer into the stored profile shape. */
export function normaliseCvProfile(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const contact = p.contact && typeof p.contact === "object" ? p.contact : {};

  const education = list(p.education, 10)
    .map((e) => {
      const degree = text(e?.degree || e?.qualification, 160);
      const institution = text(e?.institution || e?.school || e?.university, 160);
      if (!degree && !institution) return null;
      return {
        degree,
        field: text(e?.field || e?.major, 120),
        institution,
        level: educationLevel(e?.level) || educationLevel(degree),
        startDate: cvDate(e?.startDate),
        endDate: cvDate(e?.endDate || e?.year),
        grade: text(e?.grade || e?.gpa, 40),
      };
    })
    .filter(Boolean);

  const experience = list(p.experience, 15)
    .map((x) => {
      const title = text(x?.title || x?.role || x?.position, 120);
      const company = text(x?.company || x?.employer || x?.organisation || x?.organization, 120);
      if (!title && !company) return null;
      return {
        title,
        company,
        location: text(x?.location, 120),
        startDate: cvDate(x?.startDate),
        endDate: cvDate(x?.endDate),
        summary: text(x?.summary || x?.description, 400),
      };
    })
    .filter(Boolean);

  const skills = uniqueBy(list(p.skills, 40).map((s) => skillItem(s, "skill")).filter(Boolean), (s) => s.name);
  const competencies = uniqueBy(
    list(p.competencies, 20).map((s) => skillItem(s, "competency")).filter(Boolean),
    (s) => s.name,
  ).filter((c) => !skills.some((s) => s.name.toLowerCase() === c.name.toLowerCase()));

  const certifications = uniqueBy(
    list(p.certifications, 20)
      .map((c) => {
        const name = text(typeof c === "string" ? c : c?.name || c?.title, 160);
        if (!name) return null;
        return { name, issuer: text(c?.issuer || c?.issuedBy, 120), date: cvDate(c?.issuedDate || c?.date) };
      })
      .filter(Boolean),
    (c) => c.name,
  );

  const languages = uniqueBy(
    list(p.languages, 10)
      .map((l) => {
        const name = text(typeof l === "string" ? l : l?.name || l?.language, 40);
        return name ? { name, proficiency: text(l?.proficiency || l?.level, 40) } : null;
      })
      .filter(Boolean),
    (l) => l.name,
  );

  const links = uniqueBy(
    list(p.links, 6)
      .map((l) => text(typeof l === "string" ? l : l?.url, 300))
      .filter((u) => u && /^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(u)),
    (u) => u,
  );

  const years = Number(p.totalExperienceYears ?? p.experienceYears);
  const email = text(contact.email, 160)?.toLowerCase() || null;
  const highest = education.reduce((best, e) => (rank(e.level) > rank(best) ? e.level : best), null);

  return {
    contact: {
      firstName: text(contact.firstName, 80),
      lastName: text(contact.lastName, 80),
      email: email && EMAIL.test(email) ? email : null,
      phone: text(contact.phone, 40),
      location: text(contact.location, 120),
    },
    headline: text(p.currentTitle || p.headline, 120) || experience[0]?.title || null,
    summary: text(p.summary, 800),
    experienceYears: Number.isFinite(years) && years >= 0 && years <= 70 ? Math.round(years * 10) / 10 : null,
    highestEducation: highest,
    education,
    experience,
    skills,
    competencies,
    certifications,
    languages,
    links,
  };
}

/** Lower-cased words HR can search on: skills, qualifications, titles, companies. */
export function searchTextOf(profile) {
  const parts = [
    profile.headline,
    profile.highestEducation,
    ...profile.skills.map((s) => s.name),
    ...profile.competencies.map((s) => s.name),
    ...profile.certifications.map((c) => c.name),
    ...profile.education.flatMap((e) => [e.degree, e.field, e.institution]),
    ...profile.experience.flatMap((x) => [x.title, x.company]),
    ...profile.languages.map((l) => l.name),
  ];
  return [...new Set(parts.filter(Boolean).map((s) => s.toLowerCase()))].join(" | ").slice(0, 8000);
}

export const cvProfilePrompt = (cvText, maxChars) => `You are an expert technical recruiter building an applicant-tracking profile. Read the CV below and return ONLY a JSON object with this exact shape:
{
  "contact": { "firstName": "string|null", "lastName": "string|null", "email": "string|null", "phone": "string|null", "location": "city, country|null" },
  "currentTitle": "the candidate's current or most recent job title|null",
  "summary": "2-3 sentence neutral summary of the candidate's profile",
  "totalExperienceYears": number|null,
  "experience": [ { "title": "string", "company": "string", "location": "string|null", "startDate": "YYYY-MM|YYYY|null", "endDate": "YYYY-MM|YYYY|Present|null", "summary": "one sentence|null" } ],
  "education": [ { "degree": "string", "field": "string|null", "institution": "string", "level": "High school|Diploma|Associate|Bachelor's|Master's|Doctorate", "startDate": "YYYY|null", "endDate": "YYYY|null", "grade": "string|null" } ],
  "skills": [ { "name": "string", "score": 0, "level": "Beginner|Intermediate|Advanced|Expert" } ],
  "competencies": [ { "name": "string", "score": 0, "level": "Beginner|Intermediate|Advanced|Expert" } ],
  "certifications": [ { "name": "string", "issuer": "string|null", "issuedDate": "YYYY-MM|YYYY|null" } ],
  "languages": [ { "name": "string", "proficiency": "string|null" } ],
  "links": [ "LinkedIn, GitHub or portfolio URLs" ]
}
Rules:
- "skills" are concrete technical skills, tools and languages; "competencies" are soft or leadership skills. Rate each 0-100 from the evidence in the CV, conservatively.
- "totalExperienceYears" is professional experience only (not education), counting overlapping jobs once.
- List experience newest first. Degrees go in "education", not "certifications".
- Use only what the CV says; use null when something is not there. Do not invent anything.

CV:
"""
${String(cvText || "").slice(0, maxChars)}
"""`;
