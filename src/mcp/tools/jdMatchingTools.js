// src/mcp/tools/jdMatchingTools.js
//
// HR-REC-JD — detailed JD, CV-vs-JD match scores and candidate ranking.
//
// HR tools (hr_requisition_jd_*, hr_application_match_score,
// hr_requisition_ranking, hr_careers_portal_link) follow the recruitment
// conventions: verified user context, deny-by-default assertPermission on
// hr:recruitment, tenant from the verified claim.
//
// Portal tools (hr_portal_*) are PUBLIC: candidates have no ERP account. The
// gateway lists them as public MCP tools and HR's MCP context lets exactly these
// names run without a user (PUBLIC_CANDIDATE_TOOLS in ../context.js). The portal
// token is the capability: it is signed by this server and names one company;
// nothing else a caller sends can choose the tenant.

import { z } from "zod";
import { mcpCtx } from "../context.js";
import { assertPermission } from "../utils/assertPermission.js";
import { withToolError } from "../utils/toolError.js";
import * as svc from "../../services/jdMatching.service.js";
import * as templates from "../../services/jdTemplate.service.js";
import * as postings from "../../services/jobPostings.service.js";
import * as linkedInPage from "../../services/linkedInPage.service.js";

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
const portalToken = z.string().min(10).max(200).describe("The company careers-portal token from the link");
const list = z.array(z.string()).optional();
const criteria = z.object({
  summary: z.string().nullable().optional(),
  education: z
    .object({
      minimumLevel: z.string().nullable().optional(),
      fields: list,
      required: z.boolean().optional(),
      notes: z.string().nullable().optional(),
    })
    .optional(),
  experience: z
    .object({
      minYears: z.coerce.number().nullable().optional(),
      maxYears: z.coerce.number().nullable().optional(),
      areas: list,
      required: z.boolean().optional(),
      notes: z.string().nullable().optional(),
    })
    .optional(),
  skills: z.object({ mustHave: list, niceToHave: list }).optional(),
});
const weights = z.object({
  skills: z.coerce.number(),
  experience: z.coerce.number(),
  education: z.coerce.number(),
});

// HR-REC-KIOSK — the pre-interview test kept with a JD template.
const kioskTest = z.object({
  title: z.string().max(200),
  instructions: z.string().max(4000).nullable().optional(),
  durationMinutes: z.coerce.number().int().optional(),
  passMarkPct: z.coerce.number().int().optional(),
  questions: z
    .array(
      z.object({
        kind: z.enum(["MCQ", "WRITTEN"]),
        prompt: z.string(),
        points: z.coerce.number().int().optional(),
        options: z.array(z.object({ id: z.string().optional(), text: z.string() })).optional(),
        correctOptionId: z.string().nullable().optional(),
        sectionKey: z.string().max(40).nullable().optional(),
      }),
    )
    .max(100),
  sections: z
    .array(
      z.object({
        key: z.string().max(40),
        name: z.string().max(80),
        answerCount: z.coerce.number().int().nullable().optional(),
        minCorrect: z.coerce.number().int(),
      }),
    )
    .max(20)
    .optional(),
  minCorrect: z.coerce.number().int().nullable().optional(),
});

const text = z.string().max(3000).nullable().optional();
const lines = z.array(z.string().max(300)).max(25).optional();
// The JD in the company template, added manually in the requisition form.
const jdDocument = z.object({
  aboutUs: text,
  overview: text,
  responsibilities: lines,
  technicalSkills: z
    .array(z.object({ skill: z.string().max(120), requirement: z.string().max(200).nullable().optional() }))
    .max(30)
    .optional(),
  preferredSkills: lines,
  qualifications: z
    .object({
      educationLevel: z.string().max(40).nullable().optional(),
      educationFields: z.array(z.string().max(120)).max(10).optional(),
      minYears: z.coerce.number().nullable().optional(),
      maxYears: z.coerce.number().nullable().optional(),
      items: lines,
    })
    .optional(),
  softSkills: lines,
  kpis: lines,
  details: z.record(z.string(), z.string().max(160).nullable()).optional(),
  offer: lines,
});

