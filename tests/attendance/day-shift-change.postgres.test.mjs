// DAY-SHIFT-CHANGE-01 — a different shift (or a day off) for one employee on one day, against PostgreSQL: the employee
// asks or HR files, HR verifies and Management decides (the anomaly route), the day's shift is written and the day
// re-queued only on the final approval, and impossible requests are refused when filed.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, db, as, people, company, act } from "../approval/fixtures.mjs";
const service = await import("../../src/services/dayShiftChangeRequest.service.js");
const { loadAttendanceRuntime } = await import("../../src/lib/attendanceRuntime.js");
await setup();

const ask = (who, over = {}) =>
  as(who, () => service.requestDayShiftChange({ date: "2026-02-12", working: true, fromTime: "13:00", toTime: "21:00", reasonCategory: "BUSINESS_NEED", reason: "Covering the evening handover", ...over }));
const approvalOf = async (requestId) => {
  const a = await db((tx) => tx.hrApprovalRequest.findFirst({ where: { tenantId: company, kind: "DAY_SHIFT_CHANGE", sourceRef: requestId } }));
  return { approvalRef: a.id, version: a.version, stage: a.stage };
};
const shifts = (date) => db((tx) => tx.shiftAssignment.findMany({ where: { tenantId: company, employeeId: people.EMPLOYEE.id, date: new Date(date) } }));
const dayInfo = (date) => db(async (tx) => (await loadAttendanceRuntime({ tenantId: company, from: date, to: date, db: tx })).resolve(people.EMPLOYEE.id, new Date(`${date}T00:00:00Z`)));
const hhmm = (d) => d.toISOString().slice(11, 16);
const status = (id) => db((tx) => tx.dayShiftChangeRequest.findFirst({ where: { id } })).then((r) => r.status);

test("the employee asks, HR verifies, Management approves; only then the day's shift changes and the day is re-queued", async () => {
  assert.equal(hhmm((await dayInfo("2026-02-12")).shift.start), "09:00");
  const asked = await ask("EMPLOYEE");
  assert.equal(asked.pendingApproval, true);
  let row = await approvalOf(asked.requestId);
  assert.equal(row.stage, "HR", "like an anomaly request it lands at HR verification");
  assert.deepEqual(await shifts("2026-02-12"), [], "nothing changes while the request waits");
  assert.equal(hhmm((await dayInfo("2026-02-12")).shift.start), "09:00");
  await assert.rejects(ask("EMPLOYEE", { fromTime: "14:00" }), /already waiting/);

  row = await act("HR", row, "VERIFY");
  assert.equal(row.stage, "MANAGEMENT");
  assert.deepEqual(await shifts("2026-02-12"), []);
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");

  const [written] = await shifts("2026-02-12");
  assert.deepEqual([written.status, written.fromTime, written.toTime], ["on_shift", "13:00", "21:00"]);
  const info = await dayInfo("2026-02-12");
  assert.equal(hhmm(info.shift.start), "13:00", "attendance now evaluates the day against the new shift");
  assert.equal(hhmm(info.shift.end), "21:00");
  assert.equal(hhmm((await dayInfo("2026-02-13")).shift.start), "09:00", "other days keep the roster");
  const job = await db((tx) => tx.attendanceEvaluationJob.findFirst({ where: { tenantId: company, employeeId: people.EMPLOYEE.id, date: new Date("2026-02-12") } }));
  assert.equal(job?.state, "PENDING", "the day is queued for re-evaluation");
  assert.equal(await status(asked.requestId), "APPROVED");
  assert.equal(await db((tx) => tx.payrollAuditLog.count({ where: { tenantId: company, action: "DAY_SHIFT_CHANGE_APPLIED" } })), 1);
});

