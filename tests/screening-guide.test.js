// HR-REC-GUIDE Sprint 1 (B1-B6): the guide's rules, without a database.
import {
  ROLE_TYPES,
  REASON_CODES,
  normaliseRoleScorecard,
  normaliseRoleWeights,
  weightsForRoleType,
  scorecardGaps,
  mustHavesForScoring,
  applicationFormFor,
  cleanGuideAnswers,
  knockoutFlags,
  checkReason,
  reasonView,
} from "../src/services/screeningGuide.service.js";

const full = {
  mustHaves: [
    { text: "Has shipped two live React apps", howChecked: "Portfolio and technical round", round: "Technical" },
    { text: "Writes clear client emails in English", howChecked: "Written task", round: "Test" },
  ],
  roleType: "TECH_CREATIVE",
  terms: {
    employeeCategory: "EMPLOYEE",
    employmentType: "FULL_TIME",
    workMode: "ONSITE",
    hoursAndDays: "6 pm to 3 am, Monday to Friday",
    location: "PECHS, Karachi",
    payMin: "150000",
    payMax: 220000,
    newOrReplacement: "NEW",
    neededBy: "2027-02-01",
  },
  roleQuestion: "Tell us about a bug you fixed in production.",
};

describe("guide 9.2 role weights", () => {
  test("every role type adds up to 100", () => {
    for (const [key, type] of Object.entries(ROLE_TYPES)) {
      const sum = Object.values(type.weights).reduce((a, b) => a + b, 0);
      expect([key, sum]).toEqual([key, 100]);
    }
  });

  test("the guide's worked example: 4, 3, 4, 5 for a developer weighs to 3.9", () => {
    const w = weightsForRoleType("TECH_CREATIVE");
    const weighted = (4 * w.technical + 3 * w.problemSolving + 4 * w.communication + 5 * w.values) / 100;
    expect(weighted).toBeCloseTo(3.9, 5);
  });

  test("custom weights must be whole numbers adding to 100", () => {
    expect(normaliseRoleWeights({ technical: 50, problemSolving: 20, communication: 20, values: 10 })).toEqual({
      technical: 50,
      problemSolving: 20,
      communication: 20,
      values: 10,
    });
    expect(() => normaliseRoleWeights({ technical: 50, problemSolving: 20, communication: 20, values: 20 })).toThrow(/add up to 100/);
    expect(() => normaliseRoleWeights({ technical: 40.5, problemSolving: 25, communication: 20, values: 14.5 })).toThrow(/whole number/);
  });
});

describe("Form F1 role scorecard (B1-B3)", () => {
  test("cleans a full scorecard and sets weights from the role type", () => {
    const sc = normaliseRoleScorecard(full);
    expect(sc.mustHaves).toHaveLength(2);
    expect(sc.weights).toEqual(ROLE_TYPES.TECH_CREATIVE.weights);
    expect(sc.terms.payMin).toBe(150000);
    expect(sc.terms.payCurrency).toBe("PKR");
    expect(sc.terms.payBasis).toBe("MONTHLY_GROSS");
    expect(scorecardGaps(sc)).toEqual([]);
  });

  test("keeps to five must-haves, each with how it is checked", () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ text: `Skill ${i}`, howChecked: "Interview" }));
    expect(() => normaliseRoleScorecard({ mustHaves: six })).toThrow(/5 must-haves or fewer/);
    expect(() => normaliseRoleScorecard({ mustHaves: [{ text: "React" }] })).toThrow(/how must-have 1 will be checked/);
  });

  test("refuses a pay range upside down and unknown choices", () => {
    expect(() => normaliseRoleScorecard({ terms: { payMin: 300000, payMax: 200000 } })).toThrow(/lowest pay/);
    expect(() => normaliseRoleScorecard({ roleType: "WIZARD" })).toThrow(/role type/);
    expect(() => normaliseRoleScorecard({ terms: { employeeCategory: "BOSS" } })).toThrow(/employee category/);
  });

  test("lists what is missing before advertising", () => {
    expect(scorecardGaps(null)).toHaveLength(1);
    const gaps = scorecardGaps(normaliseRoleScorecard({}));
    expect(gaps.join(" ")).toMatch(/must-have/);
    expect(gaps.join(" ")).toMatch(/pay range/);
    expect(gaps.join(" ")).toMatch(/role question/);
  });

  test("must-haves feed the CV scoring prompt", () => {
    expect(mustHavesForScoring(full)).toEqual(["Has shipped two live React apps", "Writes clear client emails in English"]);
    expect(mustHavesForScoring(null)).toEqual([]);
  });
});

