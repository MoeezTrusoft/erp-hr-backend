// LEAVE-ABSENT-CASE-01 — an ABSENT case raised before a leave was approved must not outlive it.
// (harness shared with leavePartial.postgres.test.mjs)
// HR-LEAVE-PARTIAL-01 (owner, 2026-11-23) — Management approves some days of a
// leave request and rejects others. The day rows (leave_request_days) carry each
// decision; totalDays becomes the approved count, the balance is charged for it
// and attendance is marked ON_LEAVE only on the approved dates. Runs against the
// isolated Postgres test database, so the RLS policies and the approval guard
// triggers (line guard on leave_request_days, source guard on leave_requests)
// are the real ones.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.ASSESSMENT_TEST_DATABASE_URL;
if (
  !url ||
  new URL(url).hostname !== "127.0.0.1" ||
  new URL(url).pathname !== "/hr_task_assessment_test"
)
  throw new Error("Use the isolated local HR test database");
process.env.DATABASE_URL = url;
process.env.NODE_ENV = "test";
process.env.HR_C4_ENCRYPTION_KEY = Buffer.alloc(32, 17).toString("base64");

const { company, people, db, setup, as, submit, act } = await import("./fixtures.mjs");
const { applyEvaluatedShifts } = await import("../../src/services/attendanceWriter.service.js");

const day = (d) => new Date(`${d}T00:00:00.000Z`);
const key = (d) => new Date(d).toISOString().slice(0, 10);

// A PENDING leave request over [from, to] with one PENDING day row per date
// (`withDays: false` makes a legacy request filed before day rows existed).
async function leave(from, to, { withDays = true } = {}) {
  const dates = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) dates.push(new Date(t).toISOString().slice(0, 10));
  const row = await db(async (tx) => {
    const policy = await tx.leavePolicy.findFirst({ where: { tenantId: company } });
    return tx.leaveRequest.create({
      data: {
        tenantId: company,
        employeeId: people.EMPLOYEE.id,
        leavePolicyId: policy.id,
        startDate: day(from),
        endDate: day(to),
        totalDays: dates.length,
        reason: "Fictional partial leave",
        status: "PENDING",
        createdById: people.EMPLOYEE.id,
        ...(withDays
          ? { days: { create: dates.map((d) => ({ tenantId: company, date: day(d), decision: "PENDING" })) } }
          : {}),
      },
    });
  });
  return { kind: "LEAVE", ref: String(row.id), id: row.id };
}

// Submitted, recommended by the line manager and verified by HR: waiting for Management.
async function atManagement(s) {
  let a = await submit(s);
  a = await act("MANAGER", a, "RECOMMEND_APPROVAL");
  a = await act("HR", a, "VERIFY");
  assert.equal(a.stage, "MANAGEMENT");
  return a;
}

const daysOf = (id) =>
  db((tx) => tx.leaveRequestDay.findMany({ where: { leaveRequestId: id }, orderBy: { date: "asc" } })).then((rows) =>
    rows.map((r) => ({ date: key(r.date), decision: r.decision, decidedById: r.decidedById, decided: r.decidedAt !== null })),
  );
const requestOf = (id) => db((tx) => tx.leaveRequest.findFirst({ where: { id } }));


test("LEAVE-ABSENT-CASE-01 approving leave closes the ABSENT case of its days", { timeout: 300000 }, async () => {
  await setup();
  const date = day("2026-10-28"); // a Wednesday, no punches
  await db((tx) =>
    applyEvaluatedShifts({
      tenantId: company, from: "2026-10-28", to: "2026-10-28", employeeIds: [people.EMPLOYEE.id],
      db: tx, dryRun: false, now: new Date(Date.parse("2026-11-05T00:00:00Z")),
    }),
  );
  const open = () =>
    db((tx) =>
      tx.attendanceAnomaly.findMany({
        where: { tenantId: company, employeeId: people.EMPLOYEE.id, date, type: "ABSENT", rulesVersion: 2, evidenceState: "ACTIVE" },
      }),
    );
  const before = await open();
  assert.equal(before.length, 1, "the day produced an ABSENT case");
  assert.equal(before[0].status, "PENDING");

  const s = await leave("2026-10-28", "2026-10-28");
  const a = await atManagement(s);
  const out = await act("MANAGEMENT", a, "APPROVE");
  assert.equal(out.stage, "APPROVED");

  const row = await db((tx) => tx.attendance.findFirst({ where: { tenantId: company, employeeId: people.EMPLOYEE.id, date } }));
  assert.equal(row.status, "ON_LEAVE");
  const after = await open();
  assert.equal(after.filter((c) => c.status === "PENDING").length, 0, "no PENDING ABSENT case is left on a leave day");
});