test("HR filing for an employee is the HR verification: Management decides; a day off is written as off", async () => {
  const filed = await ask("HR", { employeeId: people.EMPLOYEE.id, date: "2026-02-18", working: false, fromTime: undefined, toTime: undefined, reasonCategory: "PERSONAL", reason: "Family event, agreed with the manager" });
  let row = await approvalOf(filed.requestId);
  assert.equal(row.stage, "MANAGEMENT");
  const saved = await db((tx) => tx.dayShiftChangeRequest.findFirst({ where: { id: filed.requestId } }));
  assert.equal(saved.filedById, people.HR.id, "who filed it is kept");
  row = await act("MANAGEMENT", row, "APPROVE");
  assert.equal(row.stage, "APPROVED");
  const [written] = await shifts("2026-02-18");
  assert.deepEqual([written.status, written.fromTime, written.toTime], ["off", null, null]);
  const info = await dayInfo("2026-02-18");
  assert.equal(info.working, false);
  assert.equal(info.reason, "OFF_DAY");
});

test("an approved change replaces an earlier shift for the same day (one shift row per day)", async () => {
  const again = await ask("EMPLOYEE", { date: "2026-02-12", fromTime: "15:00", toTime: "23:00", reason: "Moved again for the same day" });
  let row = await approvalOf(again.requestId);
  row = await act("HR", row, "VERIFY");
  row = await act("MANAGEMENT", row, "APPROVE");
  const rows = await shifts("2026-02-12");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fromTime, "15:00");
  assert.equal(await db((tx) => tx.payrollAuditLog.count({ where: { tenantId: company, action: "DAY_SHIFT_CHANGE_APPLIED" } })), 3, "each change is audited with what it replaced");
});

test("a rejection leaves the day alone", async () => {
  const asked = await ask("EMPLOYEE", { date: "2026-02-19" });
  let row = await approvalOf(asked.requestId);
  row = await act("HR", row, "VERIFY");
  row = await act("MANAGEMENT", row, "REJECT");
  assert.equal(row.stage, "REJECTED");
  assert.deepEqual(await shifts("2026-02-19"), []);
  assert.equal(await status(asked.requestId), "REJECTED");
  assert.equal(hhmm((await dayInfo("2026-02-19")).shift.start), "09:00");
});

test("the employee can withdraw before the decision; the request closes and the day is untouched", async () => {
  const asked = await ask("EMPLOYEE", { date: "2026-02-20" });
  let row = await approvalOf(asked.requestId);
  row = await act("EMPLOYEE", row, "WITHDRAW");
  assert.equal(row.stage, "WITHDRAWN");
  assert.deepEqual(await shifts("2026-02-20"), []);
  assert.notEqual(await status(asked.requestId), "PENDING");
  await ask("EMPLOYEE", { date: "2026-02-20" }); // the day is free to ask again

  // HR that filed for the employee can withdraw its own filing until Management decides; nobody else can.
  const filed = await ask("HR", { employeeId: people.EMPLOYEE.id, date: "2026-02-25", reason: "Filed for the wrong day" });
  let hrRow = await approvalOf(filed.requestId);
  assert.equal(hrRow.stage, "MANAGEMENT");
  await assert.rejects(act("MANAGER", hrRow, "WITHDRAW"), /cannot perform/);
  hrRow = await act("HR", hrRow, "WITHDRAW");
  assert.equal(hrRow.stage, "WITHDRAWN");
  assert.notEqual(await status(filed.requestId), "PENDING");
});

test("impossible or unauthorised requests are refused when filed, leaving nothing behind", async () => {
  const before = await db((tx) => tx.dayShiftChangeRequest.count({ where: { tenantId: company } }));
  await assert.rejects(ask("EMPLOYEE", { employeeId: people.OTHER.id, date: "2026-02-23" }), /Only HR may file/, "an employee cannot file for someone else");
  await assert.rejects(ask("MANAGER", { employeeId: people.EMPLOYEE.id, date: "2026-02-23" }), /Only HR may file/, "nor can the line manager");
  await assert.rejects(ask("EMPLOYEE", { date: "2026-02-23", reason: "x" }), /reason/i);
  await assert.rejects(ask("EMPLOYEE", { date: "2026-02-23", reasonCategory: "WHIM" }), /reason category/i);
  await assert.rejects(ask("EMPLOYEE", { date: "2026-02-23", fromTime: "9am" }), /HH:MM/);
  await assert.rejects(ask("EMPLOYEE", { date: "2026-02-23", fromTime: "09:00", toTime: "09:00" }), /same time/);
  await assert.rejects(ask("EMPLOYEE", { date: "2026-02-23", working: false }), /no shift times/);
  await assert.rejects(ask("EMPLOYEE", { date: "2025-12-01" }), /not set up/, "before attendance setup begins");
  await assert.rejects(as("ADMIN", () => service.requestDayShiftChange({ date: "2026-02-23", fromTime: "10:00", toTime: "18:00", reasonCategory: "OTHER", reason: "no grant" })), /request permission/);
  assert.equal(await db((tx) => tx.dayShiftChangeRequest.count({ where: { tenantId: company } })), before, "no request left behind");
});

