// LOAN-ADJUSTMENT-01 — changes to a running loan, against PostgreSQL: the employee asks (or HR files), HR verifies and
// Management decides; a direct payment and a lower instalment are applied on the final approval, a payroll payment or skip
// is read by payroll for its month. No loan carries interest, so nothing changes what is owed, only when.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, db, as, people, company, act, activeLoan } from "../approval/fixtures.mjs";
const service = await import("../../src/services/loanAdjustment.service.js");
const { loanLineAmount } = await import("../../src/services/payrollService.js");
await setup();

const ask = (who, loanId, over = {}) =>
  as(who, () => service.requestLoanAdjustment({ loanId, type: "EXTRA_PAYMENT", method: "PAYROLL", amountMinor: 50000, month: "2027-02", reason: "Bonus received, paying a little more", ...over }));
const approvalOf = async (requestId) => {
  const a = await db((tx) => tx.hrApprovalRequest.findFirst({ where: { tenantId: company, kind: "LOAN_ADJUSTMENT", sourceRef: requestId } }));
  return { approvalRef: a.id, version: a.version, stage: a.stage };
};
const loanOf = (id) => db((tx) => tx.loan.findFirst({ where: { id } }));
const adjOf = (id) => db((tx) => tx.loanAdjustment.findFirst({ where: { id } }));
const approve = async (requestId) => {
  let row = await approvalOf(requestId);
  if (row.stage === "HR") row = await act("HR", row, "VERIFY");
  return act("MANAGEMENT", row, "APPROVE");
};

test("an extra payment through payroll: HR verifies, Management approves; nothing is taken until payroll reads it for that month", async () => {
  const loanId = await activeLoan(1200000, 100000);
  const asked = await ask("EMPLOYEE", loanId);
  assert.equal(asked.pendingApproval, true);
  let row = await approvalOf(asked.requestId);
  assert.equal(row.stage, "HR", "the employee's own request lands at HR verification");
  await assert.rejects(ask("EMPLOYEE", loanId, { month: "2027-03" }), /already waiting/);
  row = await act("HR", row, "VERIFY");
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");
  const adj = await adjOf(asked.requestId);
  assert.deepEqual([adj.status, adj.type, adj.method, adj.amountMinor, adj.month.toISOString().slice(0, 10)], ["APPROVED", "EXTRA_PAYMENT", "PAYROLL", 50000, "2027-02-01"]);
  const loan = await loanOf(loanId);
  assert.equal(loan.outstandingMinor, 1200000, "the balance falls only when payroll posts the deduction");
  assert.equal(loanLineAmount(loan, loan.outstandingMinor, adj), 150000, "that month takes the instalment and the extra");
  assert.equal(loanLineAmount(loan, loan.outstandingMinor, undefined), 100000, "other months take the instalment");
  assert.equal(loanLineAmount(loan, 120000, { type: "EXTRA_PAYMENT", amountMinor: 50000 }), 120000, "never more than the loan still owes");
});

test("skipping an instalment takes nothing that month; a loan may skip at most two", async () => {
  const loanId = await activeLoan(1200000, 100000);
  for (const month of ["2027-03", "2027-04"]) {
    const asked = await ask("EMPLOYEE", loanId, { type: "SKIP_INSTALMENT", method: undefined, amountMinor: undefined, month, reason: "Short of money this month" });
    await approve(asked.requestId);
  }
  const skips = await db((tx) => tx.loanAdjustment.findMany({ where: { loanId, status: "APPROVED" } }));
  assert.equal(skips.length, 2);
  const loan = await loanOf(loanId);
  assert.equal(loanLineAmount(loan, loan.outstandingMinor, skips[0]), 0);
  assert.equal(loan.outstandingMinor, 1200000, "a skipped instalment is deferred, not forgiven");
  await assert.rejects(ask("EMPLOYEE", loanId, { type: "SKIP_INSTALMENT", method: undefined, amountMinor: undefined, month: "2027-05" }), /at most 2/);
  const advance = await activeLoan(100000, 100000, { kind: "ADVANCE" });
  await assert.rejects(ask("EMPLOYEE", advance, { type: "SKIP_INSTALMENT", method: undefined, amountMinor: undefined, month: "2027-03" }), /advance/);
});

test("an early payoff through payroll takes everything that is left in that month", async () => {
  const loanId = await activeLoan(430000, 100000);
  const asked = await ask("EMPLOYEE", loanId, { type: "EARLY_PAYOFF", amountMinor: undefined, month: "2027-02" });
  await approve(asked.requestId);
  const adj = await adjOf(asked.requestId);
  const loan = await loanOf(loanId);
  assert.equal(loanLineAmount(loan, loan.outstandingMinor, adj), 430000);
});

