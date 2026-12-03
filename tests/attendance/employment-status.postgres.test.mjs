// EMPLOYMENT-STATUS-01 — resigned, terminated, left or suspended, against PostgreSQL: HR files with a date (the HR
// verification), Management decides, and only the final approval ends the employment period or excuses the suspended
// days, so attendance and payroll follow.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, db, as, people, company, act } from "../approval/fixtures.mjs";
const service = await import("../../src/services/employmentStatusChange.service.js");
const { loadAttendanceRuntime } = await import("../../src/lib/attendanceRuntime.js");
const { approvedLeaveDays, unpaidLeaveDaysByEmployee } = await import("../../src/lib/approvedLeaveDays.js");
await setup();

const file = (who, over = {}) =>
  as(who, () => service.requestEmploymentStatusChange({ employeeId: people.EMPLOYEE.id, newStatus: "SUSPENDED", effectiveDate: "2026-02-16", endDate: "2026-02-18", paid: false, reasonCategory: "INVESTIGATION", reason: "Pending the outcome of an inquiry", ...over }));
const approvalOf = async (requestId) => {
  const a = await db((tx) => tx.hrApprovalRequest.findFirst({ where: { tenantId: company, kind: "EMPLOYMENT_STATUS_CHANGE", sourceRef: requestId } }));
  return { approvalRef: a.id, version: a.version, stage: a.stage };
};
const dayInfo = (date) => db(async (tx) => (await loadAttendanceRuntime({ tenantId: company, from: date, to: date, db: tx })).resolve(people.EMPLOYEE.id, new Date(`${date}T00:00:00Z`)));
const employee = (id) => db((tx) => tx.employee.findFirst({ where: { id } }));
const periods = (id) => db((tx) => tx.employmentPeriod.findMany({ where: { tenantId: company, employeeId: id } }));
const state = (id) => db((tx) => tx.employmentStatusChange.findFirst({ where: { id } })).then((r) => r.status);
const iso = (d) => d.toISOString().slice(0, 10);

test("an unpaid suspension: HR files (the verification), Management approves; the days are excused and counted unpaid", async () => {
  const filed = await file("HR");
  assert.equal(filed.pendingApproval, true);
  let row = await approvalOf(filed.requestId);
  assert.equal(row.stage, "MANAGEMENT", "HR filing is the HR verification");
  assert.equal((await dayInfo("2026-02-17")).working, true, "nothing changes while the request waits");
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");
  const info = await dayInfo("2026-02-17");
  assert.equal(info.working, false, "a suspended day is not expected work, so no absence follows");
  assert.equal(info.reason, "APPROVED_LEAVE");
  assert.equal((await dayInfo("2026-02-19")).working, true, "the day after the suspension is a normal day");
  const range = { tenantId: company, employeeIds: [people.EMPLOYEE.id], from: new Date("2026-02-01"), to: new Date("2026-02-28") };
  assert.equal((await db((tx) => approvedLeaveDays(tx, range))).length, 0, "leave screens never see suspensions");
  const days = await db((tx) => approvedLeaveDays(tx, { ...range, includeSuspensions: true }));
  assert.deepEqual(days.map((d) => d.date), ["2026-02-16", "2026-02-17", "2026-02-18"]);
  assert.equal(unpaidLeaveDaysByEmployee(days).get(people.EMPLOYEE.id), 3, "unpaid days feed payroll's unpaid-day deduction");
  const job = await db((tx) => tx.attendanceEvaluationJob.findFirst({ where: { tenantId: company, employeeId: people.EMPLOYEE.id, date: new Date("2026-02-17") } }));
  assert.equal(job?.state, "PENDING", "the days are queued for re-evaluation");
  assert.equal(await db((tx) => tx.payrollAuditLog.count({ where: { tenantId: company, action: "EMPLOYMENT_STATUS_APPLIED" } })), 1);
});

test("a paid suspension excuses the days but is not counted unpaid; overlapping suspensions are refused", async () => {
  const filed = await file("HR", { effectiveDate: "2026-02-23", endDate: "2026-02-24", paid: true });
  await act("MANAGEMENT", await approvalOf(filed.requestId), "APPROVE");
  const days = await db((tx) => approvedLeaveDays(tx, { tenantId: company, employeeIds: [people.EMPLOYEE.id], from: new Date("2026-02-20"), to: new Date("2026-02-28"), includeSuspensions: true }));
  assert.deepEqual(days.map((d) => d.leaveTypeCode), ["SUSPENSION_PAID", "SUSPENSION_PAID"]);
  assert.equal(unpaidLeaveDaysByEmployee(days).get(people.EMPLOYEE.id) ?? 0, 0);
  await assert.rejects(file("HR", { effectiveDate: "2026-02-18", endDate: "2026-02-20" }), /already has a suspension/);
});

