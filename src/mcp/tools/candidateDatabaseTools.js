// src/mcp/tools/candidateDatabaseTools.js
//
// HR-REC-CANDB — the central candidate database: list and search every
// candidate, open a profile with what the AI read from the CV, add a candidate
// from a CV, replace a CV, read a CV again and open it. Recruitment
// conventions: verified user context, deny-by-default assertPermission on
// hr:recruitment, tenant from the verified claim.

import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import * as svc from "../../services/candidateDatabase.service.js";
import * as sourcing from "../../services/talentSourcing.service.js";

function getCtx() {
  const ctx = mcpCtx.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

const tenantFor = (method) => {
  const { user, permissions } = getCtx();
  assertPermission(permissions, method, "hr:recruitment", user.isAdmin);
  return user.tenantId ?? null;
};

const id = z.union([z.string(), z.number()]);
const cvFile = z
  .object({
    fileName: z.string().min(1).max(200),
    mimeType: z.string().max(120).optional(),
    base64Content: z.string().min(1).describe("Base64 of the CV (PDF or Word), or a data: URI"),
  })
  .describe("The CV file");

export function registerCandidateDatabaseTools(server) {
  server.tool(
    "hr_candidate_database_list",
    "Central candidate database: every candidate, newest first, with what the AI read from their CV (current title, years of experience, highest education, top skills). Search matches names, contact details, skills, qualifications, job titles and companies; filters narrow by skill, CV status, source, minimum years and minimum education level.",
    {
      requisitionId: z
        .union([z.coerce.number().int().positive(), z.literal("none")])
        .optional()
        .describe("Only candidates who applied to this requisition; \"none\" for candidates who have not applied to any job"),
      search: z.string().max(200).optional(),
      skill: z.string().max(80).optional(),
      status: z.enum(["NONE", "PENDING", "PARSED", "FAILED"]).optional().describe("CV reading status"),
      source: z.string().max(60).optional(),
      minYears: z.coerce.number().min(0).max(70).optional(),
      education: z.string().max(40).optional().describe("Minimum education level, e.g. Bachelor's"),
      sort: z.enum(["newest", "oldest", "name", "experience"]).optional(),
      page: z.coerce.number().int().positive().optional(),
      pageSize: z.coerce.number().int().positive().max(100).optional(),
    },
    withToolError(async (args) => json({ success: true, data: await svc.listCandidates({ tenantId: tenantFor("GET"), ...args }) }), "hr_candidate_database_list"),
  );

  server.tool(
    "hr_candidate_profile_get",
    "One candidate's full profile: contact details, the CV as the AI read it (summary, work history, education, rated skills and competencies, certifications, languages, links), CV reading status, and the jobs they applied for.",
    { candidateId: id },
    withToolError(async ({ candidateId }) => json({ success: true, data: await svc.getCandidateProfile({ tenantId: tenantFor("GET"), candidateId }) }), "hr_candidate_profile_get"),
  );

  server.tool(
    "hr_candidate_add_from_cv",
    "Add a candidate to the database from their CV. The CV is read with AI first, so name, email and phone can come from it; any value given here wins. Refused when the email is already in the database (the existing candidateId is returned in the error).",
    {
      file: cvFile,
      firstName: z.string().max(80).optional(),
      lastName: z.string().max(80).optional(),
      email: z.string().max(160).optional(),
      phone: z.string().max(40).optional(),
      location: z.string().max(120).optional(),
      source: z.string().max(60).optional().describe("Where the candidate came from, e.g. Referral, Job fair"),
      notes: z.string().max(2000).optional(),
      requisitionId: z.coerce.number().int().positive().optional().describe("Add the candidate as an applicant to this requisition"),
    },
    withToolError(async (args) => json({ success: true, data: await svc.addCandidateFromCv({ tenantId: tenantFor("POST"), ...args }) }), "hr_candidate_add_from_cv"),
  );

  server.tool(
    "hr_candidate_cv_replace",
    "Upload a new CV for a candidate. It replaces the current CV and is read with AI straight away.",
    { candidateId: id, file: cvFile },
    withToolError(async ({ candidateId, file }) => json({ success: true, data: await svc.replaceCandidateCv({ tenantId: tenantFor("PUT"), candidateId, file }) }), "hr_candidate_cv_replace"),
  );

  server.tool(
    "hr_candidate_cv_parse",
    "Read a candidate's CV with AI again and update their profile. Without force, a CV whose text has not changed since the last successful reading is skipped.",
    { candidateId: id, force: z.boolean().optional() },
    withToolError(async ({ candidateId, force }) => json({ success: true, data: await svc.parseCandidateCv({ tenantId: tenantFor("PUT"), candidateId, force }) }), "hr_candidate_cv_parse"),
  );

  server.tool(
    "hr_candidate_cv_link",
    "A short-lived link to open or download a candidate's CV.",
    { candidateId: id },
    withToolError(async ({ candidateId }) => json({ success: true, data: await svc.candidateCvLink({ tenantId: tenantFor("GET"), candidateId }) }), "hr_candidate_cv_link"),
  );
}

// HR-REC-SOURCE — AI talent sourcing from the company's own candidate database.
export function registerTalentSourcingTools(server) {
  server.tool(
    "hr_requisition_source_candidates",
    "AI talent sourcing: candidates already in the company's database (CV read, not yet applied to this requisition) rated against its JD criteria, best fit first, each with a 0-100 fit, strengths, gaps and a reason. Needs the requisition's JD criteria.",
    {
      requisitionId: z.coerce.number().int().positive(),
      limit: z.coerce.number().int().positive().max(25).optional(),
    },
    withToolError(
      async ({ requisitionId, limit }) =>
        json({ success: true, data: await sourcing.sourceCandidates({ tenantId: tenantFor("GET"), requisitionId, limit }) }),
      "hr_requisition_source_candidates",
    ),
  );

  server.tool(
    "hr_requisition_add_sourced",
    "Add candidates from the database to a requisition as applicants (source: sourced). Each is scored against the JD in the background; candidates who already applied are skipped.",
    {
      requisitionId: z.coerce.number().int().positive(),
      candidateIds: z.array(z.coerce.number().int().positive()).min(1).max(50),
    },
    withToolError(
      async ({ requisitionId, candidateIds }) =>
        json({ success: true, data: await sourcing.addSourcedApplicants({ tenantId: tenantFor("POST"), requisitionId, candidateIds }) }),
      "hr_requisition_add_sourced",
    ),
  );
}
