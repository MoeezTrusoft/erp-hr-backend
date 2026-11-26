// src/mcp/tools/developerOnboardingTools.js — SDLC P8-R24 onboarding and skills.
//
// Three tools on the existing hr:onboarding permission (getCtx → assertPermission
// → service(..., user.tenantId), like the other onboarding tools):
//   hr_onboarding_developer_ensure — developer joins a project → one checklist (POST)
//   hr_onboarding_mentor_queue     — developers waiting for a mentor + skill-ranked suggestions (GET)
//   hr_onboarding_mentor_claim     — a mentor takes a waiting developer (POST, 409 when taken)
import { z } from "zod";
import { mcpCtx as mcpRequestContext } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import { runMcpIdempotent } from "../../middlewares/idempotency.middleware.js";
import {
  ensureDeveloperOnboarding,
  getMentorQueue,
  claimMentor,
} from "../../services/developerOnboarding.service.js";

function getCtx() {
  const ctx = mcpRequestContext.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}
const actorOf = (user) => user?.userId ?? user?.id ?? null;
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data }) }] });
const idempotencyKey = z.string().max(200).optional()
  .describe("Optional idempotency key. Repeat the same value to safely retry without a second effect.");

export function registerDeveloperOnboardingTools(server) {
  server.tool(
    "hr_onboarding_developer_ensure",
    "A developer joined a project: create the software_developer onboarding checklist for that project, or return the existing one (one per employee and project). Returns { created, checklist, starterTask } where starterTask is the checklist item that points to the PM starter task.",
    {
      employeeId: z.union([z.number(), z.string()]).describe("Employee id of the developer (Number()-coerced server-side)"),
      projectRef: z.string().min(1).max(100).describe("Project reference, e.g. the PM project UUID"),
      projectName: z.string().max(150).optional().describe("Project name used in the checklist title"),
      startDate: z.string().optional().describe("ISO 8601 date the developer starts on the project (default today)"),
      idempotencyKey,
    },
    withToolError(async ({ idempotencyKey: key, ...args }) => {
      const ctx = getCtx();
      const { user, permissions } = ctx;
      assertPermission(permissions, "POST", "hr:onboarding", user.isAdmin);
      const { value } = await runMcpIdempotent({
        toolName: "hr_onboarding_developer_ensure", idempotencyKey: key, ctx,
        run: () => ensureDeveloperOnboarding(args, user.tenantId, actorOf(user)),
      });
      return ok(value);
    }, "hr_onboarding_developer_ensure")
  );

  server.tool(
    "hr_onboarding_mentor_queue",
    "Mentor queue: developer onboarding checklists that have no mentor yet (oldest first), each with up to 5 mentor suggestions ranked by matching HR skills (verified skills count double) and fewest current mentees. Returns { items:[{ checklistId, employeeId, name, waitingSince, skills, suggestions:[{ employeeId, name, matchedSkills, score, currentMentees }] }], count }.",
    {
      skills: z.array(z.string().min(1).max(100)).max(20).optional()
        .describe("Skill names the mentor should have (default: the new developer's own HR skills)"),
      limit: z.number().int().min(1).max(50).optional().describe("Queue items to return (default 20, max 50)"),
    },
    withToolError(async (args) => {
      const { user, permissions } = getCtx();
      assertPermission(permissions, "GET", "hr:onboarding", user.isAdmin);
      return ok(await getMentorQueue(args, user.tenantId));
    }, "hr_onboarding_mentor_queue")
  );

  server.tool(
    "hr_onboarding_mentor_claim",
    "Assign a mentor to a developer from the mentor queue. Repeating the same mentor is a no-op (alreadyAssigned true); a different mentor when one is already assigned is refused with 409.",
    {
      checklistId: z.union([z.number(), z.string()]).describe("Developer onboarding checklist id from the mentor queue"),
      mentorEmployeeId: z.union([z.number(), z.string()]).describe("Employee id of the mentor"),
      idempotencyKey,
    },
    withToolError(async ({ idempotencyKey: key, ...args }) => {
      const ctx = getCtx();
      const { user, permissions } = ctx;
      assertPermission(permissions, "POST", "hr:onboarding", user.isAdmin);
      const { value } = await runMcpIdempotent({
        toolName: "hr_onboarding_mentor_claim", idempotencyKey: key, ctx,
        run: () => claimMentor(args, user.tenantId, actorOf(user)),
      });
      return ok(value);
    }, "hr_onboarding_mentor_claim")
  );
}