test("a rejection leaves the days alone; HR can withdraw its own filing until Management decides; one open request each", async () => {
  const rejected = await file("HR", { effectiveDate: "2026-03-02", endDate: "2026-03-03" });
  await assert.rejects(file("HR", { effectiveDate: "2026-03-09", endDate: "2026-03-10" }), /already waiting/);
  let row = await act("MANAGEMENT", await approvalOf(rejected.requestId), "REJECT");
  assert.equal(row.stage, "REJECTED");
  assert.equal(await state(rejected.requestId), "REJECTED");
  assert.equal((await dayInfo("2026-03-03")).working, true);

  const withdrawn = await file("HR", { effectiveDate: "2026-03-09", endDate: "2026-03-10" });
  row = await approvalOf(withdrawn.requestId);
  await assert.rejects(act("MANAGER", row, "WITHDRAW"), /cannot perform/);
  await assert.rejects(act("EMPLOYEE", row, "WITHDRAW"), /cannot perform/, "the employee cannot withdraw HR's filing");
  row = await act("HR", row, "WITHDRAW");
  assert.equal(row.stage, "WITHDRAWN");
  assert.notEqual(await state(withdrawn.requestId), "PENDING");
});

test("only HR may file, never for oneself, and impossible requests leave nothing behind", async () => {
  const before = await db((tx) => tx.employmentStatusChange.count({ where: { tenantId: company } }));
  await assert.rejects(file("EMPLOYEE", { employeeId: people.OTHER.id }), /Only HR/);
  await assert.rejects(file("MANAGER"), /Only HR/);
  await assert.rejects(file("MANAGEMENT"), /Only HR/);
  await assert.rejects(file("HR", { employeeId: people.HR.id }), /own employment status/);
  await assert.rejects(file("HR", { employeeId: 999999 }), /not found/i);
  await assert.rejects(file("HR", { newStatus: "FIRED" }), /valid employment status/);
  await assert.rejects(file("HR", { reasonCategory: "WHIM" }), /reason category/i);
  await assert.rejects(file("HR", { reason: "x" }), /reason/i);
  await assert.rejects(file("HR", { endDate: undefined }), /end/i);
  await assert.rejects(file("HR", { paid: undefined }), /paid/i);
  await assert.rejects(file("HR", { endDate: "2026-02-10" }), /before it starts/);
  await assert.rejects(file("HR", { newStatus: "RESIGNED", reasonCategory: "RESIGNATION" }), /Only a suspension/, "an exit has no end date or paid choice");
  await assert.rejects(file("HR", { effectiveDate: "2025-12-01", endDate: "2025-12-02" }), /not employed on that date/);
  assert.equal(await db((tx) => tx.employmentStatusChange.count({ where: { tenantId: company } })), before, "no request left behind");
});

test("a resignation records the date: the period ends, the directory status follows, and the employee cannot be marked twice", async () => {
  const filed = await file("HR", { employeeId: people.OTHER.id, newStatus: "RESIGNED", effectiveDate: "2026-03-10", endDate: undefined, paid: undefined, reasonCategory: "RESIGNATION", reason: "Resigned in writing" });
  let row = await approvalOf(filed.requestId);
  assert.equal(row.stage, "MANAGEMENT");
  assert.deepEqual(await periods(people.OTHER.id), [], "nothing changes while the request waits");
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");
  const spells = await periods(people.OTHER.id);
  assert.equal(spells.length, 1);
  assert.equal(iso(spells[0].startDate), "2026-01-01", "a period is opened from the hire date when there was none");
  assert.equal(iso(spells[0].endDate), "2026-03-10");
  assert.equal(spells[0].reason, "RESIGNED");
  const left = await employee(people.OTHER.id);
  assert.deepEqual([left.status, left.employement_status, iso(left.separatedAt)], ["Resigned", "Resigned", "2026-03-10"]);
  await assert.rejects(file("HR", { employeeId: people.OTHER.id, newStatus: "TERMINATED", effectiveDate: "2026-03-11", endDate: undefined, paid: undefined, reasonCategory: "MISCONDUCT" }), /already left/);
});

