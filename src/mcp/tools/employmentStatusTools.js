// EMPLOYMENT-STATUS-01 — resigned, terminated, left or suspended, by approval. Rules and route are in
// services/employmentStatusChange.service.js; HR files (that is the HR verification) and Management decides.
import { z } from "zod";
import { withToolError } from "../utils/toolError.js";
import { requestEmploymentStatusChange, listEmploymentStatusChanges } from "../../services/employmentStatusChange.service.js";

const reply = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function registerEmploymentStatusTools(server) {
  server.tool(
    "hr_employment_status_request",
    "HR marks an employee resigned, terminated, left (stopped attending) or suspended from a date. Management decides. An exit ends the employment on the date (attendance and payroll follow); a suspension needs an end date and says whether it is paid",
    {
      employeeId: z.number().int().positive(),
      newStatus: z.enum(["RESIGNED", "TERMINATED", "LEFT", "SUSPENDED"]),
      effectiveDate: date.describe("Last working day for an exit; first day of a suspension"),
      endDate: date.optional().describe("Suspension only: the last suspended day"),
      paid: z.boolean().optional().describe("Suspension only: true = paid suspension"),
      reasonCategory: z.enum(["RESIGNATION", "MISCONDUCT", "PERFORMANCE", "ABSENCE", "INVESTIGATION", "OTHER"]),
      reason: z.string().trim().min(3).max(2000),
    },
    withToolError(async (args) => reply(await requestEmploymentStatusChange(args)), "hr_employment_status_request"),
  );
  server.tool(
    "hr_employment_status_list",
    "Employment status changes with their approval stage (HR and Management only)",
    { employeeId: z.number().int().positive().optional(), status: z.enum(["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"]).optional() },
    withToolError(async (args) => reply(await listEmploymentStatusChanges(args)), "hr_employment_status_list"),
  );
}
