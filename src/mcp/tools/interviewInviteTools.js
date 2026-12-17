// HR-REC-INVITE — automated interview invitations (interviewScheduling.service.js).
//
// HR tools need hr:recruitment. The two candidate tools (hr_interview_invite_open
// and _book) are PUBLIC: the candidate has no ERP account, the gateway lists
// them as public MCP tools, and HR's MCP context lets exactly these names run
// without a user (PUBLIC_INVITE_TOOLS in ../context.js). The private link token
// passed as `credential` is the authorization and is checked on every call.
import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import * as svc from "../../services/interviewScheduling.service.js";

function getCtx() {
  const ctx = mcpCtx.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

const userFor = (method) => {
  const { user, permissions } = getCtx();
  assertPermission(permissions, method, "hr:recruitment", user.isAdmin);
  return user;
};

const id = z.coerce.number().int().positive();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const interviewType = z.enum(svc.INTERVIEW_TYPES);
const appOrigin = z.string().max(200).optional().describe("The ERP web address the candidate link should open (the page's own origin)");
const credential = z.string().min(20).max(200).describe("The private token from the invitation link");

export function registerInterviewInviteTools(server) {
  server.tool(
    "hr_interview_slots_find",
    "AI interview scheduler: times when all chosen interviewers and the candidate are free, read from everyone's real calendar (shifts, work schedules, approved leave, holidays, interviews already booked, slots held by open invitations). Returns the best few with a reason each, plus each interviewer's day-by-day availability.",
    {
      applicationId: id,
      interviewerIds: z.array(id).min(1).max(svc.MAX_INTERVIEWERS),
      durationMinutes: z.coerce.number().int().min(15).max(240).optional(),
      interviewType: interviewType.optional(),
      from: day.optional().describe("First day to search (company time zone); default tomorrow"),
      to: day.optional().describe(`Last day to search; at most ${svc.MAX_RANGE_DAYS} days`),
      count: z.coerce.number().int().min(1).max(svc.MAX_OFFER).optional(),
    },
    withToolError(
      async (args) => json({ success: true, data: await svc.findSlots({ ...args, tenantId: userFor("GET").tenantId }) }),
      "hr_interview_slots_find",
    ),
  );

  server.tool(
    "hr_interview_invite_send",
    "Invite a candidate to an interview: offers up to 5 slots, emails the candidate a private pick-a-slot link and returns the link. Each slot is re-checked against everyone's calendar first. Replaces the application's open invitation, if any.",
    {
      applicationId: id,
      interviewerIds: z.array(id).min(1).max(svc.MAX_INTERVIEWERS),
      durationMinutes: z.coerce.number().int().min(15).max(240),
      interviewType: interviewType.optional(),
      location: z.string().max(300).nullable().optional(),
      slots: z.array(z.object({ start: z.string(), reason: z.string().max(240).nullable().optional() })).min(1).max(svc.MAX_OFFER),
      message: z.string().max(2000).nullable().optional().describe("A personal note for the candidate"),
      expiresInDays: z.coerce.number().int().min(1).max(14).optional(),
      roundId: id.nullable().optional().describe("The round of the requisition's interview plan this invitation is for (HR-REC-ROUNDS)"),
      appOrigin,
    },
    withToolError(async (args) => {
      const user = userFor("POST");
      const data = await svc.sendInvite({ ...args, tenantId: user.tenantId, userId: user.userId ?? null });
      return json({ success: true, data });
    }, "hr_interview_invite_send"),
  );

  server.tool(
    "hr_interview_invites_list",
    "Interview invitations with their offered slots, email result and booking (newest first).",
    {
      applicationId: id.optional(),
      jobRequisitionId: id.optional(),
      status: z.enum(["OPEN", "SENT", "BOOKED", "CANCELLED", "EXPIRED"]).optional(),
    },
    withToolError(
      async (args) => json({ success: true, data: await svc.listInvites({ ...args, tenantId: userFor("GET").tenantId }) }),
      "hr_interview_invites_list",
    ),
  );

  server.tool(
    "hr_interview_invite_resend",
    "Email an open invitation again with a new link (the old link stops working). Returns the new link.",
    { inviteId: id, appOrigin },
    withToolError(
      async ({ inviteId, appOrigin: origin }) =>
        json({ success: true, data: await svc.resendInvite({ tenantId: userFor("PUT").tenantId, inviteId, appOrigin: origin }) }),
      "hr_interview_invite_resend",
    ),
  );

  server.tool(
    "hr_interview_invite_cancel",
    "Withdraw an open invitation: its link stops working and its slots are released.",
    { inviteId: id },
    withToolError(
      async ({ inviteId }) => json({ success: true, data: await svc.cancelInvite({ tenantId: userFor("PUT").tenantId, inviteId }) }),
      "hr_interview_invite_cancel",
    ),
  );

  server.tool(
    "hr_interview_calendar",
    "Interview calendar: booked interviews, slots offered in open invitations and approved leave between two days (company time zone), optionally for one interviewer.",
    { from: day, to: day, employeeId: id.optional() },
    withToolError(
      async (args) => json({ success: true, data: await svc.interviewCalendar({ ...args, tenantId: userFor("GET").tenantId }) }),
      "hr_interview_calendar",
    ),
  );

  // ── Candidate (public) ─────────────────────────────────────────────────
  server.tool(
    "hr_interview_invite_open",
    "Candidate: open an interview invitation from its private link. Shows the role, the interview and which offered times are still free.",
    { credential },
    withToolError(async ({ credential: token }) => json(await svc.openInvite({ credential: token })), "hr_interview_invite_open"),
  );

  server.tool(
    "hr_interview_invite_book",
    "Candidate: book one of the offered interview times. Creates the interview and emails a confirmation.",
    { credential, start: z.string().max(40) },
    withToolError(async ({ credential: token, start }) => json(await svc.bookInvite({ credential: token, start })), "hr_interview_invite_book"),
  );
}