describe("Form F2 application (B4-B5)", () => {
  const answers = {
    city: "Karachi",
    heardFrom: "linkedin",
    noticePeriod: "1 month",
    earliestStart: "2027-02-15",
    canWorkHours: "YES",
    canWorkLocation: "NO",
    canWorkLocationComment: "I live in Lahore",
    answerOne: "I built the booking system for a clinic.",
    answerTwo: "A race condition in checkout.",
    confirmTrue: true,
    privacyConsent: true,
    aiOptOut: true,
  };

  test("the public form shows the questions, hours and location only", () => {
    const form = applicationFormFor(full);
    expect(form.questionTwo).toBe(full.roleQuestion);
    expect(form.hoursAndDays).toBe(full.terms.hoursAndDays);
    expect(JSON.stringify(form)).not.toMatch(/150000|220000|React apps/);
  });

  test("strict F2 keeps the answers, the consent record and the opt-out", () => {
    const { answers: a, consent } = cleanGuideAnswers(answers, { strict: true, roleQuestion: "Q2" });
    expect(a.heardFrom).toBe("LinkedIn");
    expect(a.canWorkLocation).toBe("NO");
    expect(consent).toMatchObject({ truthful: true, privacy: true, aiOptOut: true, talentPool: false });
    expect(consent.at).toEqual(expect.any(String));
  });

  test("strict F2 needs the starred answers and both confirmations", () => {
    expect(() => cleanGuideAnswers({ ...answers, city: "" }, { strict: true })).toThrow(/your city/);
    expect(() => cleanGuideAnswers({ ...answers, answerTwo: "" }, { strict: true, roleQuestion: "Q2" })).toThrow(/question 2/);
    expect(() => cleanGuideAnswers({ ...answers, privacyConsent: false }, { strict: true })).toThrow(/privacy notice/);
    expect(() => cleanGuideAnswers({ ...answers, confirmTrue: false }, { strict: true })).toThrow(/information is true/);
  });

  test("answers are kept to about 150 words", () => {
    const long = Array.from({ length: 200 }, () => "word").join(" ");
    expect(() => cleanGuideAnswers({ answerOne: long })).toThrow(/150 words/);
  });

  test("a No on hours or location flags; it never rejects", () => {
    expect(knockoutFlags({ canWorkHours: "NO", canWorkLocation: "NO" })).toEqual(["HOURS", "LOCATION"]);
    expect(knockoutFlags({ canWorkHours: "YES", canWorkLocation: "YES" })).toEqual([]);
    expect(knockoutFlags(null)).toEqual([]);
  });
});

describe("Form F12 reason codes (B6)", () => {
  test("there are twelve codes", () => {
    expect(Object.keys(REASON_CODES)).toEqual(Array.from({ length: 12 }, (_, i) => `R${i + 1}`));
  });

  test("a code is required and must be R1 to R12", () => {
    expect(() => checkReason(null)).toThrow(/Choose a reason code/);
    expect(() => checkReason("R13")).toThrow(/not a reason code/);
    expect(checkReason("r4")).toEqual({ code: "R4", note: null });
  });

  test("R1 names the must-have and R9 records why", () => {
    expect(() => checkReason("R1")).toThrow(/Name the must-have/);
    expect(checkReason("R1", "Live React apps").note).toBe("Live React apps");
    expect(() => checkReason("R9", " ")).toThrow(/declined/);
  });

  test('"not a good fit" is never a reason', () => {
    expect(() => checkReason("R4", "Not a good fit for the team")).toThrow(/Name the requirement/);
  });

  test("the reason reads with its label", () => {
    expect(reasonView({ closeReasonCode: "R2", closeReasonNote: null, closedAt: null })).toMatchObject({
      code: "R2",
      label: "Cannot work the hours or location",
    });
    expect(reasonView({})).toBeNull();
  });
});