test("a direct early payoff: HR files (the verification), Management approves; the money is recorded and the loan closes", async () => {
  const loanId = await activeLoan(300000, 100000);
  const filed = await ask("HR", loanId, { loanId, type: "EARLY_PAYOFF", method: "DIRECT", amountMinor: undefined, month: undefined, reason: "Employee paid the balance at the cash desk" });
  let row = await approvalOf(filed.requestId);
  assert.equal(row.stage, "MANAGEMENT", "HR filing is the HR verification");
  assert.equal((await loanOf(loanId)).outstandingMinor, 300000, "nothing changes while it waits");
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");
  const loan = await loanOf(loanId);
  assert.deepEqual([loan.outstandingMinor, loan.status], [0, "PAID_OFF"]);
  const [paid] = await db((tx) => tx.loanRepayment.findMany({ where: { loanId } }));
  assert.equal(paid.amountMinor, 300000);
  assert.ok(paid.settledAt, "recorded as received");
  assert.match(paid.note, /Direct payment/);
  assert.equal(await db((tx) => tx.payrollAuditLog.count({ where: { tenantId: company, action: "LOAN_ADJUSTMENT_APPLIED" } })) >= 1, true);
});

test("a direct extra payment lowers the balance; more than is owed is refused", async () => {
  const loanId = await activeLoan(600000, 100000);
  await assert.rejects(ask("EMPLOYEE", loanId, { method: "DIRECT", month: undefined, amountMinor: 700000 }), /more than the loan still owes/);
  const asked = await ask("EMPLOYEE", loanId, { method: "DIRECT", month: undefined, amountMinor: 100000 });
  await approve(asked.requestId);
  const loan = await loanOf(loanId);
  assert.deepEqual([loan.outstandingMinor, loan.status, loan.monthlyInstallmentMinor], [500000, "ACTIVE", 100000]);
});

test("a lower instalment is applied on approval and the balance is unchanged", async () => {
  const loanId = await activeLoan(900000, 100000);
  await assert.rejects(ask("EMPLOYEE", loanId, { type: "CHANGE_INSTALMENT", method: undefined, month: undefined, amountMinor: 100000 }), /already the instalment/);
  await assert.rejects(ask("EMPLOYEE", loanId, { type: "CHANGE_INSTALMENT", method: undefined, month: undefined, amountMinor: 950000 }), /more than the loan still owes/);
  const asked = await ask("EMPLOYEE", loanId, { type: "CHANGE_INSTALMENT", method: undefined, month: undefined, amountMinor: 60000 });
  assert.equal((await loanOf(loanId)).monthlyInstallmentMinor, 100000, "unchanged while it waits");
  await approve(asked.requestId);
  const loan = await loanOf(loanId);
  assert.deepEqual([loan.monthlyInstallmentMinor, loan.outstandingMinor], [60000, 900000]);
});

test("a rejection changes nothing; the employee, or the HR filer, can withdraw before the decision", async () => {
  const loanId = await activeLoan(500000, 100000);
  const rejected = await ask("EMPLOYEE", loanId, { method: "DIRECT", month: undefined });
  let row = await act("HR", await approvalOf(rejected.requestId), "VERIFY");
  row = await act("MANAGEMENT", row, "REJECT");
  assert.equal(row.stage, "REJECTED");
  assert.equal((await adjOf(rejected.requestId)).status, "REJECTED");
  assert.equal((await loanOf(loanId)).outstandingMinor, 500000);

  const own = await ask("EMPLOYEE", loanId, { method: "DIRECT", month: undefined });
  row = await act("EMPLOYEE", await approvalOf(own.requestId), "WITHDRAW");
  assert.equal(row.stage, "WITHDRAWN");

  const filed = await ask("HR", loanId, { loanId, method: "DIRECT", month: undefined });
  const hrRow = await approvalOf(filed.requestId);
  await assert.rejects(act("MANAGER", hrRow, "WITHDRAW"), /cannot perform/);
  assert.equal((await act("HR", hrRow, "WITHDRAW")).stage, "WITHDRAWN");
});

