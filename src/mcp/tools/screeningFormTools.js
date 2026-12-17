// HR-REC-GUIDE Sprint 2 — Form F3 (CV screening checklist) and Form F4 (HR
// phone screen) on an application (screeningForms.service.js). All need
// hr:recruitment.
//
//   hr_application_screening_get     both forms, the F1 must-haves and terms, F2 answers, the F4 questions
//   hr_application_cv_screen_save    save Form F3 as a draft, or with a decision
//   hr_cv_screen_checks_list         CV rejections waiting for a second person
//   hr_application_cv_screen_check   a second person agrees with a CV rejection, or returns it
//   hr_application_phone_screen_save save Form F4 as a draft, or with a decision
import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import { withActorEmployee } from "../controllers/actorEmployee.js";
import * as svc from "../../services/screeningForms.service.js";

function getCtx() {
  const ctx = mcpCtx.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data }) }] });

const userFor = (method) => {
  const { user, permissions } = getCtx();
  assertPermission(permissions, method, "hr:recruitment", user.isAdmin);
  return user;
};

/** Who is acting: the employee where there is one, and always the signed-in user. */
const actorOf = async (user) => {
  const resolved = await withActorEmployee(user).catch(() => user);
  return {
    employeeId: resolved?.employeeId ?? null,
    userId: user.userId ?? user.id ?? null,
    name: user.name ?? user.email ?? null,
  };
};

const id = z.coerce.number().int().positive();
const note = (max) => z.string().max(max).nullable().optional();
const yesNo = z.union([z.boolean(), z.enum(["YES", "NO"])]).nullable().optional();

const decisionArgs = {
  holdUntil: note(10).describe("YYYY-MM-DD, needed for Hold"),
  reasonCode: note(4).describe("R1 to R12, needed for Reject (Form F12)"),
  reasonNote: note(500),
  talentPoolConfirmed: z
    .boolean()
    .optional()
    .describe("For Talent pool when the application form did not give consent: the candidate agreed when asked"),
};

const cvForm = z.object({
  mustHaves: z
    .array(z.object({ text: note(200), mark: z.enum(svc.MUST_HAVE_MARKS).nullable().optional(), evidence: note(400) }))
    .max(5)
    .optional()
    .describe("One entry per F1 must-have, in order: Shown, Unclear or Missing, with the evidence in the CV"),
  scores: z
    .object(
      Object.fromEntries(
        svc.CV_CRITERIA.map((c) => [
          c.key,
          z.object({ score: z.union([z.coerce.number().int().min(0).max(5), z.literal("")]).nullable().optional(), evidence: note(400) }).optional(),
        ]),
      ),
    )
    .optional()
    .describe("Guide 4.2: experience, results, skills, portfolio, each 0 to 5"),
  phonePoints: note(800).describe("Points to check on the phone; needed when a must-have is Unclear"),
  attest: z
    .object({
      readWholeCv: z.boolean().optional(),
      noAiScore: z.boolean().optional(),
      notKnown: z.boolean().optional(),
      replySent: z.boolean().optional(),
    })
    .optional(),
});

const phoneForm = z.object({
  calledAt: note(40).describe("Date and time of the call (ISO)"),
  opening: z.object({ goodTime: z.boolean().optional(), explained: z.boolean().optional() }).optional(),
  answers: z.record(z.string(), z.string().max(1200).nullable()).optional().describe("Answers keyed 1 to 14"),
  fit: z
    .object(Object.fromEntries(svc.FIT_KEYS.map((f) => [f.key, z.object({ ok: yesNo, detail: note(300) }).optional()])))
    .optional()
    .describe("Practical fit: hours, location, pay, notice, mustHaves"),
  adjustment: note(600).describe("Adjustment requested; shared only with the interview organiser"),
  summary: note(600).describe("Summary in three lines"),
});

export function registerScreeningFormTools(server) {
  server.tool(
    "hr_application_screening_get",
    "An application's screening forms: the CV screening checklist (F3), the HR phone screen (F4) with its 14 questions filled in from the role scorecard, the F1 must-haves and terms, the F2 answers, and the form choices.",
    { applicationId: id },
    withToolError(async ({ applicationId }) => {
      const user = userFor("GET");
      const data = await svc.getScreening({ tenantId: user.tenantId, applicationId, viewer: await actorOf(user) });
      return json({ ...data, options: svc.SCREENING_OPTIONS });
    }, "hr_application_screening_get"),
  );

  server.tool(
    "hr_application_cv_screen_save",
    "Save the CV screening checklist (Form F3). Without a decision it is a draft. A decision needs every must-have marked, the four scores and the confirmations; a Missing must-have means Reject with R1. Phone screen or Hold moves the application to Screening; Talent pool needs consent; a rejection closes it, or waits for a second person (every tenth, and every one for a hard-to-fill role).",
    {
      applicationId: id,
      form: cvForm,
      decision: z.enum(Object.keys(svc.CV_DECISIONS)).nullable().optional(),
      ...decisionArgs,
    },
    withToolError(async ({ applicationId, form, decision, holdUntil, reasonCode, reasonNote, talentPoolConfirmed }) => {
      const user = userFor("PUT");
      return json(
        await svc.saveCvScreen({
          tenantId: user.tenantId,
          applicationId,
          form,
          decision,
          holdUntil,
          reasonCode,
          reasonNote,
          talentPoolConfirmed,
          actor: await actorOf(user),
        }),
      );
    }, "hr_application_cv_screen_save"),
  );

  server.tool(
    "hr_cv_screen_checks_list",
    "CV rejections waiting for a second person to check them (guide 4.2 step 6).",
    {},
    withToolError(async () => {
      const user = userFor("GET");
      return json(await svc.listSecondChecks({ tenantId: user.tenantId, actor: await actorOf(user) }));
    }, "hr_cv_screen_checks_list"),
  );

  server.tool(
    "hr_application_cv_screen_check",
    "A second person checks a CV rejection. Agree closes the application with the recruiter's reason code; disagree (with a note) returns Form F3 to the recruiter. The recruiter who screened the CV cannot check it.",
    { applicationId: id, agree: z.boolean(), note: note(500) },
    withToolError(async ({ applicationId, agree, note: n }) => {
      const user = userFor("PUT");
      return json(await svc.checkCvRejection({ tenantId: user.tenantId, applicationId, agree, note: n, actor: await actorOf(user) }));
    }, "hr_application_cv_screen_check"),
  );

  server.tool(
    "hr_application_phone_screen_save",
    "Save the HR phone screen (Form F4). Without a decision it is a draft. A decision needs F3 finished, all 14 answers, Yes or No for each practical-fit item and the summary. Go forward needs every practical-fit answer to be Yes and moves to Interview (or stays in Screening until a pre-interview test is passed); Hold is 5 working days at most; Reject needs a reason code.",
    {
      applicationId: id,
      form: phoneForm,
      decision: z.enum(Object.keys(svc.PHONE_DECISIONS)).nullable().optional(),
      ...decisionArgs,
    },
    withToolError(async ({ applicationId, form, decision, holdUntil, reasonCode, reasonNote, talentPoolConfirmed }) => {
      const user = userFor("PUT");
      return json(
        await svc.savePhoneScreen({
          tenantId: user.tenantId,
          applicationId,
          form,
          decision,
          holdUntil,
          reasonCode,
          reasonNote,
          talentPoolConfirmed,
          actor: await actorOf(user),
        }),
      );
    }, "hr_application_phone_screen_save"),
  );
}
