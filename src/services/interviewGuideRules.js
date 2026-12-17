/**
 * HR-REC-GUIDE B12/B13 — pure rules for the interview scorecard (Form F6,
 * guide 9.1 and 9.4) and the questions chosen per round (Form F5, guide 7).
 * No database access.
 */

const fail = (message, status = 400, code, details) =>
  Object.assign(new Error(message), { status, ...(code ? { code } : {}), ...(details ? { details } : {}) });
const txt = (v, max) => String(v ?? "").trim().slice(0, max);

/** The requisition's F1 must-haves, as the interviewer sees them. */
export const mustHavesOf = (roleScorecard) =>
  (Array.isArray(roleScorecard?.mustHaves) ? roleScorecard.mustHaves : [])
    .map((m) => ({ text: txt(m?.text, 200), howChecked: txt(m?.howChecked, 300), round: txt(m?.round, 80) }))
    .filter((m) => m.text)
    .map((m, index) => ({ index, ...m }));

// ── Form F6 ──────────────────────────────────────────────────────────────────

// Guide 9.4: each interviewer chooses a side. Only the panel can choose Hold.
// REJECTED is the ERP's existing value for "No hire".
export const GUIDE_RECOMMENDATIONS = Object.freeze(["STRONG_HIRE", "HIRE", "REJECTED", "STRONG_NO_HIRE"]);
export const EVIDENCE_REQUIRED_FOR = Object.freeze([1, 2, 5]);
export const MUST_HAVE_STATUSES = Object.freeze(["SHOWN", "NOT_SHOWN", "NOT_MINE"]);
export const CONFLICT_CHOICES = Object.freeze(["NONE", "DECLARED"]);

export const DECLARATIONS = Object.freeze([
  { key: "scoredFirst", label: "I scored before discussing this candidate" },
  { key: "jobRelatedOnly", label: "I recorded only job-related evidence" },
]);

/**
 * Check a Form F6 submission and return what is stored. Throws one 400 that
 * lists everything missing, so the interviewer fixes it in one pass.
 */
export function cleanF6({ mustHaves, criteria, scores, recommendation, guide }) {
  const g = guide && typeof guide === "object" ? guide : {};
  if (recommendation === "HOLD")
    throw fail("Only the panel can choose Hold. Choose Strong hire, Hire, No hire or Strong no hire.", 400, "HR-REC-F6-NO-HOLD");

  const missing = [];
  const evidence = {};
  for (const c of criteria) {
    const note = txt(g.evidence?.[c.key], 1500);
    if (note) evidence[c.key] = note;
    const v = scores[c.key];
    if (EVIDENCE_REQUIRED_FOR.includes(v) && note.length < 5) missing.push(`Evidence for ${c.label} (scored ${v})`);
  }

  const given = Array.isArray(g.mustHaves) ? g.mustHaves : [];
  const checks = mustHaves.map((m) => {
    const row = given.find((x) => Number(x?.index) === m.index) || {};
    const status = MUST_HAVE_STATUSES.includes(row.status) ? row.status : null;
    const note = txt(row.evidence, 1500);
    if (!status) missing.push(`Shown, not shown or not mine for "${m.text}"`);
    else if (status !== "NOT_MINE" && note.length < 5) missing.push(`Evidence for "${m.text}"`);
    return { index: m.index, text: m.text, status, evidence: note || null };
  });

  const strongest = txt(g.strongest, 1500);
  const concern = txt(g.concern, 1500);
  if (strongest.length < 5) missing.push("Strongest evidence for hiring");
  if (concern.length < 5) missing.push("Main concern, and what would resolve it");

  const d = g.declarations && typeof g.declarations === "object" ? g.declarations : {};
  for (const x of DECLARATIONS) if (d[x.key] !== true) missing.push(x.label);
  const conflict = CONFLICT_CHOICES.includes(d.conflict) ? d.conflict : null;
  const conflictNote = txt(d.conflictNote, 1000);
  if (!conflict) missing.push("Conflict of interest: none, or declared");
  else if (conflict === "DECLARED" && conflictNote.length < 10) missing.push("Describe the conflict of interest you told HR about");

  if (missing.length)
    throw fail(`Form F6 is not complete: ${missing.join("; ")}.`, 400, "HR-REC-F6-INCOMPLETE", { missing });

  // Guide 9.4: a must-have not shown means no hire, whatever the total.
  if (["STRONG_HIRE", "HIRE"].includes(recommendation) && checks.some((c) => c.status === "NOT_SHOWN"))
    throw fail(
      "A must-have was not shown, so your recommendation must be No hire or Strong no hire (guide 9.4).",
      400,
      "HR-REC-F6-MUST-HAVE",
    );

  return {
    evidence,
    mustHaves: checks,
    strongest,
    concern,
    declarations: { scoredFirst: true, jobRelatedOnly: true, conflict, conflictNote: conflict === "DECLARED" ? conflictNote : null },
  };
}