const docFile = z
  .object({
    fileName: z.string().max(200),
    mimeType: z.string().max(120).optional(),
    base64Content: z.string().max(7_500_000),
  })
  .describe("A PDF, Word file or image from the user's computer (base64, 5 MB at most)");
// The DAM file a JD was parsed from (hr_jd_parse returns it).
const source = z.object({ mediaId: id, fileName: z.string().max(255).optional() });

export function registerJdMatchingTools(server) {
  // ── HR: JD and criteria ────────────────────────────────────────────────
  server.tool(
    "hr_requisition_jd_get",
    "Get a requisition's detailed JD document, the education / experience / skills criteria read from it, and the score weights",
    { requisitionId: id },
    withToolError(async ({ requisitionId }) => json(await svc.getJd({ tenantId: tenantFor("GET"), requisitionId })), "hr_requisition_jd_get"),
  );

  server.tool(
    "hr_requisition_jd_attach",
    "Attach (or replace) the detailed JD document (a DAM asset) on a requisition; AI reads it and proposes criteria for HR to review",
    {
      requisitionId: id,
      mediaId: id.optional().describe("An asset-library document the user picked"),
      file: z
        .object({
          fileName: z.string().max(200),
          mimeType: z.string().max(120).optional(),
          base64Content: z.string().max(7_500_000),
        })
        .optional()
        .describe("A PDF or Word file from the user's computer (base64, 5 MB at most)"),
    },
    withToolError(
      async ({ requisitionId, mediaId, file }) =>
        json(await svc.attachJd({ tenantId: tenantFor("POST"), requisitionId, mediaId, file })),
      "hr_requisition_jd_attach",
    ),
  );

  server.tool(
    "hr_requisition_jd_criteria_save",
    "Save HR's reviewed JD criteria and score weights (skills / experience / education, adding up to 100); confirm marks them ready for scoring",
    { requisitionId: id, criteria: criteria.optional(), weights: weights.optional(), confirm: z.boolean().optional() },
    withToolError(
      async ({ requisitionId, criteria: c, weights: w, confirm }) =>
        json(await svc.saveCriteria({ tenantId: tenantFor("POST"), requisitionId, criteria: c, weights: w, confirm: confirm ?? true })),
      "hr_requisition_jd_criteria_save",
    ),
  );

  server.tool(
    "hr_requisition_jd_document_save",
    "Save the job description HR added manually in the company template (about us, overview, responsibilities, technical skills, qualifications, soft skills, KPIs, job details, offer); its screening criteria are derived and confirmed",
    { requisitionId: id, document: jdDocument, weights: weights.optional(), source: source.optional() },
    withToolError(
      async ({ requisitionId, document, weights: w, source: src }) =>
        json(await svc.saveJdDocument({ tenantId: tenantFor("POST"), requisitionId, document, weights: w, source: src })),
      "hr_requisition_jd_document_save",
    ),
  );

  // HR-REC-POST: what the company website's careers page shows besides the JD.
  server.tool(
    "hr_requisition_career_details_save",
    "Save what the company website's careers page shows for a requisition besides its JD: employment type, experience level, work mode, location, shift timings, an optional salary range and a closing date. Send null to clear.",
    {
      requisitionId: id,
      careerDetails: z
        .object({
          employmentType: z.string().max(20).nullable().optional(),
          experienceLevel: z.string().max(20).nullable().optional(),
          workMode: z.string().max(20).nullable().optional(),
          location: z.string().max(120).nullable().optional(),
          shiftTimings: z.array(z.string().max(80)).max(6).optional(),
          salary: z
            .object({
              min: z.coerce.number().nullable().optional(),
              max: z.coerce.number().nullable().optional(),
              currency: z.string().max(3).optional(),
              period: z.string().max(10).optional(),
              show: z.boolean().optional(),
            })
            .nullable()
            .optional(),
          closingDate: z.string().max(30).nullable().optional(),
        })
        .nullable(),
    },
    withToolError(
      async ({ requisitionId, careerDetails }) =>
        json(await svc.saveCareerDetails({ tenantId: tenantFor("POST"), requisitionId, careerDetails })),
      "hr_requisition_career_details_save",
    ),
  );

  // HR-REC-POST: where a requisition is posted (website, LinkedIn, Indeed).
  const channel = z.enum(["website", "linkedin", "indeed"]);
  const actor = () => getCtx().user?.employeeId ?? null;

  server.tool(
    "hr_requisition_channels_save",
    "Save where a requisition is posted once it is POSTED: website (the careers page), linkedin (a feed post HR shares) and/or indeed (the Indeed job feed). On an already-posted requisition a newly ticked website/indeed listing goes out and an unticked one comes down.",
    { requisitionId: id, channels: z.array(channel).max(3) },
    withToolError(
      async ({ requisitionId, channels }) =>
        json(await postings.saveRequisitionChannels({ tenantId: tenantFor("POST"), requisitionId, channels })),
      "hr_requisition_channels_save",
    ),
  );

  server.tool(
    "hr_requisition_postings_get",
    "Where a requisition is posted: one line per channel with its status (PLANNED, LIVE, EXPIRED, WAITING, TO_DO, POSTED, STILL_UP, TAKEN_DOWN, NOT_POSTED), the post link, who posted it and when.",
    { requisitionId: id },
    withToolError(
      async ({ requisitionId }) =>
        json(await postings.getRequisitionPostings({ tenantId: tenantFor("GET"), requisitionId })),
      "hr_requisition_postings_get",
    ),
  );

  server.tool(
    "hr_requisition_posting_record",
    "Record that HR shared a POSTED requisition on LinkedIn: the link to the LinkedIn post. The requisition then shows it as posted, with who posted it.",
    { requisitionId: id, channel: z.literal("linkedin"), url: z.string().min(10).max(600) },
    withToolError(
      async ({ requisitionId, channel: ch, url }) =>
        json(
          await postings.recordPosting({ tenantId: tenantFor("POST"), requisitionId, channel: ch, url, employeeId: actor() }),
        ),
      "hr_requisition_posting_record",
    ),
  );

  server.tool(
    "hr_requisition_linkedin_draft_save",
    "Save the LinkedIn post HR is preparing for a requisition: the caption (up to 3,000 characters, null to clear) and an optional image — a DAM image { mediaId, fileName, mimeType }, null to remove it, or upload a new PNG/JPG/WebP/GIF (base64, up to 5 MB), stored in DAM under the requisition.",
    {
      requisitionId: id,
      caption: z.string().max(6000).nullable().optional(),
      image: z
        .object({ mediaId: id, fileName: z.string().max(200).optional(), mimeType: z.string().max(80).optional() })
        .nullable()
        .optional(),
      upload: z
        .object({
          fileName: z.string().max(200),
          mimeType: z.string().max(80),
          base64Content: z.string().max(7_200_000),
        })
        .optional(),
    },
    withToolError(
      async ({ requisitionId, caption, image, upload }) =>
        json(await postings.saveLinkedInDraft({ tenantId: tenantFor("POST"), requisitionId, caption, image, upload })),
      "hr_requisition_linkedin_draft_save",
    ),
  );

  // ── HR: the company's LinkedIn page (one-click posting) ────────────────
  server.tool(
    "hr_linkedin_page_status",
    "Whether the company's LinkedIn page is connected for one-click posting: configured (the LinkedIn app's keys are set), connected, the page, its expiry and who connected it. Never returns tokens.",
    {},
    withToolError(async () => json(await linkedInPage.getStatus({ tenantId: tenantFor("GET") })), "hr_linkedin_page_status"),
  );

  server.tool(
    "hr_linkedin_connect_start",
    "Start connecting the company's LinkedIn page: returns the LinkedIn sign-in link. Sign in as an admin of the page; LinkedIn returns to the ERP with a code for hr_linkedin_connect_finish.",
    {},
    withToolError(
      async () =>
        json(await linkedInPage.startConnect({ tenantId: tenantFor("POST"), employeeId: getCtx().user?.employeeId })),
      "hr_linkedin_connect_start",
    ),
  );

  server.tool(
    "hr_linkedin_connect_finish",
    "Finish connecting the LinkedIn page with the code and state LinkedIn returned to the ERP.",
    { code: z.string().min(1).max(2000), state: z.string().min(1).max(200) },
    withToolError(
      async ({ code, state }) =>
        json(
          await linkedInPage.finishConnect({
            tenantId: tenantFor("POST"),
            code,
            state,
            employeeId: getCtx().user?.employeeId,
          }),
        ),
      "hr_linkedin_connect_finish",
    ),
  );

  server.tool(
    "hr_linkedin_page_choose",
    "Choose which of the connected account's LinkedIn pages job posts go to.",
    { organizationUrn: z.string().regex(/^urn:li:organization:\d+$/) },
    withToolError(
      async ({ organizationUrn }) =>
        json(await linkedInPage.choosePage({ tenantId: tenantFor("POST"), organizationUrn })),
      "hr_linkedin_page_choose",
    ),
  );

  server.tool(
    "hr_linkedin_disconnect",
    "Disconnect the company's LinkedIn page; its stored tokens are deleted.",
    {},
    withToolError(async () => json(await linkedInPage.disconnect({ tenantId: tenantFor("POST") })), "hr_linkedin_disconnect"),
  );

  server.tool(
    "hr_requisition_linkedin_publish",
    "Publish the requisition's prepared LinkedIn post (saved caption and optional PNG/JPG/GIF image) to the connected company page, and record it under Where it's posted. The requisition must be posted.",
    { requisitionId: id },
    withToolError(
      async ({ requisitionId }) =>
        json(
          await linkedInPage.publish({
            tenantId: tenantFor("POST"),
            requisitionId,
            employeeId: getCtx().user?.employeeId,
          }),
        ),
      "hr_requisition_linkedin_publish",
    ),
  );

  server.tool(
    "hr_requisition_posting_close",
    "Mark a recorded LinkedIn post as removed.",
    { requisitionId: id, postingId: id },
    withToolError(
      async ({ requisitionId, postingId }) =>
        json(await postings.closePosting({ tenantId: tenantFor("POST"), requisitionId, postingId })),
      "hr_requisition_posting_close",
    ),
  );

  // ── HR: parse an uploaded JD into the template ─────────────────────────
  server.tool(
    "hr_jd_parse",
    "Upload a job description document (PDF, Word or an image) to DAM, read it with DAM's OCR and organise it into the company JD template so HR can review and edit every field. Saves nothing on a requisition or template.",
    { file: docFile },
    withToolError(async ({ file }) => json(await svc.parseJdUpload({ tenantId: tenantFor("POST"), file })), "hr_jd_parse"),
  );

  // ── HR: saved JD templates ─────────────────────────────────────────────
  server.tool(
    "hr_jd_template_list",
    "List the company's saved job description templates, newest first; search matches the name or description",
    { search: z.string().max(120).optional() },
    withToolError(
      async ({ search }) => json(await templates.listTemplates({ tenantId: tenantFor("GET"), search })),
      "hr_jd_template_list",
    ),
  );

  server.tool(
    "hr_jd_template_get",
    "Get one saved job description template with all its template fields",
    { templateId: id },
    withToolError(
      async ({ templateId }) => json(await templates.getTemplate({ tenantId: tenantFor("GET"), id: templateId })),
      "hr_jd_template_get",
    ),
  );

  server.tool(
    "hr_jd_template_create",
    "Save a new job description template (company JD template fields and score weights: skills / experience / education, adding up to 100); the name must be unique in the company",
    {
      name: z.string().max(120),
      description: z.string().max(500).nullable().optional(),
      document: jdDocument,
      source: source.optional(),
      weights: weights.optional(),
      kioskTest: kioskTest.nullable().optional().describe("Pre-interview test kept with the template; null for none"),
    },
    withToolError(
      async ({ name, description, document, source: src, weights: w, kioskTest: test }) =>
        json(
          await templates.createTemplate({
            tenantId: tenantFor("POST"),
            name,
            description,
            document,
            source: src,
            weights: w,
            kioskTest: test,
          }),
        ),
      "hr_jd_template_create",
    ),
  );

  server.tool(
    "hr_jd_template_update",
    "Edit a saved job description template: its name, description, template fields, score weights and/or pre-interview test",
    {
      templateId: id,
      name: z.string().max(120).optional(),
      description: z.string().max(500).nullable().optional(),
      document: jdDocument.optional(),
      source: source.nullable().optional(),
      weights: weights.optional(),
      kioskTest: kioskTest.nullable().optional().describe("Pre-interview test kept with the template; null removes it"),
    },
    withToolError(
      async ({ templateId, name, description, document, source: src, weights: w, kioskTest: test }) =>
        json(
          await templates.updateTemplate({
            tenantId: tenantFor("PUT"),
            id: templateId,
            name,
            description,
            document,
            source: src,
            weights: w,
            kioskTest: test,
          }),
        ),
      "hr_jd_template_update",
    ),
  );

  server.tool(
    "hr_jd_template_delete",
    "Delete a saved job description template. Requisitions already created from it keep their own copy.",
    { templateId: id },
    withToolError(
      async ({ templateId }) => json(await templates.deleteTemplate({ tenantId: tenantFor("DELETE"), id: templateId })),
      "hr_jd_template_delete",
    ),
  );

  // ── HR: scoring and ranking ────────────────────────────────────────────
  server.tool(
    "hr_application_match_score",
    "Score one application's CV against its requisition's JD criteria now (0-100 overall, with a per-section breakdown)",
    { applicationId: id },
    withToolError(
      async ({ applicationId }) => json(await svc.scoreApplication({ tenantId: tenantFor("POST"), applicationId })),
      "hr_application_match_score",
    ),
  );

  server.tool(
    "hr_requisition_match_score_all",
    "Score every open application of a requisition against its JD criteria (onlyUnscored skips ones already scored)",
    { requisitionId: id, onlyUnscored: z.boolean().optional() },
    withToolError(
      async ({ requisitionId, onlyUnscored }) =>
        json(await svc.scoreRequisition({ tenantId: tenantFor("POST"), requisitionId, onlyUnscored: Boolean(onlyUnscored) })),
      "hr_requisition_match_score_all",
    ),
  );

  server.tool(
    "hr_requisition_ranking",
    "Candidates for a requisition ranked by how well their CV matches the JD, with each one's section scores and reasons",
    { requisitionId: id },
    withToolError(
      async ({ requisitionId }) => json(await svc.rankApplications({ tenantId: tenantFor("GET"), requisitionId })),
      "hr_requisition_ranking",
    ),
  );

  server.tool(
    "hr_careers_portal_link",
    "Get the company's temporary careers-portal token; candidates use the link to see POSTED jobs and apply with a CV",
    {},
    withToolError(async () => json({ token: svc.portalToken(tenantFor("GET")) }), "hr_careers_portal_link"),
  );

  // ── Candidate portal (public) ──────────────────────────────────────────
  server.tool(
    "hr_portal_jobs_list",
    "Careers portal: list the company's open (posted) jobs: those for the careers page, or with channel 'indeed' those for the Indeed job feed",
    {
      token: portalToken,
      channel: z.enum(["website", "indeed"]).optional().describe("Which list: website (default) or indeed"),
    },
    withToolError(
      async ({ token, channel }) => json(await svc.listPortalJobs({ token, channel })),
      "hr_portal_jobs_list",
    ),
  );

  server.tool(
    "hr_portal_job_get",
    "Careers portal: one open job's details, by id or by the website's slug",
    { token: portalToken, jobId: id.optional(), slug: z.string().max(120).optional() },
    withToolError(
      async ({ token, jobId, slug }) => json(await svc.getPortalJob({ token, jobId, slug })),
      "hr_portal_job_get",
    ),
  );

  server.tool(
    "hr_portal_apply",
    "Careers portal: apply for an open job with your details and CV (PDF or Word, base64, 5 MB at most); the website also sends links, expected salary, availability, work history and an optional portfolio and cover letter (3 MB each, 8 MB in all)",
    {
      token: portalToken,
      jobId: id.optional(),
      slug: z.string().max(120).optional(),
      source: z.string().max(20).optional().describe("Where the applicant came from: website, linkedin or indeed"),
      details: z
        .object({
          linkedInUrl: z.string().max(500).optional(),
          portfolioUrl: z.string().max(500).optional(),
          expectedSalary: z.coerce.number().optional(),
          availableFrom: z.string().max(30).optional(),
          academics: z.string().max(300).optional(),
          certifications: z.string().max(300).optional(),
          skills: z.string().max(500).optional(),
          employmentHistory: z
            .array(
              z.object({
                employer: z.string().max(200).optional(),
                title: z.string().max(200).optional(),
                duration: z.string().max(100).optional(),
              }),
            )
            .max(10)
            .optional(),
        })
        .optional(),
      // HR-REC-GUIDE B4: Form F2. Send it and the starred answers and both
      // confirmations become required; a "NO" on hours or location flags the
      // application for HR to look at. It never rejects.
      guide: z
        .object({
          city: z.string().max(80).optional(),
          heardFrom: z.string().max(60).optional(),
          referredBy: z.string().max(120).optional(),
          noticePeriod: z.string().max(40).optional(),
          earliestStart: z.string().max(30).optional(),
          canWorkHours: z.enum(["YES", "NO"]).optional(),
          canWorkHoursComment: z.string().max(300).optional(),
          canWorkLocation: z.enum(["YES", "NO"]).optional(),
          canWorkLocationComment: z.string().max(300).optional(),
          answerOne: z.string().max(2000).optional(),
          answerTwo: z.string().max(2000).optional(),
          adjustments: z.string().max(600).optional(),
          confirmTrue: z.boolean().optional(),
          privacyConsent: z.boolean().optional(),
          talentPool: z.boolean().optional(),
          aiOptOut: z.boolean().optional().describe("Do not use an AI service to read my resume"),
        })
        .optional()
        .describe("Form F2 answers: the job's applicationForm says which questions to show"),
      attachments: z
        .array(
          z.object({
            kind: z.enum(["PORTFOLIO", "COVER_LETTER"]),
            file: z.object({
              fileName: z.string().max(200),
              mimeType: z.string().max(120).optional(),
              base64Content: z.string().max(4_500_000),
            }),
          }),
        )
        .max(2)
        .optional(),
      firstName: z.string().max(80),
      lastName: z.string().max(80).optional(),
      email: z.string().max(160),
      phone: z.string().max(40).optional(),
      location: z.string().max(120).optional(),
      coverNote: z.string().max(2000).optional(),
      file: z.object({
        fileName: z.string().max(200),
        mimeType: z.string().max(120).optional(),
        base64Content: z.string().max(7_500_000),
      }),
    },
    withToolError(async (args) => json(await svc.applyThroughPortal(args)), "hr_portal_apply"),
  );
}
