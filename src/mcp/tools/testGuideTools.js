// HR-REC-GUIDE Sprint 2 (B11) — Form F13 (test day record) and Form F14 (test
// approval) on the pre-interview test (testGuide.service.js). Both need
// hr:recruitment update.
//
//   hr_pre_interview_day_record_save    F13: reception's part, or the recruiter's decision
//   hr_pre_interview_test_approval_save F14: save the form, sign as a role, or reopen it
import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import { withActorEmployee } from "../controllers/actorEmployee.js";
import * as svc from "../../services/testGuide.service.js";

function getCtx() {
  const ctx = mcpCtx.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data }) }] });

/** The tenant and who is acting: the employee where there is one, and always the signed-in user. */
const writer = async () => {
  const { user, permissions } = getCtx();
  assertPermission(permissions, "PUT", "hr:recruitment", user.isAdmin);
  const resolved = await withActorEmployee(user).catch(() => user);
  return {
    tenantId: user.tenantId,
    actor: { employeeId: resolved?.employeeId ?? null, userId: user.userId ?? user.id ?? null, name: user.name ?? user.email ?? null },
  };
};

const id = z.coerce.number().int().positive();
const time = z.string().max(5).nullable().optional().describe("24-hour time, e.g. 09:45");
const flag = z.boolean().optional();

export function registerTestGuideTools(server) {
  server.tool(
    "hr_pre_interview_day_record_save",
    "Form F13 for one test attempt. part RECEPTION: the document type and its last four characters only (never a copy), the PC, the times, the checks and any fault. part RECRUITER (once the test has a result): weak topics, the decision the result allows (passed: INTERVIEW; borderline: INTERVIEW_WEAK; below: RELEASE or INTERVIEW_ANYWAY; not completed: NEW_CODE or RELEASE) and the reason. Interviewing below the pass mark records the override that opens the interview gate.",
    {
      attemptId: id,
      part: z.enum(["RECEPTION", "RECRUITER"]),
      reception: z
        .object({
          date: z.string().max(10).optional(),
          site: z.string().max(80).nullable().optional(),
          arrivalTime: time,
          documentType: z.enum(["CNIC", "PASSPORT", "DRIVING_LICENCE", "OTHER"]),
          last4: z.string().max(10).describe("The last four characters of the document, nothing more"),
          testPc: z.string().max(60).nullable().optional(),
          codeGivenAt: time,
          startTime: time,
          finishTime: time,
          checks: z.object({ faceMatches: flag, agreed: flag, phoneAway: flag, adjustments: flag }).optional(),
          fault: z.boolean().optional(),
          faultNote: z.string().max(1000).nullable().optional(),
          incidents: z.string().max(2000).nullable().optional().describe("Anything that happened during the test, facts only"),
        })
        .optional(),
      recruiter: z
        .object({
          decision: z.enum(["INTERVIEW", "INTERVIEW_WEAK", "RELEASE", "INTERVIEW_ANYWAY", "NEW_CODE"]),
          weakTopics: z.array(z.string().max(120)).max(12).optional(),
          reason: z.string().max(2000).nullable().optional().describe("Required unless the candidate passed"),
          replyDueOn: z.string().max(10).nullable().optional().describe("YYYY-MM-DD; required when releasing"),
          checks: z.object({ interviewerTold: flag, candidateTold: flag, interviewBooked: flag }).optional(),
        })
        .optional(),
    },
    withToolError(async (args) => json(await svc.saveDayRecord({ ...(await writer()), ...args })), "hr_pre_interview_day_record_save"),
  );

  server.tool(
    "hr_pre_interview_test_approval_save",
    "Form F14 for a draft test. action SAVE stores the form (version, bank size, topics with the must-have each checks and the easy/medium/hard split, the eight checks, changes requested); changing it clears signatures. action SIGN with role WRITER, REVIEWER (a different person, all eight checks ticked; covers this exact test), HIRING_MANAGER or HR, in that order. action REOPEN clears every signature. A requisition with F1 must-haves cannot publish a test until all four have signed.",
    {
      testId: id,
      action: z.enum(["SAVE", "SIGN", "REOPEN"]),
      role: z.enum(["WRITER", "REVIEWER", "HIRING_MANAGER", "HR"]).optional(),
      approval: z
        .object({
          version: z.string().max(40).nullable().optional(),
          bankSize: z.coerce.number().int().min(0).max(1000).nullable().optional(),
          topics: z
            .array(
              z.object({
                topic: z.string().max(120),
                mustHave: z.string().max(200).nullable().optional(),
                easy: z.coerce.number().int().min(0).nullable().optional(),
                medium: z.coerce.number().int().min(0).nullable().optional(),
                hard: z.coerce.number().int().min(0).nullable().optional(),
              }),
            )
            .max(20)
            .optional(),
          checks: z.record(z.string(), z.boolean()).optional(),
          changesRequested: z.string().max(2000).nullable().optional(),
        })
        .optional(),
    },
    withToolError(async (args) => json(await svc.saveTestApproval({ ...(await writer()), ...args })), "hr_pre_interview_test_approval_save"),
  );
}