test("impossible or unauthorised requests are refused when filed, leaving nothing behind", async () => {
  const mine = await activeLoan(500000, 100000);
  const theirs = await activeLoan(500000, 100000, { employeeId: people.OTHER.id });
  const before = await db((tx) => tx.loanAdjustment.count({ where: { tenantId: company } }));
  await assert.rejects(ask("EMPLOYEE", theirs), /Only HR/, "an employee cannot change someone else's loan");
  await assert.rejects(ask("MANAGER", mine), /Only HR/);
  await assert.rejects(ask("EMPLOYEE", 999999), /not found/i);
  await assert.rejects(ask("EMPLOYEE", mine, { type: "FORGIVE" }), /what to change/);
  await assert.rejects(ask("EMPLOYEE", mine, { reason: "x" }), /reason/i);
  await assert.rejects(ask("EMPLOYEE", mine, { method: undefined }), /payroll or directly/);
  await assert.rejects(ask("EMPLOYEE", mine, { month: undefined }), /payroll month/);
  await assert.rejects(ask("EMPLOYEE", mine, { month: "next month" }), /payroll month/);
  await assert.rejects(ask("EMPLOYEE", mine, { month: "2020-01" }), /this month or a later one/);
  await assert.rejects(ask("EMPLOYEE", mine, { method: "DIRECT", month: "2027-02" }), /no payroll month/);
  await assert.rejects(ask("EMPLOYEE", mine, { amountMinor: -5 }), /minor currency units/);
  await assert.rejects(ask("EMPLOYEE", mine, { type: "EARLY_PAYOFF", amountMinor: 1000 }), /takes no amount/);
  await assert.rejects(ask("EMPLOYEE", mine, { type: "SKIP_INSTALMENT", method: "DIRECT", amountMinor: undefined }), /Only a payment/);
  const paidOff = await activeLoan(0, 100000, { status: "PAID_OFF" });
  await assert.rejects(ask("EMPLOYEE", paidOff), /being repaid/);
  const pending = await activeLoan(500000, 100000, { status: "PENDING" });
  await assert.rejects(ask("EMPLOYEE", pending), /being repaid/);
  assert.equal(await db((tx) => tx.loanAdjustment.count({ where: { tenantId: company } })), before, "no request left behind");
});

test("a payroll month that has already started cannot take a change; payroll that reserves the loan blocks a direct payment", async () => {
  await db((tx) => tx.payrollRun.create({ data: { tenantId: company, countryCode: "PK", currencyCode: "PKR", periodStart: new Date("2027-06-01"), periodEnd: new Date("2027-06-30"), status: "PROCESSING" } }));
  const loanId = await activeLoan(800000, 100000);
  await assert.rejects(ask("EMPLOYEE", loanId, { month: "2027-06" }), /already started/);
  const run = await db((tx) => tx.payrollRun.findFirst({ where: { tenantId: company, status: "PROCESSING" } }));
  await db((tx) => tx.loanRepayment.create({ data: { tenantId: company, loanId, payrollRunId: run.id, amountMinor: 100000, note: "Reserved" } }));
  await assert.rejects(ask("EMPLOYEE", loanId, { method: "DIRECT", month: undefined }), /reserved by payroll/);
});

test("the list shows an employee only their own changes and HR anyone's, with the approval stage", async () => {
  const mine = await as("EMPLOYEE", () => service.listLoanAdjustments({}));
  assert.ok(mine.items.length >= 5);
  assert.ok(mine.items.every((r) => r.employeeId === people.EMPLOYEE.id));
  const done = mine.items.find((r) => r.status === "APPROVED");
  assert.equal(done.stage, "APPROVED");
  assert.ok(done.approvalRef);
  assert.deepEqual((await as("OTHER", () => service.listLoanAdjustments({}))).items, []);
  const all = await as("HR", () => service.listLoanAdjustments({ employeeId: people.EMPLOYEE.id }));
  assert.equal(all.items.length, mine.items.length);
});

test("the database refuses to approve or rewrite a change outside the approval, and refuses the wrong shape", async () => {
  const loanId = await activeLoan(500000, 100000);
  const asked = await ask("EMPLOYEE", loanId, { method: "DIRECT", month: undefined });
  await assert.rejects(db((tx) => tx.loanAdjustment.update({ where: { id: asked.requestId }, data: { status: "APPROVED" } })), /Complete the staged approval/);
  const done = await db((tx) => tx.loanAdjustment.findFirst({ where: { tenantId: company, status: "APPROVED" } }));
  await assert.rejects(db((tx) => tx.loanAdjustment.update({ where: { id: done.id }, data: { amountMinor: 1 } })), /immutable/);
  await assert.rejects(db((tx) => tx.$executeRaw`UPDATE loan_adjustments SET month = NULL WHERE id = ${asked.requestId}::uuid AND method = 'DIRECT'`.then(() => tx.$executeRaw`UPDATE loan_adjustments SET method = 'PAYROLL' WHERE id = ${asked.requestId}::uuid`)), /loan_adjustment_shape/);
});
