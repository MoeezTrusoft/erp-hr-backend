// ATT-WFH-BATCH-01 / APPROVAL-RECALL-01 — a multi-day request and taking a decision back, against PostgreSQL.
//
// (harness shared with attendanceResolutionRequest.test.mjs) the hybrid anomaly-resolution
// lifecycle, end to end against PostgreSQL:
//
//   detected case (Not Submitted)
//     → the EMPLOYEE raises it, or HR raises it ON THEIR BEHALF (reason only)
//     → HR verification (the Level-1 manager stage is paused)
//     → Management decides
//     → APPROVED resolves with no payroll deduction, REJECTED deducts.
//
// The payroll half is asserted through `ruleDeductions`, the exact pricing
// helper reconcileRulePayroll feeds: only a REJECTED case that Management
// decided is priced, so an approved — or still-pending — case can never deduct.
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

const { prisma, company, people, db, setup } = await import("./fixtures.mjs");
const { mcpCtx } = await import("../../src/mcp/context.js");
const { applyEvaluatedShifts } = await import(
  "../../src/services/attendanceWriter.service.js"
);
const { raiseRuleRequest, raiseRuleRequestOnBehalf } = await import(
  "../../src/services/attendanceRules.service.js"
);
const { actApproval, readApproval } = await import("../../src/services/approval/service.js");
const { raiseDaysRequest } = await import("../../src/services/attendanceRequestBatch.service.js");
const { ruleDeductions } = await import("../../src/lib/attendanceAnomalyRules.js");
const { isStagePaused } = await import("../../src/lib/approvalStagePolicy.js");

// The approval centre and the attendance services both read the verified
// context, so the acting employee (id, roles) has to be on it exactly as the
// MCP layer puts it there.
const ROLE_NAMES = { HR: ["hr"], MANAGEMENT: ["management"] };
const GRANTS = {
  EMPLOYEE: ["self"],
  HR: ["self", "verify", "read"],
  MANAGEMENT: ["self", "approve", "read"],
};
const as = (role, fn) =>
  mcpCtx.run(
    {
      actorVerified: true,
      user: {
        tenantId: company,
        userId: people[role].userId,
        employeeId: people[role].id,
        roles: ROLE_NAMES[role] ?? [],
        isAdmin: false,
      },
      permissions: GRANTS[role].map((k) => "hr.approvals." + k),
    },
    fn,
  );

const act = (role, record, action, reason, extra = {}) =>
  as(role, () =>
    actApproval({
      approvalRef: record.approvalRef,
      expectedVersion: record.version,
      action,
      reason: reason ?? `${role} ${action}: evidence reviewed`,
      requestKey: randomUUID(),
      ...extra,
    }),
  ).then((r) => r.record);

const readCase = (id) => db((tx) => tx.attendanceAnomaly.findUnique({ where: { id } }));
const readRequest = (ref) =>
  db((tx) =>
    tx.hrApprovalRequest.findUnique({
      where: { tenantId_kind_sourceRef: { tenantId: company, kind: "ATTENDANCE", sourceRef: ref } },
    }),
  );

// A day that the evaluator grades as LATE_CHECKIN, i.e. a DETECTED case with no
// request against it yet — the state the operator describes as "shows in the
// attendance table … and Request status Not Submitted".
let dayOffset = 20;
async function detectedCase() {
  const date = new Date(Date.UTC(2026, 9, dayOffset++));
  let anomaly;
  await db(async (tx) => {
    for (const [hour, minute, status] of [
      [9, 45, 0],
      [17, 0, 1],
    ])
      await tx.attendanceDevicePunch.create({
        data: {
          tenantId: company,
          employeeId: people.EMPLOYEE.id,
          sn: "TEST-DEVICE",
          siteId: "HO",
          deviceUserId: "101",
          punchedAt: new Date(+date + (hour * 60 + minute) * 60000),
          status,
          directionVerified: true,
        },
      });
    const day = date.toISOString().slice(0, 10);
    await applyEvaluatedShifts({
      tenantId: company,
      from: day,
      to: day,
      employeeIds: [people.EMPLOYEE.id],
      db: tx,
      dryRun: false,
      now: new Date(+date + 3 * 86400000),
    });
    anomaly = await tx.attendanceAnomaly.findFirst({
      where: {
        tenantId: company,
        employeeId: people.EMPLOYEE.id,
        date,
        type: "LATE_CHECKIN",
        status: "PENDING",
      },
    });
  });
  assert.ok(anomaly, "the evaluator detected a late case");
  assert.equal(anomaly.rulesVersion, 2);
  assert.equal(anomaly.sourceKind, "RULES_V2");
  assert.equal(anomaly.evidenceState, "ACTIVE");
  return anomaly;
}