/** What the decider must see from the submitted F6 cards: conflicts and must-haves not shown. */
export function f6Flags(cards, nameOf = (id) => `Employee ${id}`) {
  const conflicts = [];
  const notShown = new Map();
  for (const c of cards) {
    const g = c.guide && typeof c.guide === "object" ? c.guide : null;
    if (!g) continue;
    if (g.declarations?.conflict === "DECLARED")
      conflicts.push({ reviewerId: c.reviewerId, reviewer: nameOf(c.reviewerId), note: g.declarations.conflictNote || null });
    for (const m of g.mustHaves || [])
      if (m.status === "NOT_SHOWN") {
        const row = notShown.get(m.index) || { index: m.index, text: m.text, by: [] };
        row.by.push({ reviewerId: c.reviewerId, reviewer: nameOf(c.reviewerId), evidence: m.evidence });
        notShown.set(m.index, row);
      }
  }
  return { conflicts, mustHavesNotShown: [...notShown.values()] };
}

// ── Form F5: questions chosen per rating (guide 7) ───────────────────────────

export const MAX_QUESTIONS_PER_RATING = 4;
export const SUGGESTED_PER_RATING = 2;

/**
 * Questions from guide section 7, by the ERP rating they inform. The interviewer
 * listens for the situation, the task, what they did and the result (7.1).
 */
