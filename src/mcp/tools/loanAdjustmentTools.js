// LOAN-ADJUSTMENT-01 — change a running loan by approval: pay it off early, pay extra, skip an instalment, lower the
// instalment. No loan carries interest. Rules and route are in services/loanAdjustment.service.js.
import { z } from "zod";
import { withToolError } from "../utils/toolError.js";
import { requestLoanAdjustment, listLoanAdjustments } from "../../services/loanAdjustment.service.js";

const reply = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

export function registerLoanAdjustmentTools(server) {
  server.tool(
    "hr_loan_adjustment_request",
    "Ask to change a running loan: EARLY_PAYOFF or EXTRA_PAYMENT (method PAYROLL with a payroll month, or DIRECT), SKIP_INSTALMENT (a payroll month) or CHANGE_INSTALMENT (the new instalment). An employee asks for their own loan; HR files for an employee (that is the HR verification) and Management decides",
    {
      loanId: z.number().int().positive(),
      type: z.enum(["EARLY_PAYOFF", "EXTRA_PAYMENT", "SKIP_INSTALMENT", "CHANGE_INSTALMENT"]),
      method: z.enum(["PAYROLL", "DIRECT"]).optional().describe("Payments only: through payroll or recorded as received directly"),
      amountMinor: z.number().int().positive().optional().describe("Extra payment amount, or the new instalment, in minor units"),
      month: z.string().regex(/^\d{4}-\d{2}(-01)?$/).optional().describe("The payroll month (YYYY-MM) for a payroll payment or a skip"),
      reason: z.string().trim().min(3).max(2000),
    },
    withToolError(async (args) => reply(await requestLoanAdjustment(args)), "hr_loan_adjustment_request"),
  );
  server.tool(
    "hr_loan_adjustment_list",
    "Loan changes with their status and approval stage (an employee sees their own; HR and Management anyone's)",
    { loanId: z.number().int().positive().optional(), employeeId: z.number().int().positive().optional() },
    withToolError(async (args) => reply(await listLoanAdjustments(args)), "hr_loan_adjustment_list"),
  );
}