const asUser = (role) => ({
  tenantId: company, userId: people[role].userId, employeeId: people[role].id, roles: ROLE_NAMES[role] ?? [],
});
const dayOf = (a) => a.date.toISOString().slice(0, 10);
const read = (role, ref) => as(role, () => readApproval({ approvalRef: ref })).then((r) => r.record);
const rawCase = (id) => db((tx) => tx.attendanceAnomaly.findUnique({ where: { id } }));
async function twoDayRequest() {
  const a = await detectedCase();
  const b = await detectedCase();
  const out = await as("HR", () =>
    raiseDaysRequest({ user: asUser("HR"), dates: [dayOf(a), dayOf(b)], employeeId: people.EMPLOYEE.id, reason: "Worked from home on both days", onBehalf: true }),
  );
  const refs = Object.fromEntries(out.raised.map((r) => [r.anomalyId, r.approvalRef]));
  return { a, b, refs, out };
}

test("a multi-day request and taking a decision back", { timeout: 300000 }, async (t) => {
  await setup();

  await t.test("one request for two days; the approver declines one and approves the other", async () => {
    const { a, b, refs, out } = await twoDayRequest();
    assert.equal(out.raised.length, 2);
    assert.ok(out.batchId);
    const rec = await read("MANAGEMENT", refs[a.id]);
    assert.deepEqual(rec.batchDays.map((d) => [d.date, d.decision, d.current]), [
      [dayOf(a), "PENDING", true], [dayOf(b), "PENDING", false],
    ]);
    // only another open day of the request can be declined, never the day being decided
    await assert.rejects(() => act("MANAGEMENT", rec, "APPROVE", "ok", { rejectedDates: [dayOf(a)] }));
    await act("MANAGEMENT", rec, "APPROVE", "ok", { rejectedDates: [dayOf(b)] });
    assert.equal((await rawCase(a.id)).status, "APPROVED");
    assert.equal((await rawCase(b.id)).status, "REJECTED");
    const other = await read("MANAGEMENT", refs[b.id]);
    assert.equal(other.stage, "REJECTED");
    assert.deepEqual(other.batchDays.map((d) => d.decision), ["APPROVED", "REJECTED"]);
  });

  await t.test("a decision is taken back by its own approver, reopens every day it decided, and can be made again", async () => {
    const { a, b, refs } = await twoDayRequest();
    const rec = await read("MANAGEMENT", refs[a.id]);
    const approved = await act("MANAGEMENT", rec, "APPROVE", "ok");
    assert.equal((await rawCase(b.id)).status, "APPROVED");
    assert.ok((await read("MANAGEMENT", refs[a.id])).actions.includes("RECALL"));
    assert.ok(!(await read("HR", refs[a.id])).actions.includes("RECALL"), "only the person who decided may take it back");
    await assert.rejects(() => act("HR", approved, "RECALL", "no"));
    const reopened = await act("MANAGEMENT", approved, "RECALL", "I need to look again");
    assert.equal(reopened.stage, "MANAGEMENT");
    assert.equal((await rawCase(a.id)).status, "PENDING");
    assert.equal((await rawCase(b.id)).status, "PENDING");
    assert.equal((await read("MANAGEMENT", refs[b.id])).stage, "MANAGEMENT");
    const rejected = await act("MANAGEMENT", reopened, "REJECT", "evidence does not support it");
    assert.equal(rejected.stage, "REJECTED");
    assert.equal((await rawCase(a.id)).status, "REJECTED");
    assert.equal((await rawCase(b.id)).status, "REJECTED");
  });

  await t.test("a day declined with the approval is reopened with the rest when the decision is taken back", async () => {
    const { a, b, refs } = await twoDayRequest();
    const rec = await read("MANAGEMENT", refs[a.id]);
    const approved = await act("MANAGEMENT", rec, "APPROVE", "ok", { rejectedDates: [dayOf(b)] });
    await act("MANAGEMENT", approved, "RECALL", "again");
    assert.equal((await rawCase(a.id)).status, "PENDING");
    assert.equal((await rawCase(b.id)).status, "PENDING", "the propagated rejection of the other day is reopened with it");
  });

  await t.test("a verification is taken back until Management acts", async () => {
    const anomaly = await detectedCase();
    const raised = await as("EMPLOYEE", () =>
      raiseRuleRequest({ user: asUser("EMPLOYEE"), anomalyId: anomaly.id, reason: "Forgot to punch in", requestKey: randomUUID() }),
    );
    let rec = await read("HR", raised.approvalRef);
    assert.equal(rec.stage, "HR");
    const verified = await act("HR", rec, "VERIFY", "seen the gate register");
    assert.equal(verified.stage, "MANAGEMENT");
    const back = await act("HR", verified, "RECALL", "wrong evidence");
    assert.equal(back.stage, "HR");
    assert.equal(back.verification ?? null, null);
    const again = await act("HR", back, "VERIFY", "checked again");
    assert.equal(again.stage, "MANAGEMENT");
    const decided = await act("MANAGEMENT", again, "APPROVE", "ok");
    await assert.rejects(() => act("HR", decided, "RECALL", "too late"), "HR cannot take back a step Management has already acted on");
  });
});
