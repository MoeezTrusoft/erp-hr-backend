// HR-REC-GUIDE Sprint 1 — the HR Screening and Interview Guide in the ERP
// (screeningGuide.service.js). All need hr:recruitment.
//
//   hr_screening_guide_options      role types and weights, reason codes R1-R12, F1 choices
//   hr_requisition_scorecard_get    a requisition's role scorecard (Form F1) and what it still lacks
//   hr_requisition_scorecard_save   save Form F1: must-haves, role type and weights, pay and terms
//   hr_application_close            reject or close an application with a reason code
import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import { withActorEmployee } from "../controllers/actorEmployee.js";
import * as svc from "../../services/screeningGuide.service.js";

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
const actorOf = async (user) => (await withActorEmployee(user).catch(() => user))?.employeeId ?? null;

const id = z.coerce.number().int().positive();
const maybeText = (max) => z.string().max(max).nullable().optional();
const amount = z.union([z.coerce.number().nonnegative(), z.literal("")]).nullable().optional();

const weights = z.object({
  technical: z.coerce.number().int().min(0).max(100),
  problemSolving: z.coerce.number().int().min(0).max(100),
  communication: z.coerce.number().int().min(0).max(100),
  values: z.coerce.number().int().min(0).max(100),
});

const scorecard = z.object({
  mustHaves: z
    .array(z.object({ text: maybeText(200), howChecked: maybeText(300), round: maybeText(80) }))
    .max(5)
    .optional()
    .describe("Up to 5 must-haves (guide 3.2), each with how it is checked and in which round"),
  niceToHaves: z
    .array(z.object({ text: maybeText(200), teachable: z.boolean().nullable().optional(), teachTime: maybeText(80) }))
    .max(8)
    .optional(),
  roleType: z.enum(Object.keys(svc.ROLE_TYPES)).nullable().optional().describe("Guide 9.2 role type; sets the rating weights"),
  weights: weights.nullable().optional().describe("Override the role type's weights; must add up to 100"),
  whatA3: z
    .object({ technical: maybeText(300), problemSolving: maybeText(300), communication: maybeText(300), values: maybeText(300) })
    .partial()
    .optional()
    .describe("What a 3 looks like in this role, per rating"),
  terms: z
    .object({
      employeeCategory: z.enum(svc.EMPLOYEE_CATEGORIES).nullable().optional(),
      employmentType: maybeText(30),
      workMode: maybeText(20),
      hoursAndDays: maybeText(160),
      location: maybeText(160),
      payMin: amount.describe("Lowest approved pay, PKR monthly gross"),
      payMax: amount.describe("Highest approved pay, PKR monthly gross"),
      budgetConfirmedBy: maybeText(120),
      newOrReplacement: z.enum(["NEW", "REPLACEMENT"]).nullable().optional(),
      neededBy: maybeText(30).describe("YYYY-MM-DD"),
    })
    .partial()
    .optional(),
  purpose: z
    .object({ whyNow: maybeText(600), results90Days: maybeText(600), resultsOneYear: maybeText(600) })
    .partial()
    .optional(),
  roleQuestion: maybeText(300).describe("Form F2 question 2, set by the hiring manager"),
  hardToFill: z.boolean().optional().describe("Hard-to-fill role: every CV rejection goes to a second person (guide 4.2)"),
});

export function registerScreeningGuideTools(server) {
  server.tool(
    "hr_screening_guide_options",
    "The guide's fixed tables: role types with their rating weights (9.2), reason codes R1 to R12 (F12), and the choices the role scorecard form offers.",
    {},
    withToolError(async () => {
      userFor("GET");
      return json({ ...svc.SCORECARD_OPTIONS, heardFrom: svc.HEARD_FROM, noticePeriods: svc.NOTICE_PERIODS, flagLabels: svc.FLAG_LABELS });
    }, "hr_screening_guide_options"),
  );

  server.tool(
    "hr_requisition_scorecard_get",
    "A requisition's role scorecard (Form F1): must-haves, role type and weights, pay and terms, and the gaps still to fill before advertising.",
    { requisitionId: id },
    withToolError(
      async ({ requisitionId }) => json(await svc.getRoleScorecard({ tenantId: userFor("GET").tenantId, requisitionId })),
      "hr_requisition_scorecard_get",
    ),
  );

  server.tool(
    "hr_requisition_scorecard_save",
    "Save a requisition's role scorecard (Form F1). Up to 5 must-haves, each with how it is checked; the role type sets the rating weights unless weights adding to 100 are given. Pass scorecard null to clear it.",
    { requisitionId: id, scorecard: scorecard.nullable() },
    withToolError(async ({ requisitionId, scorecard: sc }) => {
      const user = userFor("PUT");
      return json(await svc.saveRoleScorecard({ tenantId: user.tenantId, requisitionId, scorecard: sc, actorId: await actorOf(user) }));
    }, "hr_requisition_scorecard_save"),
  );

  server.tool(
    "hr_application_close",
    "Reject or close an application with a Form F12 reason code (R1 to R12). R1 needs the must-have named; R9 needs why the offer was declined. \"Not a good fit\" is refused.",
    {
      applicationId: id,
      reasonCode: z.string().min(2).max(4),
      reasonNote: z.string().max(500).optional(),
    },
    withToolError(async ({ applicationId, reasonCode, reasonNote }) => {
      const user = userFor("PUT");
      return json(
        await svc.closeApplication({ tenantId: user.tenantId, applicationId, code: reasonCode, note: reasonNote, actorId: await actorOf(user) }),
      );
    }, "hr_application_close"),
  );
}