test("a holiday or approved leave day, and a day in a payroll period already run, cannot take another shift", async () => {
  await db(async (tx) => {
    const v = await tx.attendanceSetupRelease.findFirst({ where: { tenantId: company }, orderBy: { version: "desc" } });
    const config = structuredClone(v.config);
    config.version = v.version + 1;
    config.holidays = [{ id: 1, holidayCalendarId: 1, name: "Test holiday", date: "2026-03-02", fullDay: true }];
    await tx.attendanceSetupRelease.create({ data: { tenantId: company, version: config.version, effectiveFrom: v.effectiveFrom, coverageThrough: v.coverageThrough, reason: "Holiday", config } });
    await tx.leave.create({ data: { tenantId: company, employeeId: people.EMPLOYEE.id, type: "ANNUAL", start_date: new Date("2026-03-04"), end_date: new Date("2026-03-04"), total_days: 1, status: "APPROVED" } });
    await tx.payrollRun.create({ data: { tenantId: company, countryCode: "PK", currencyCode: "PKR", periodStart: new Date("2026-04-01"), periodEnd: new Date("2026-04-30"), status: "PROCESSING" } });
  });
  await assert.rejects(ask("EMPLOYEE", { date: "2026-03-02" }), /holiday/);
  await assert.rejects(ask("EMPLOYEE", { date: "2026-03-04" }), /approved leave/);
  await assert.rejects(ask("EMPLOYEE", { date: "2026-04-15" }), /payroll run/);
});

test("the list shows an employee only their own requests and HR anyone's, with the approval stage", async () => {
  const mine = await as("EMPLOYEE", () => service.listDayShiftChanges({ from: "2026-02-01", to: "2026-02-28" }));
  assert.ok(mine.items.length >= 4);
  assert.ok(mine.items.every((r) => r.employeeId === people.EMPLOYEE.id));
  const approved = mine.items.find((r) => r.date === "2026-02-18");
  assert.deepEqual([approved.status, approved.stage, approved.filedByCode], ["APPROVED", "APPROVED", people.HR.employee_code]);
  assert.ok(approved.approvalRef);
  const asOther = await as("OTHER", () => service.listDayShiftChanges({ from: "2026-02-01", to: "2026-02-28" }));
  assert.deepEqual(asOther.items, [], "another employee sees none of them");
  const all = await as("HR", () => service.listDayShiftChanges({ from: "2026-02-01", to: "2026-02-28", employeeId: people.EMPLOYEE.id }));
  assert.equal(all.items.length, mine.items.length);
});

test("the database refuses to approve or rewrite a request outside the approval", async () => {
  const asked = await ask("EMPLOYEE", { date: "2026-02-24" });
  await assert.rejects(db((tx) => tx.dayShiftChangeRequest.update({ where: { id: asked.requestId }, data: { status: "APPROVED" } })), /Complete the staged approval/);
  const done = await db((tx) => tx.dayShiftChangeRequest.findFirst({ where: { tenantId: company, status: "APPROVED" } }));
  await assert.rejects(db((tx) => tx.dayShiftChangeRequest.update({ where: { id: done.id }, data: { fromTime: "05:00" } })), /immutable/);
  await assert.rejects(db((tx) => tx.$executeRaw`UPDATE day_shift_change_requests SET "toTime" = NULL WHERE id = ${asked.requestId}::uuid`), /day_shift_change_times/);
});
