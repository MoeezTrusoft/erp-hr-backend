// src/mcp/tools/preInterviewTestTools.js
//
// HR-REC-KIOSK — pre-interview test MCP tools.
//
// HR tools (hr_pre_interview_*) follow the recruitment conventions: verified
// user context, deny-by-default assertPermission on hr:recruitment, tenant from
// the verified claim.
//
// Candidate tools (hr_kiosk_test_*) are PUBLIC: the candidate has no ERP
// account. The gateway lists them as public MCP tools, and HR's MCP context lets
// exactly these names run without a user (PUBLIC_KIOSK_TOOLS in ../context.js). The code or link
// token is the capability: every call resolves it to one attempt and works only
// inside that attempt's tenant. Nothing a caller sends can name a tenant,
// application or attempt id.

import { z } from "zod";
import { withActorEmployee } from "../controllers/actorEmployee.js";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import * as svc from "../../services/preInterviewTest.service.js";

function getCtx() {
  const ctx = mcpCtx.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

const read = () => {
  const { user, permissions } = getCtx();
  assertPermission(permissions, "GET", "hr:recruitment", user.isAdmin);
  return user;
};
const write = async () => {
  const { user, permissions } = getCtx();
  assertPermission(permissions, "POST", "hr:recruitment", user.isAdmin);
  const actor = await withActorEmployee(user);
  return { tenantId: user.tenantId, actorEmployeeId: actor.employeeId ?? null };
};

const id = z.union([z.string(), z.number()]);
const credential = z.string().min(4).max(128).describe("The kiosk access code or the remote link token");
const question = z.object({
  kind: z.enum(["MCQ", "WRITTEN"]),
  prompt: z.string(),
  points: z.coerce.number().int().optional(),
  options: z.array(z.object({ id: z.string().optional(), text: z.string() })).optional(),
  correctOptionId: z.string().nullable().optional(),
  sectionKey: z.string().max(40).nullable().optional().describe("The key of the section it belongs to, when the test has sections"),
});
const section = z.object({
  key: z.string().max(40),
  name: z.string().max(80),
  answerCount: z.coerce.number().int().nullable().optional().describe("The candidate answers any this many of the section; omit for all"),
  minCorrect: z.coerce.number().int().describe("How many of the section's questions must be correct"),
});

export function registerPreInterviewTestTools(server) {
  // ── HR: tests ──────────────────────────────────────────────────────────
  server.tool(
    "hr_pre_interview_tests_list",
    "List pre-interview tests (optionally for one job requisition or status) with question counts and attempt counts by status",
    {
      jobRequisitionId: id.optional(),
      status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
    },
    withToolError(async (args) => {
      const user = read();
      return json({ items: await svc.listTests({ tenantId: user.tenantId, ...args }) });
    }, "hr_pre_interview_tests_list"),
  );

  server.tool(
    "hr_pre_interview_test_get",
    "Get one pre-interview test with its questions and correct answers (HR view)",
    { testId: id },
    withToolError(async ({ testId }) => json(await svc.getTest({ tenantId: read().tenantId, testId })), "hr_pre_interview_test_get"),
  );

  server.tool(
    "hr_pre_interview_test_save",
    "Create a draft pre-interview test for a requisition, or replace a draft's details and questions. Published tests are read-only.",
    {
      testId: id.optional().describe("Omit to create a new draft"),
      jobRequisitionId: id.optional().describe("Required when creating"),
      title: z.string(),
      instructions: z.string().nullable().optional(),
      durationMinutes: z.coerce.number().int().optional(),
      passMarkPct: z.coerce.number().int().optional(),
      borderlinePct: z.coerce
        .number()
        .int()
        .nullable()
        .optional()
        .describe("Scores from this percentage up to the pass mark are borderline: interview, ask about weak topics (guide 6.1; usually 50). Null for none."),
      questions: z.array(question).optional(),
      sections: z
        .array(section)
        .max(20)
        .optional()
        .describe("Split the test into sections; the candidate passes when every section's minCorrect is met"),
      minCorrect: z.coerce
        .number()
        .int()
        .nullable()
        .optional()
        .describe("Without sections: how many questions of the whole test must be correct to pass"),
    },
    withToolError(async (args) => json(await svc.saveTest({ ...(await write()), ...args })), "hr_pre_interview_test_save"),
  );

  server.tool(
    "hr_pre_interview_test_duplicate",
    "Copy a test (any status) into a new draft for the same requisition",
    { testId: id },
    withToolError(async ({ testId }) => json(await svc.duplicateTest({ ...(await write()), testId })), "hr_pre_interview_test_duplicate"),
  );

  server.tool(
    "hr_pre_interview_test_publish",
    "Publish a draft test. It becomes the requisition's live test: applications then need to pass it before interview.",
    { testId: id },
    withToolError(async ({ testId }) => json(await svc.publishTest({ tenantId: (await write()).tenantId, testId })), "hr_pre_interview_test_publish"),
  );

  server.tool(
    "hr_pre_interview_test_archive",
    "Archive a test: unused codes stop working and the requisition's interview gate lifts",
    { testId: id },
    withToolError(async ({ testId }) => json(await svc.archiveTest({ tenantId: (await write()).tenantId, testId })), "hr_pre_interview_test_archive"),
  );

  server.tool(
    "hr_pre_interview_test_delete",
    "Delete a draft test",
    { testId: id },
    withToolError(async ({ testId }) => json(await svc.deleteDraftTest({ tenantId: (await write()).tenantId, testId })), "hr_pre_interview_test_delete"),
  );

  // ── HR: attempts ───────────────────────────────────────────────────────
  server.tool(
    "hr_pre_interview_attempts_list",
    "List pre-interview test attempts with candidate, role, status and score. Filter by status (comma-separated), application, requisition or test.",
    {
      status: z.string().optional(),
      applicationId: id.optional(),
      jobRequisitionId: id.optional(),
      testId: id.optional(),
      limit: z.coerce.number().int().positive().optional(),
    },
    withToolError(async (args) => json({ items: await svc.listAttempts({ tenantId: read().tenantId, ...args }) }), "hr_pre_interview_attempts_list"),
  );

  server.tool(
    "hr_pre_interview_attempt_get",
    "Get one attempt with every question, the candidate's answers and points (HR review)",
    { attemptId: id },
    withToolError(async ({ attemptId }) => json(await svc.getAttempt({ tenantId: read().tenantId, attemptId })), "hr_pre_interview_attempt_get"),
  );

  server.tool(
    "hr_pre_interview_test_issue",
    "Issue a one-time pre-interview test credential for an application: an access code for the on-site kiosk, or a token for a remote link. The credential is returned once and never again.",
    {
      applicationId: id,
      channel: z.enum(["KIOSK", "REMOTE"]),
      extraTimePct: z.coerce.number().int().min(0).max(50).optional().describe("Extra time agreed before the test, 0 to 50 percent (guide 6.1)"),
      retakeReason: z
        .string()
        .max(1000)
        .optional()
        .describe("Needed when the candidate took a test for the same type of job in the last 180 days"),
    },
    withToolError(async (args) => json(await svc.issueAttempt({ ...(await write()), ...args })), "hr_pre_interview_test_issue"),
  );

  server.tool(
    "hr_pre_interview_attempt_score",
    "Score the written answers of a submitted attempt; it then passes or fails against the pass mark",
    {
      attemptId: id,
      scores: z.array(z.object({ questionId: id, points: z.coerce.number().int() })),
      notes: z.string().optional(),
    },
    withToolError(async (args) => json(await svc.scoreAttempt({ ...(await write()), ...args })), "hr_pre_interview_attempt_score"),
  );

  server.tool(
    "hr_pre_interview_attempt_override",
    "Record why a candidate who failed (or whose code expired) should be interviewed anyway. Opens the interview gate.",
    {
      attemptId: id,
      reason: z.string(),
      weakTopics: z.array(z.string().max(120)).max(12).optional().describe("Required for a borderline result: topics the interviewer must ask about"),
    },
    withToolError(async (args) => json(await svc.overrideAttempt({ ...(await write()), ...args })), "hr_pre_interview_attempt_override"),
  );

  server.tool(
    "hr_pre_interview_attempt_revoke",
    "Revoke an unused or unfinished code or link",
    { attemptId: id },
    withToolError(async ({ attemptId }) => json(await svc.revokeAttempt({ tenantId: (await write()).tenantId, attemptId })), "hr_pre_interview_attempt_revoke"),
  );

  // ── Candidate (public) ─────────────────────────────────────────────────
  server.tool(
    "hr_kiosk_test_open",
    "Candidate: open a pre-interview test with an access code or link token. Shows the test summary, and the questions once started.",
    { credential },
    withToolError(async ({ credential }) => json(await svc.openForCandidate({ credential })), "hr_kiosk_test_open"),
  );

  server.tool(
    "hr_kiosk_test_start",
    "Candidate: start the timer and receive the questions",
    { credential },
    withToolError(async ({ credential }) => json(await svc.startForCandidate({ credential })), "hr_kiosk_test_start"),
  );

  server.tool(
    "hr_kiosk_test_answer",
    "Candidate: save one answer (a choice for multiple choice, text for a written question)",
    {
      credential,
      questionId: id,
      selectedOptionId: z.string().nullable().optional(),
      text: z.string().max(20000).nullable().optional(),
    },
    withToolError(async (args) => json(await svc.answerForCandidate(args)), "hr_kiosk_test_answer"),
  );

  server.tool(
    "hr_kiosk_test_submit",
    "Candidate: hand the test in",
    { credential },
    withToolError(async ({ credential }) => json(await svc.submitForCandidate({ credential })), "hr_kiosk_test_submit"),
  );
}
