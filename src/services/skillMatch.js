// HR-REC-AISKILL — AI skill matching. The AI rates every skill the job asks
// for against the CV: shown as is ("exact"), covered by a related skill the
// candidate has ("related", e.g. Express.js for "Node.js backend"), or not
// shown ("missing"). The skills score is then worked out from those ratings
// by a fixed rule, so the same ratings always give the same score and HR can
// see why: must-haves carry 80% of the score, nice-to-haves 20%.

export const MATCHES = ["exact", "related", "missing"];
export const MUST_SHARE = 80;
// A related skill never counts as much as the skill itself.
export const RELATED_CAP = 80;

const text = (v, max) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};
const key = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

/** The extra the CV prompt asks for: one rating per required skill. */
export function skillRatingPrompt(criteria) {
  const must = criteria?.skills?.mustHave || [];
  const nice = criteria?.skills?.niceToHave || [];
  if (!must.length && !nice.length) return "";
  return `
SKILL RATINGS: rate EVERY skill below against the CV, using the exact skill text as "skill".
- "exact": the CV shows this skill (or an obvious spelling of it, e.g. "NodeJS" for "Node.js").
- "related": the CV does not name it, but shows a closely related skill or tool that covers most of it (e.g. "Express.js" for "Node.js backend", "MySQL" for "SQL databases", "Vue" for "a modern JS framework"). Put that skill in "via".
- "missing": nothing in the CV covers it. Before choosing "missing", look for an alternative from the same family: another web framework (Fastify or NestJS for Express.js), another ORM (TypeORM, Sequelize or Drizzle for Prisma), another test runner (Mocha, Vitest for Jest), another SQL database, another cloud. Such an alternative is "related".
"strength" (0-100) is how well the CV covers the skill. Use the whole range and do not give every skill the same number:
  95-100 used in several recent jobs or for 3+ years, with concrete work described;
  80-90 used in a recent job with some detail;
  60-75 listed in a skills section, or used only briefly or long ago;
  40-60 related skill that transfers with some learning (e.g. Fastify for Express.js: 70; Sequelize for Prisma: 65).
"evidence" quotes or paraphrases where the CV shows it (max 15 words), or null.
Must-have: ${JSON.stringify(must)}
Nice-to-have: ${JSON.stringify(nice)}`;
}

export const SKILL_RATINGS_SHAPE = `"skillRatings": [{ "skill": "the required skill text", "match": "exact|related|missing", "strength": 0, "via": "candidate skill that covers it or null", "evidence": "where the CV shows it or null" }],`;

/**
 * One rating per required skill, in the job's order. Skills the AI left out
 * count as missing; a "missing" skill has no strength; "related" is capped.
 */
export function normaliseRatings(raw, criteria) {
  const given = new Map();
  for (const r of Array.isArray(raw) ? raw : []) {
    const k = key(r?.skill);
    if (k && !given.has(k)) given.set(k, r);
  }
  const rate = (skill, required) => {
    const r = given.get(key(skill)) || {};
    const match = MATCHES.includes(r.match) ? r.match : "missing";
    let strength = Math.round(Number(r.strength));
    if (!Number.isFinite(strength)) strength = match === "exact" ? 70 : match === "related" ? 50 : 0;
    strength = Math.max(0, Math.min(100, strength));
    if (match === "missing") strength = 0;
    if (match === "related") strength = Math.min(strength, RELATED_CAP);
    return {
      skill,
      required,
      match,
      strength,
      via: match === "related" ? text(r.via, 80) : null,
      evidence: match === "missing" ? null : text(r.evidence, 160),
    };
  };
  return [
    ...(criteria?.skills?.mustHave || []).map((s) => rate(s, "must")),
    ...(criteria?.skills?.niceToHave || []).map((s) => rate(s, "nice")),
  ];
}

const average = (list) => (list.length ? list.reduce((sum, r) => sum + r.strength, 0) / list.length : null);

/** The skills section worked out from the ratings: score, the parts it is made of, matched and missing. */
export function skillsSection(ratings) {
  const must = ratings.filter((r) => r.required === "must");
  const nice = ratings.filter((r) => r.required === "nice");
  const mustAvg = average(must);
  const niceAvg = average(nice);
  let score;
  if (mustAvg == null && niceAvg == null) score = 100;
  else if (niceAvg == null) score = mustAvg;
  else if (mustAvg == null) score = niceAvg;
  else score = (mustAvg * MUST_SHARE + niceAvg * (100 - MUST_SHARE)) / 100;
  score = Math.round(score);

  const label = (r) => (r.match === "related" && r.via ? `${r.skill} (via ${r.via})` : r.skill);
  const count = (list, m) => list.filter((r) => r.match === m).length;
  const parts = [];
  if (must.length) {
    parts.push({
      label: "Must-have skills",
      detail: `${count(must, "exact")} shown, ${count(must, "related")} covered by a related skill, ${count(must, "missing")} missing`,
      score: Math.round(mustAvg),
      weight: nice.length ? MUST_SHARE : 100,
      met: null,
    });
  }
  if (nice.length) {
    parts.push({
      label: "Nice-to-have skills",
      detail: `${count(nice, "exact")} shown, ${count(nice, "related")} related, ${count(nice, "missing")} missing`,
      score: Math.round(niceAvg),
      weight: must.length ? 100 - MUST_SHARE : 100,
      met: null,
    });
  }
  const missingMust = must.filter((r) => r.match === "missing");
  return {
    score,
    matched: ratings.filter((r) => r.match !== "missing").map(label),
    missing: missingMust.map((r) => r.skill),
    reason: !ratings.length
      ? "The job lists no skills."
      : missingMust.length
        ? `Missing ${missingMust.length} of ${must.length} must-have skill${must.length === 1 ? "" : "s"}.`
        : must.length
          ? `Covers all ${must.length} must-have skill${must.length === 1 ? "" : "s"}${count(must, "related") ? `, ${count(must, "related")} through related skills` : ""}.`
          : "Rated on the nice-to-have skills.",
    parts,
    ratings,
  };
}