test("payroll follows the last day: the final month is prorated to it and later runs no longer include the employee", async () => {
  const { computeProrationFactor, payrollEligibleFilter } = await import("../../src/services/payrollService.js");
  const spells = await periods(people.OTHER.id);
  const march = { periodStart: new Date("2026-03-01"), periodEnd: new Date("2026-03-31T23:59:59.999Z") };
  const april = { periodStart: new Date("2026-04-01"), periodEnd: new Date("2026-04-30T23:59:59.999Z") };
  assert.equal(computeProrationFactor(march.periodStart, march.periodEnd, spells), 322_581n, "ten of March's 31 days are paid");
  assert.equal(computeProrationFactor(april.periodStart, april.periodEnd, spells), 0n, "nothing is paid after the last day");
  const included = (run) => db((tx) => tx.employee.findMany({ where: { id: people.OTHER.id, ...payrollEligibleFilter(run) }, select: { id: true } }));
  assert.equal((await included(march)).length, 1, "still in the run for the month they left");
  assert.equal((await included(april)).length, 0, "out of the next run");
});

test("an employee who left: the last day still counts, later days are not employed (no absences), and the days are re-queued", async () => {
  const filed = await file("HR", { newStatus: "LEFT", effectiveDate: "2026-03-13", endDate: undefined, paid: undefined, reasonCategory: "ABSENCE", reason: "Stopped attending without notice" });
  await act("MANAGEMENT", await approvalOf(filed.requestId), "APPROVE");
  assert.equal((await dayInfo("2026-03-13")).working, true, "the last working day still counts");
  const after = await dayInfo("2026-03-16");
  assert.equal(after.working, false);
  assert.equal(after.reason, "NOT_ELIGIBLE", "no absence is raised after the employee left");
  const job = await db((tx) => tx.attendanceEvaluationJob.findFirst({ where: { tenantId: company, employeeId: people.EMPLOYEE.id, date: new Date("2026-03-16") } }));
  assert.equal(job?.state, "PENDING", "already-evaluated days after the last day are re-evaluated");
  assert.equal((await employee(people.EMPLOYEE.id)).status, "Left");
});

test("a future last day ends the period on that day but keeps the directory status until then", async () => {
  const future = iso(new Date(Date.now() + 45 * 86400000));
  const filed = await file("HR", { employeeId: people.MANAGER.id, newStatus: "TERMINATED", effectiveDate: future, endDate: undefined, paid: undefined, reasonCategory: "PERFORMANCE", reason: "Notice served, last day set" });
  await act("MANAGEMENT", await approvalOf(filed.requestId), "APPROVE");
  const [spell] = await periods(people.MANAGER.id);
  assert.equal(iso(spell.endDate), future);
  assert.equal((await employee(people.MANAGER.id)).status, "Active");
});

test("the list is for HR and Management only; the database refuses to approve or rewrite a request outside the approval", async () => {
  const all = await as("HR", () => service.listEmploymentStatusChanges({ employeeId: people.EMPLOYEE.id }));
  assert.ok(all.items.length >= 3);
  const approved = all.items.find((r) => r.effectiveDate === "2026-02-16");
  assert.deepEqual([approved.status, approved.stage, approved.newStatus, approved.paid, approved.filedByCode], ["APPROVED", "APPROVED", "SUSPENDED", false, people.HR.employee_code]);
  await assert.rejects(as("EMPLOYEE", () => service.listEmploymentStatusChanges({})), /HR and Management only/);
  const open = await file("HR", { employeeId: people.OTHER2?.id ?? people.ADMIN.id, effectiveDate: "2026-02-16", endDate: "2026-02-17" });
  await assert.rejects(db((tx) => tx.employmentStatusChange.update({ where: { id: open.requestId }, data: { status: "APPROVED" } })), /Complete the staged approval/);
  const done = await db((tx) => tx.employmentStatusChange.findFirst({ where: { tenantId: company, status: "APPROVED" } }));
  await assert.rejects(db((tx) => tx.employmentStatusChange.update({ where: { id: done.id }, data: { reason: "rewritten later" } })), /immutable/);
  await assert.rejects(db((tx) => tx.$executeRaw`UPDATE employment_status_changes SET "endDate" = NULL WHERE id = ${open.requestId}::uuid`), /employment_status_shape/);
});
