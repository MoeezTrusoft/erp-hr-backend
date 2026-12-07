// APPROVAL-EVIDENCE-01 — photos and videos on any approval request. The checks (who may add, view or remove, the
// limits, the open/closed request) are in services/approval/evidence.service.js; the Approval Centre grants apply.
import { z } from "zod";
import { withToolError } from "../utils/toolError.js";
import {
  startEvidenceUpload,
  completeEvidenceUpload,
  listEvidence,
  evidenceUrl,
  removeEvidence,
} from "../../services/approval/evidence.service.js";

const approvalRef = z.string().uuid().describe("The approval request (approvalRef from the Approval Centre)");
const evidenceId = z.string().uuid();
const reply = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

export function registerApprovalEvidenceTools(server) {
  server.tool(
    "hr_approval_evidence_upload_start",
    "Start adding a photo (JPG, PNG, WEBP, HEIC; up to 10 MB) or a video (MP4, MOV, WEBM; up to 200 MB and 2 minutes) to an open approval request, at most 10 per request. The employee, the filer, the line manager and HR may add; Management views only. Returns presigned part URLs: PUT each part, then call hr_approval_evidence_upload_complete with the ETags",
    {
      approvalRef,
      fileName: z.string().trim().min(1).max(255),
      mimeType: z.string().min(3).max(100),
      sizeBytes: z.number().int().positive(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      durationSec: z.number().int().positive().optional().describe("Video length in seconds (required for a video)"),
      capturedAt: z.string().datetime().optional().describe("When the device says the photo/video was taken"),
      caption: z.string().max(500).optional(),
    },
    withToolError(async (args) => reply(await startEvidenceUpload(args)), "hr_approval_evidence_upload_start"),
  );
  server.tool(
    "hr_approval_evidence_upload_complete",
    "Finish an evidence upload you started, with the ETag of every part; the file is recorded with the server time",
    {
      approvalRef,
      evidenceId,
      etags: z.array(z.object({ partNumber: z.number().int().positive(), etag: z.string().min(1).max(200) })).min(1).max(10000),
    },
    withToolError(async (args) => reply(await completeEvidenceUpload(args)), "hr_approval_evidence_upload_complete"),
  );
  server.tool(
    "hr_approval_evidence_list",
    "Photos and videos on an approval request, in the order they were added, with who added them, when and at which step (removed files stay listed as removed)",
    { approvalRef },
    withToolError(async (args) => reply(await listEvidence(args)), "hr_approval_evidence_list"),
  );
  server.tool(
    "hr_approval_evidence_url",
    "A short-lived link to view one photo or video on a request you can read",
    { approvalRef, evidenceId },
    withToolError(async (args) => reply(await evidenceUrl(args)), "hr_approval_evidence_url"),
  );
  server.tool(
    "hr_approval_evidence_remove",
    "Remove a photo or video you added, while no one else has acted on the request since; the record keeps it as removed",
    { approvalRef, evidenceId, reason: z.string().trim().min(3).max(500) },
    withToolError(async (args) => reply(await removeEvidence(args)), "hr_approval_evidence_remove"),
  );
}