export const QUESTION_BANK = Object.freeze([
  // 7.2 Problem Solving
  { key: "ps-hardest", rating: "problemSolving", section: "7.2", text: "Tell me about the hardest problem you solved at work in the last year. What did you try first?", strong: "Defines the problem, tests ideas in order, explains why the fix worked.", followUp: "What did you rule out, and how?" },
  { key: "ps-incomplete", rating: "problemSolving", section: "7.2", text: "Describe a time you had to decide with incomplete information.", strong: "States assumptions, weighs risk, checks the result afterwards.", followUp: "What would have changed your mind?" },
  { key: "ps-mistake", rating: "problemSolving", section: "7.2", text: "Tell me about a mistake that reached a customer or a colleague. What happened next?", strong: "Owns it, fixes it, prevents a repeat.", followUp: "What is different now because of it?" },
  { key: "ps-process", rating: "problemSolving", section: "7.2", text: "Give an example of a process you made faster or simpler.", strong: "Measured before and after.", followUp: "Who else had to agree?" },
  // 7.3 Communication
  { key: "co-explain", rating: "communication", section: "7.3", text: "Explain something technical or specialised from your work as if I were a new client.", strong: "Plain words, checks understanding, right level of detail.", followUp: "Now explain it in one sentence." },
  { key: "co-misread", rating: "communication", section: "7.3", text: "Tell me about a time a message you sent was misunderstood.", strong: "Takes responsibility for clarity and repairs it quickly.", followUp: "What do you do differently now?" },
  { key: "co-badnews", rating: "communication", section: "7.3", text: "Describe giving someone bad news: a delay, a defect or a refusal.", strong: "Early, honest, with options.", followUp: "How did they react?" },
  { key: "co-hours", rating: "communication", section: "7.3", text: "How do you keep people informed when you work different hours from them?", strong: "Written updates, clear handover, no surprises.", followUp: "Show me what a good update contains." },
  // 7.4 Values and ways of working
  { key: "va-disagree", rating: "cultureFit", section: "7.4", text: "Tell me about a disagreement with a colleague on how to do the work. How was it settled?", strong: "Listens, uses evidence, commits after the decision.", followUp: "What was their strongest point?" },
  { key: "va-feedback", rating: "cultureFit", section: "7.4", text: "Describe feedback you did not enjoy hearing. What did you do with it?", strong: "Gives a real example and a change that followed.", followUp: "Who would confirm that change?" },
  { key: "va-wrong", rating: "cultureFit", section: "7.4", text: "Tell me about a time you were asked to do something you thought was wrong.", strong: "Raises it clearly and through the right person.", followUp: "What would you have done if nobody listened?" },
  { key: "va-differ", rating: "cultureFit", section: "7.4", text: "Give an example of helping someone whose background or working style differed from yours.", strong: "Respect shown in action, not only in words.", followUp: "What did you learn from them?" },
  // 7.5 Ownership and reliability (supports Problem Solving and Culture Fit)
  { key: "ow-finish", rating: "cultureFit", section: "7.5", text: "Tell me about work you finished when it would have been easy to pass it on.", strong: "Follows through without being chased.", followUp: "What did it cost you?" },
  { key: "ow-deadline", rating: "problemSolving", section: "7.5", text: "Describe a deadline you were going to miss. When did you say so?", strong: "Warned people early and offered a plan.", followUp: "What did you drop, and who agreed?" },
  { key: "ow-week", rating: "problemSolving", section: "7.5", text: "How do you plan a week with more work than time?", strong: "Prioritises by impact and confirms with the manager.", followUp: "Give me last week as the example." },
  // 7.6 Leading others (Management category only)
  { key: "le-improved", rating: "technicalSkills", section: "7.6", text: "Tell me about someone you managed who improved a lot. What did you do?", strong: "Clear expectations, regular feedback, credit to the person.", followUp: "How did you know it was working?", management: true },
  { key: "le-poor", rating: "cultureFit", section: "7.6", text: "Describe handling sustained poor performance.", strong: "Fair, documented, timely, and respectful.", followUp: "What would that person say about it?", management: true },
  { key: "le-hire", rating: "problemSolving", section: "7.6", text: "Tell me about a hire you got wrong.", strong: "Honest, and changed how they select.", followUp: "Which question would have caught it?", management: true },
  { key: "le-split", rating: "communication", section: "7.6", text: "How do you split work in your team, and how do you know the load is fair?", strong: "Uses visible data and conversations.", followUp: "What did you last take off someone's plate?", management: true },
  // 7.7 Interns and first jobs
  { key: "in-proud", rating: "technicalSkills", section: "7.7", text: "Show me something you made or studied that you are proud of. What was hard about it?", strong: "Understands their own work and is honest about help received.", intern: true },
  { key: "in-taught", rating: "problemSolving", section: "7.7", text: "Tell me about something you taught yourself. How did you go about it?", strong: "A method, persistence and proof of learning.", intern: true },
  { key: "in-tellback", rating: "communication", section: "7.7", text: "I will explain a short task once. Please tell it back to me and ask anything you need.", strong: "Listens, summarises and asks useful questions.", intern: true },
  { key: "in-goal", rating: "cultureFit", section: "7.7", text: "What do you want to be able to do by the end of this internship?", strong: "A specific goal that this placement can meet.", intern: true },
]);

/**
 * The questions a round plans to ask, per rating key. Chosen from the bank or
 * written by HR (Technical Skills questions come from the role, guide 8).
 */
export function cleanRoundQuestions(list, label = "Round") {
  if (list == null) return null;
  if (!Array.isArray(list)) throw fail(`${label}: send the questions as a list.`);
  const perRating = new Map();
  const out = [];
  for (const q of list) {
    const rating = txt(q?.rating, 40);
    const text = txt(q?.text, 400);
    if (!rating && !text) continue;
    if (!/^[A-Za-z0-9_-]+$/.test(rating)) throw fail(`${label}: each question needs the rating it informs.`);
    if (text.length < 5) throw fail(`${label}: write out each question.`);
    const n = (perRating.get(rating) || 0) + 1;
    if (n > MAX_QUESTIONS_PER_RATING) throw fail(`${label}: at most ${MAX_QUESTIONS_PER_RATING} questions per rating.`);
    perRating.set(rating, n);
    const bank = QUESTION_BANK.find((b) => b.key === q?.bankKey);
    out.push({
      rating,
      text,
      bankKey: bank ? bank.key : null,
      followUp: txt(q?.followUp ?? bank?.followUp, 300) || null,
      strong: txt(q?.strong ?? bank?.strong, 300) || null,
    });
  }
  return out;
}
