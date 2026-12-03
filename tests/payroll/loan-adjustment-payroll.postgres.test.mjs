// LOAN-ADJUSTMENT-01 through the real payroll engine: an approved change for the run's month changes what the loan takes
// from that month's pay (skip → nothing, extra → instalment plus extra, payoff → what is left), and other months are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { setupPayroll, company, people, db, as } from "./fixtures.mjs";
import { processPayrollRun } from "../../src/services/payrollService.js";

const admin = async (sql, args = []) => {
  const c = new pg.Client({ connectionString: process.env.ASSESSMENT_TEST_ADMIN_URL });
  await c.connect();
  try {
    await c.query("SET session_replication_role = replica");
    return (await c.query(sql, args)).rows;
  } finally {
    await c.end();
  }
};
const calc = (runId) => as("EMPLOYEE", () => processPayrollRun(runId, people.EMPLOYEE.id, company));

test("an approved skip, extra payment or payoff for the run's month changes the loan deduction for that month only", { timeout: 300000 }, async () => {
  const { run } = await setupPayroll();
  const fresh = await db((tx) => tx.payrollRun.findFirst({ where: { id: run.id } }));
  const month = new Date(Date.UTC(fresh.periodStart.getUTCFullYear(), fresh.periodStart.getUTCMonth(), 1));
  const other = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
  const [{ id: loanId }] = await admin(
    `INSERT INTO loans ("tenantId", "employeeId", status, "principalMinor", "outstandingMinor", "monthlyInstallmentMinor", "tenureMonths", "disbursementDate", reason, kind, updated_at) VALUES ($1, $2, 'ACTIVE', 1200000, 1200000, 100000, 12, $3, 'adjustment test', 'LOAN', now()) RETURNING id`,
    [company, people.EMPLOYEE.id, fresh.periodStart],
  );
  const taken = async () => {
    await calc(run.id);
    return (await db((tx) => tx.loanRepayment.findMany({ where: { loanId, payrollRunId: run.id } }))).reduce((s, r) => s + r.amountMinor, 0);
  };
  const adjust = async (type, amountMinor, forMonth) => {
    await admin('DELETE FROM loan_adjustments WHERE "loanId" = $1', [loanId]);
    await admin(
      `INSERT INTO loan_adjustments (id, "tenantId", "loanId", "employeeId", type, method, "amountMinor", month, reason, status, "updatedAt") VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'test', 'APPROVED', now())`,
      [company, loanId, people.EMPLOYEE.id, type, type === 'SKIP_INSTALMENT' ? null : 'PAYROLL', amountMinor, forMonth],
    );
  };
  try {
    assert.equal(await taken(), 100000, "no change: the instalment");
    await adjust("SKIP_INSTALMENT", null, month);
    assert.equal(await taken(), 0, "a skipped month takes nothing");
    await adjust("EXTRA_PAYMENT", 50000, month);
    assert.equal(await taken(), 150000, "an extra payment joins the instalment");
    await adjust("EARLY_PAYOFF", null, month);
    assert.equal(await taken(), 1200000, "a payoff takes what is left");
    await adjust("SKIP_INSTALMENT", null, other);
    assert.equal(await taken(), 100000, "a change for another month does not touch this run");
  } finally {
    await admin('DELETE FROM loan_adjustments WHERE "loanId" = $1', [loanId]);
    await admin('DELETE FROM loan_repayments WHERE "loanId" = $1', [loanId]);
    await admin("DELETE FROM loans WHERE id = $1", [loanId]);
    await calc(run.id);
  }
});
