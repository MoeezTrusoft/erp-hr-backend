// DAY-SHIFT-CHANGE-01 — a different shift (or a day off) for one employee on one day, by approval. The rules and the
// approval route are in services/dayShiftChangeRequest.service.js; the Approval Centre grants apply.
import { z } from "zod";
import { withToolError } from "../utils/toolError.js";
import { requestDayShiftChange, listDayShiftChanges } from "../../services/dayShiftChangeRequest.service.js";

const reply = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export function registerDayShiftChangeTools(server) {
  server.tool(
    "hr_day_shift_change_request",
    "Ask for a different shift (or a day off) on one day. An employee asks for their own day; HR files for an employee (that is the HR verification) and Management decides. The shift changes, and the day is re-evaluated, only on the final approval",
    {
      employeeId: z.number().int().positive().optional().describe("Leave out to ask for your own day (HR only for someone else)"),
      date,
      working: z.boolean().default(true).describe("false = a day off"),
      fromTime: clock.optional(),
      toTime: clock.optional().describe("An end before the start is an overnight shift"),
      templateId: z.number().int().positive().optional(),
      reasonCategory: z.enum(["BUSINESS_NEED", "PERSONAL", "OTHER"]),
      reason: z.string().trim().min(3).max(2000),
    },
    withToolError(async (args) => reply(await requestDayShiftChange(args)), "hr_day_shift_change_request"),
  );
  server.tool(
    "hr_day_shift_change_list",
    "Shift-change requests in a date range with their status and approval stage (HR sees anyone's, an employee only their own)",
    { from: date, to: date, employeeId: z.number().int().positive().optional() },
    withToolError(async (args) => reply(await listDayShiftChanges(args)), "hr_day_shift_change_list"),
  );
}
