// HR-REC-ROUNDS — interview rounds, scorecards, decision prompts and scorecard
// templates (interviewRounds.service.js). All need hr:recruitment.
//
// Filling in a scorecard needs only read access: interviewers are often not
// recruiters, and the service lets a person write only THEIR OWN card on an
// interview whose panel they sit on.
import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import { withActorEmployee } from "../controllers/actorEmployee.js";
import * as svc from "../../services/interviewRounds.service.js";
import { INTERVIEW_TYPES } from "../../services/interviewScheduling.service.js";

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
// The caller's employee id (admin/HR tokens rarely carry the claim).
const actorOf = async (user) => (await withActorEmployee(user).catch(() => user))?.employeeId ?? null;

const id = z.coerce.number().int().positive();
const appOrigin = z.string().max(200).optional().describe("The ERP web address links in emails should open (the page's own origin)");
const criterion = z.object({
  key: z.string().max(60).optional().describe("Stable key; derived from the label when omitted"),
  label: z.string().min(1).max(60),
  guidance: z.string().max(300).nullable().optional().describe("What a 5 looks like; shown to the interviewer"),
  weight: z.coerce.number().positive().max(10).nullable().optional().describe("Optional; set on every criterion or none"),
  required: z.boolean().optional(),
});

export function registerInterviewRoundTools(server) {
  // ── plan ──
  server.tool(
    "hr_interview_rounds_get",
    "A requisition's interview plan: ordered rounds with type, length, interviewers, scorecard template and decider.",
    { jobRequisitionId: id },
    withToolError(async ({ jobRequisitionId }) => json(await svc.listRounds({ tenantId: userFor("GET").tenantId, jobRequisitionId })), "hr_interview_rounds_get"),
  );

  server.tool(
    "hr_interview_rounds_save",
    "Replace a requisition's interview plan with the given ordered rounds (max 8). Rounds left out are retired; past interviews keep their round.",
    {
      jobRequisitionId: id,
      rounds: z
        .array(
          z.object({
            id: id.nullable().optional(),
            name: z.string().min(1).max(80),
            interviewType: z.enum(INTERVIEW_TYPES),
            durationMinutes: z.coerce.number().int().min(15).max(480),
            interviewerIds: z.array(id).max(svc.MAX_PANEL),
            templateId: id.nullable().optional(),
            deciderId: id.nullable().optional(),
            questions: z
              .array(
                z.object({
                  rating: z.string().max(40).describe("The rating the question informs, e.g. problemSolving"),
                  text: z.string().max(400),
                  bankKey: z.string().max(40).nullable().optional().describe("Key from questionBank when chosen from guide section 7"),
                  followUp: z.string().max(300).nullable().optional(),
                  strong: z.string().max(300).nullable().optional(),
                }),
              )
              .max(24)
              .optional()
              .describe("Questions chosen per rating (Form F5, guide 7: two per rating). Omit to keep the round's questions."),
          }),
        )
        .max(svc.MAX_ROUNDS),
    },
    withToolError(async ({ jobRequisitionId, rounds }) => {
      const user = userFor("PUT");
      return json(await svc.saveRounds({ tenantId: user.tenantId, jobRequisitionId, rounds, actorId: await actorOf(user) }));
    }, "hr_interview_rounds_save"),
  );

  server.tool(
    "hr_application_rounds",
    "One candidate's progress through the requisition's interview plan: each round's state (not started, invited, scheduled, awaiting feedback, awaiting decision, passed, on hold, rejected), feedback count and the next round that can be invited.",
    { applicationId: id },
    withToolError(async ({ applicationId }) => json(await svc.applicationRounds({ tenantId: userFor("GET").tenantId, applicationId })), "hr_application_rounds"),
  );

  // ── scorecards ──
  server.tool(
    "hr_scorecard_get",
    "The caller's scorecard for an interview: the template's criteria, their saved ratings, lock state and amendment log, and who on the panel has submitted.",
    { interviewId: id },
    withToolError(async ({ interviewId }) => {
      const user = userFor("GET");
      return json(await svc.scorecardForm({ tenantId: user.tenantId, interviewId, reviewerId: await actorOf(user) }));
    }, "hr_scorecard_get"),
  );

  server.tool(
    "hr_scorecard_submit",
    "Submit the caller's interview scorecard (panel members only): a 1-5 rating per criterion, a recommendation and a written summary. A submitted scorecard is locked; changing it needs amendmentReason, which is appended to its amendment log. When the whole panel has submitted, the round's decider is emailed and the interview joins the decision queue.",
    {
      interviewId: id,
      scores: z.record(z.string(), z.coerce.number().int().min(1).max(5)).describe("{ criterionKey: 1-5 }"),
      recommendation: z.enum(svc.RECOMMENDATIONS),
      notes: z.string().min(1).max(5000).describe("Written feedback summary"),
      amendmentReason: z.string().max(500).optional().describe("Required only to change an already submitted scorecard"),
      guide: z
        .object({
          evidence: z.record(z.string(), z.string().max(1500)).optional().describe("{ criterionKey: what the candidate said or did }; required for scores 1, 2 and 5"),
          mustHaves: z
            .array(
              z.object({
                index: z.coerce.number().int().min(0),
                status: z.enum(["SHOWN", "NOT_SHOWN", "NOT_MINE"]),
                evidence: z.string().max(1500).nullable().optional(),
              }),
            )
            .max(10)
            .optional(),
          strongest: z.string().max(1500).optional(),
          concern: z.string().max(1500).optional(),
          declarations: z
            .object({
              scoredFirst: z.boolean().optional(),
              jobRelatedOnly: z.boolean().optional(),
              conflict: z.enum(["NONE", "DECLARED"]).optional(),
              conflictNote: z.string().max(1000).nullable().optional(),
            })
            .optional(),
        })
        .optional()
        .describe("Form F6 (guide 9.4), required when the requisition has F1 must-haves"),
      appOrigin,
    },
    withToolError(async ({ interviewId, scores, recommendation, notes, amendmentReason, guide, appOrigin: origin }) => {
      const user = userFor("GET");
      return json(
        await svc.submitScorecard({
          tenantId: user.tenantId,
          interviewId,
          reviewerId: await actorOf(user),
          scores,
          recommendation,
          notes,
          guide,
          amendmentReason,
          appOrigin: origin,
        }),
      );
    }, "hr_scorecard_submit"),
  );

  // ── decisions ──
  server.tool(
    "hr_interview_decisions_list",
    "Decisions waiting: interviews whose scorecards are in and which have no decision yet (fully heard first). mine=true narrows to rounds the caller decides.",
    { mine: z.boolean().optional() },
    withToolError(async ({ mine }) => {
      const user = userFor("GET");
      return json(await svc.decisionQueue({ tenantId: user.tenantId, deciderId: mine ? await actorOf(user) : null }));
    }, "hr_interview_decisions_list"),
  );

  server.tool(
    "hr_interview_decision_get",
    "Everything the decider needs for one interview: consolidated scorecards (per-criterion average, spread and each reviewer's value), recommendations, a divergence warning, outstanding panel members and the next round of the plan.",
    { interviewId: id },
    withToolError(async ({ interviewId }) => json(await svc.decisionView({ tenantId: userFor("GET").tenantId, interviewId })), "hr_interview_decision_get"),
  );

  server.tool(
    "hr_interview_decide",
    "Decide after an interview round: NEXT_ROUND, HOLD or REJECTED. Needs a submitted scorecard (or overrideReason) and a reason to reject. Rejecting closes the application and withdraws open invitations; NEXT_ROUND returns the plan's next round.",
    {
      interviewId: id,
      decision: z.enum(svc.DECISIONS),
      reason: z.string().max(1000).optional(),
      reasonCode: z.string().max(4).optional().describe("Required to reject: Form F12 reason code R1 to R12 (usually R1 or R4)"),
      overrideReason: z.string().max(1000).optional(),
    },
    withToolError(async ({ interviewId, decision, reason, reasonCode, overrideReason }) => {
      const user = userFor("PUT");
      return json(await svc.decide({ tenantId: user.tenantId, interviewId, decision, reason, reasonCode, overrideReason, actorId: await actorOf(user) }));
    }, "hr_interview_decide"),
  );

  // ── templates ──
  server.tool(
    "hr_scorecard_templates_list",
    "Active scorecard templates with their criteria and how many interview rounds use each.",
    {},
    withToolError(async () => json(await svc.templatesWithUsage({ tenantId: userFor("GET").tenantId })), "hr_scorecard_templates_list"),
  );

  server.tool(
    "hr_scorecard_template_save",
    "Create (no id) or update a scorecard template: name, description and ordered criteria (label, guidance, optional weight on all or none, required). Editing never changes scorecards already submitted.",
    {
      id: id.nullable().optional(),
      name: z.string().min(1).max(80),
      description: z.string().max(500).nullable().optional(),
      criteria: z.array(criterion).min(1).max(15),
    },
    withToolError(async ({ id: templateId, name, description, criteria }) => {
      const user = userFor("POST");
      return json(await svc.saveTemplate({ tenantId: user.tenantId, id: templateId ?? null, name, description, criteria, actorId: await actorOf(user) }));
    }, "hr_scorecard_template_save"),
  );

  server.tool(
    "hr_scorecard_template_remove",
    "Remove a scorecard template. One still used by an interview round is retired (kept for its scorecards), not deleted.",
    { id },
    withToolError(async ({ id: templateId }) => {
      const user = userFor("PUT");
      return json(await svc.removeTemplate({ tenantId: user.tenantId, id: templateId, actorId: await actorOf(user) }));
    }, "hr_scorecard_template_remove"),
  );

  server.tool(
    "hr_scorecard_template_draft",
    "AI drafts a scorecard for a round from the requisition's job description (4-6 criteria with guidance and weights). Nothing is saved; HR edits it first.",
    { jobRequisitionId: id, roundName: z.string().max(80).optional(), interviewType: z.enum(INTERVIEW_TYPES).optional() },
    withToolError(async (args) => json(await svc.draftTemplate({ ...args, tenantId: userFor("POST").tenantId })), "hr_scorecard_template_draft"),
  );
}
