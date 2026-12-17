// HR-REC-GUIDE Sprint 2 (B12, B13): Form F6 interview scorecard rules
// (guide 9.1, 9.4) and the questions chosen per round (Form F5, guide 7).
import { describe, it, expect } from "@jest/globals";
import {
  cleanF6,
  f6Flags,
  mustHavesOf,
  cleanRoundQuestions,
  QUESTION_BANK,
  DECLARATIONS,
} from "../../src/services/interviewGuideRules.js";

const criteria = [
  { key: "technicalSkills", label: "Technical skills" },
  { key: "problemSolving", label: "Problem solving" },
  { key: "communication", label: "Communication" },
  { key: "cultureFit", label: "Culture fit" },
];
const mustHaves = mustHavesOf({
  mustHaves: [
    { text: "Node.js APIs in production", howChecked: "Technical round" },
    { text: "", howChecked: "ignored: no text" },
    { text: "PostgreSQL", howChecked: "Technical round" },
  ],
});
const complete = {
  evidence: { technicalSkills: "Designed the billing API and explained the retries" },
  mustHaves: [
    { index: 0, status: "SHOWN", evidence: "Ran three Node services in production" },
    { index: 1, status: "NOT_MINE" },
  ],
  strongest: "Clear ownership of production incidents",
  concern: "Little SQL depth; a work sample would settle it",
  declarations: { scoredFirst: true, jobRelatedOnly: true, conflict: "NONE" },
};
const scores = { technicalSkills: 5, problemSolving: 4, communication: 3, cultureFit: 4 };

describe("Form F6 rules", () => {
  it("lists only the F1 must-haves that have text, numbered as stored", () => {
    expect(mustHavesOf(null)).toEqual([]);
    expect(mustHaves.map((m) => [m.index, m.text])).toEqual([
      [0, "Node.js APIs in production"],
      [1, "PostgreSQL"],
    ]);
  });

  it("accepts a complete card and keeps what the decider needs", () => {
    const out = cleanF6({ mustHaves, criteria, scores, recommendation: "HIRE", guide: complete });
    expect(out.mustHaves).toEqual([
      { index: 0, text: "Node.js APIs in production", status: "SHOWN", evidence: "Ran three Node services in production" },
      { index: 1, text: "PostgreSQL", status: "NOT_MINE", evidence: null },
    ]);
    expect(out.declarations).toEqual({ scoredFirst: true, jobRelatedOnly: true, conflict: "NONE", conflictNote: null });
  });

  it("only the panel can choose Hold", () => {
    expect(() => cleanF6({ mustHaves, criteria, scores, recommendation: "HOLD", guide: complete })).toThrow(
      expect.objectContaining({ code: "HR-REC-F6-NO-HOLD" }),
    );
  });

  it("needs evidence for every 1, 2 and 5, and lists everything missing at once", () => {
    let err;
    try {
      cleanF6({ mustHaves, criteria, scores: { ...scores, communication: 2 }, recommendation: "HIRE", guide: { ...complete, evidence: {}, strongest: "" } });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ status: 400, code: "HR-REC-F6-INCOMPLETE" });
    expect(err.details.missing).toEqual([
      "Evidence for Technical skills (scored 5)",
      "Evidence for Communication (scored 2)",
      "Strongest evidence for hiring",
    ]);
  });

  it("needs a status for every must-have and evidence unless it is not the interviewer's", () => {
    const guide = { ...complete, mustHaves: [{ index: 0, status: "NOT_SHOWN", evidence: "" }] };
    expect(() => cleanF6({ mustHaves, criteria, scores, recommendation: "REJECTED", guide })).toThrow(
      /Evidence for "Node.js APIs in production"; Shown, not shown or not mine for "PostgreSQL"/,
    );
  });

  it("a must-have not shown rules out a hire (guide 9.4)", () => {
    const guide = { ...complete, mustHaves: [{ index: 0, status: "NOT_SHOWN", evidence: "Only used Express in tutorials" }, { index: 1, status: "NOT_MINE" }] };
    expect(() => cleanF6({ mustHaves, criteria, scores, recommendation: "STRONG_HIRE", guide })).toThrow(
      expect.objectContaining({ code: "HR-REC-F6-MUST-HAVE" }),
    );
    expect(cleanF6({ mustHaves, criteria, scores, recommendation: "STRONG_NO_HIRE", guide }).mustHaves[0].status).toBe("NOT_SHOWN");
  });

  it("needs both declarations, and a declared conflict described", () => {
    for (const d of DECLARATIONS) {
      const guide = { ...complete, declarations: { ...complete.declarations, [d.key]: false } };
      expect(() => cleanF6({ mustHaves, criteria, scores, recommendation: "HIRE", guide })).toThrow(d.label);
    }
    const declared = { ...complete, declarations: { ...complete.declarations, conflict: "DECLARED", conflictNote: "short" } };
    expect(() => cleanF6({ mustHaves, criteria, scores, recommendation: "HIRE", guide: declared })).toThrow(/Describe the conflict/);
    declared.declarations.conflictNote = "Worked with the candidate at a previous company";
    expect(cleanF6({ mustHaves, criteria, scores, recommendation: "HIRE", guide: declared }).declarations.conflict).toBe("DECLARED");
  });

  it("shows the decider declared conflicts and must-haves not shown", () => {
    const cards = [
      { reviewerId: 1, guide: { declarations: { conflict: "DECLARED", conflictNote: "Former colleague" }, mustHaves: [{ index: 1, text: "PostgreSQL", status: "NOT_SHOWN", evidence: "No SQL examples" }] } },
      { reviewerId: 2, guide: { declarations: { conflict: "NONE" }, mustHaves: [{ index: 1, text: "PostgreSQL", status: "NOT_SHOWN", evidence: "Could not write a join" }] } },
      { reviewerId: 3, guide: null },
    ];
    const flags = f6Flags(cards, (id) => `Person ${id}`);
    expect(flags.conflicts).toEqual([{ reviewerId: 1, reviewer: "Person 1", note: "Former colleague" }]);
    expect(flags.mustHavesNotShown).toHaveLength(1);
    expect(flags.mustHavesNotShown[0].by.map((b) => b.reviewer)).toEqual(["Person 1", "Person 2"]);
  });
});

describe("Form F5 questions per round", () => {
  it("covers all four ratings from guide section 7", () => {
    const ratings = new Set(QUESTION_BANK.map((q) => q.rating));
    expect([...ratings].sort()).toEqual(["communication", "cultureFit", "problemSolving", "technicalSkills"]);
    expect(new Set(QUESTION_BANK.map((q) => q.key)).size).toBe(QUESTION_BANK.length);
  });

  it("keeps the round's questions when none are sent", () => {
    expect(cleanRoundQuestions(undefined)).toBeNull();
    expect(cleanRoundQuestions(null)).toBeNull();
  });

  it("fills the follow-up from the bank and keeps HR's own questions", () => {
    const out = cleanRoundQuestions([
      { rating: "problemSolving", text: QUESTION_BANK[0].text, bankKey: QUESTION_BANK[0].key },
      { rating: "technicalSkills", text: "Walk me through how you would index a slow query." },
      { rating: "", text: "" },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ bankKey: "ps-hardest", followUp: "What did you rule out, and how?" });
    expect(out[1]).toMatchObject({ bankKey: null, followUp: null });
  });

  it("allows at most four questions per rating, each written out", () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ rating: "communication", text: `Question number ${i + 1}` }));
    expect(() => cleanRoundQuestions(five, "Round 1")).toThrow("Round 1: at most 4 questions per rating.");
    expect(() => cleanRoundQuestions([{ rating: "communication", text: "Hi" }])).toThrow(/write out each question/);
    expect(() => cleanRoundQuestions([{ rating: "bad key!", text: "A real question here" }])).toThrow(/rating it informs/);
  });
});
