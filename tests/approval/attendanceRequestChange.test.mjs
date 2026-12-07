// ATT-REQUEST-CHANGE-01 (operator, 2026-12-02) — who may edit or withdraw an attendance resolution
// request, and until when:
//   Employee: their own request.  HR and the line manager: a request raised on the employee's behalf.
//   Management: never.
// Both until the next approver after the raiser acts; HR raising on behalf also verifies it, and that
// verified request stays HR's to change until Management decides. A returned request is back with the
// raiser's side, which may edit or withdraw it (ATT-REQUEST-RETURN-01, owner 2026-12-07).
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

const { company, people, db, setup } = await import("./fixtures.mjs");
const { mcpCtx } = await import("../../src/mcp/context.js");
const { applyEvaluatedShifts } = await import("../../src/services/attendanceWriter.service.js");
const { raiseRuleRequest, raiseRuleRequestOnBehalf } = await import("../../src/services/attendanceRules.service.js");
const { actApproval, editAttendanceRequestReason, readApproval } = await import("../../src/services/approval/service.js");
const matrix = await import("../../src/services/approvalMatrix.service.js");

const ROLE_NAMES = { HR: ["hr"], HR2: ["hr"], MANAGEMENT: ["management"], MANAGER: ["manager"] };
const GRANTS = {
  EMPLOYEE: ["self"],
  MANAGER: ["self", "manager", "read"],
  HR: ["self", "verify", "read"],
  HR2: ["self", "verify", "read"],
  MANAGEMENT: ["self", "approve", "read"],
};
const as = (role, fn) =>
  mcpCtx.run(
    {
      actorVerified: true,
      user: {
        tenantId: company, userId: people[role].userId, employeeId: people[role].id,
        roles: ROLE_NAMES[role] ?? [], isAdmin: false,
      },
      permissions: GRANTS[role].map((k) => "hr.approvals." + k),
    },
    fn,
  );
const userOf = (role) => ({ tenantId: company, userId: people[role].userId, employeeId: people[role].id, roles: ROLE_NAMES[role] ?? [] });
const readCase = (id) => db((tx) => tx.attendanceAnomaly.findUnique({ where: { id } }));
const actionsOf = (role, record) => as(role, () => readApproval({ approvalRef: record.approvalRef })).then((r) => r.record.actions);
const edit = (role, record, reason) =>
  as(role, () => editAttendanceRequestReason({ approvalRef: record.approvalRef, expectedVersion: record.version, reason }));
const act = (role, record, action, reason = `${role} ${action}`) =>
  as(role, () =>
    actApproval({ approvalRef: record.approvalRef, expectedVersion: record.version, action, reason, requestKey: randomUUID() }),
  );
const withdraw = (role, record, note = "") => act(role, record, "WITHDRAW", note);
const rejectsWith = (promise, status, text) =>
  assert.rejects(promise, (e) => {
    assert.equal(e.status ?? e.statusCode, status, e.message);
    if (text) assert.match(e.message, text);
    return true;
  });

let dayOffset = 3;
async function detectedCase() {
  const date = new Date(Date.UTC(2026, 10, dayOffset++));
  let anomaly;
  await db(async (tx) => {
    for (const [hour, minute, status] of [[9, 45, 0], [17, 0, 1]])
      await tx.attendanceDevicePunch.create({
        data: {
          tenantId: company, employeeId: people.EMPLOYEE.id, sn: "TEST-DEVICE", siteId: "HO", deviceUserId: "101",
          punchedAt: new Date(+date + (hour * 60 + minute) * 60000), status, directionVerified: true,
        },
      });
    const day = date.toISOString().slice(0, 10);
    await applyEvaluatedShifts({
      tenantId: company, from: day, to: day, employeeIds: [people.EMPLOYEE.id], db: tx, dryRun: false,
      now: new Date(+date + 3 * 86400000),
    });
    anomaly = await tx.attendanceAnomaly.findFirst({
      where: { tenantId: company, employeeId: people.EMPLOYEE.id, date, type: "LATE_CHECKIN", status: "PENDING" },
    });
  });
  assert.ok(anomaly, "the evaluator detected a late case");
  return anomaly;
}
const raiseSelf = async (reason = "my own explanation") => {
  const anomaly = await detectedCase();
  const record = await as("EMPLOYEE", () =>
    raiseRuleRequest({ user: userOf("EMPLOYEE"), anomalyId: anomaly.id, reason, requestKey: randomUUID() }),
  );
  return { anomaly, record };
};
const raiseOnBehalf = async (reason = "filed from the gate register") => {
  const anomaly = await detectedCase();
  const record = await as("HR", () =>
    raiseRuleRequestOnBehalf({ user: userOf("HR"), anomalyId: anomaly.id, reason, requestKey: randomUUID() }),
  );
  return { anomaly, record };
};

await setup();
people.HR2 = await db((tx) =>
  tx.employee.create({
    data: {
      tenant_id: company, employee_code: "EMP-HR2", employeeCategory: "EMPLOYEE",
      userId: 100000 + Math.floor(Math.random() * 1e8), first_name: "Fictional", status: "Active",
      employement_status: "Active", hire_date: new Date("2026-01-01"),
    },
  }),
);

test("fixed stages: who may edit and withdraw, and until when", { timeout: 300000 }, async (t) => {
  await t.test("the employee edits and withdraws their own request; HR, the manager and Management may not", async () => {
    const { anomaly, record } = await raiseSelf();
    for (const action of ["EDIT_REASON", "WITHDRAW"])
      assert.ok((await actionsOf("EMPLOYEE", record)).includes(action), `employee is offered ${action}`);
    for (const role of ["HR", "MANAGER", "MANAGEMENT"]) {
      const offered = await actionsOf(role, record);
      assert.ok(!offered.includes("EDIT_REASON") && !offered.includes("WITHDRAW"), `${role} is offered neither`);
    }
    await rejectsWith(edit("HR", record, "HR wording"), 403, /Only the employee who raised/);
    await rejectsWith(withdraw("MANAGER", record), 403, /Only the employee who raised/);
    const out = await withdraw("EMPLOYEE", record, "raised the wrong day");
    assert.equal(out.record.stage, "WITHDRAWN");
    const stored = await readCase(anomaly.id);
    assert.equal(stored.status, "PENDING", "the case itself stays open");
    assert.equal(stored.raisedById, null);
    assert.equal(stored.reason, null);
    const audits = await db((tx) =>
      tx.attendanceRuleAudit.findMany({ where: { tenantId: company, anomalyId: anomaly.id, action: "REQUEST_WITHDRAWN" } }),
    );
    assert.equal(audits.length, 1);
    assert.equal(audits[0].data.reason, "my own explanation");
    assert.equal(audits[0].data.note, "raised the wrong day");
    assert.equal(out.record.history.at(-1).action, "WITHDRAW");
  });

  await t.test("a withdrawn case can be raised again, as a new round of the same request", async () => {
    const { anomaly, record } = await raiseSelf("first try");
    await withdraw("EMPLOYEE", record);
    const again = await as("EMPLOYEE", () =>
      raiseRuleRequest({ user: userOf("EMPLOYEE"), anomalyId: anomaly.id, reason: "second try", requestKey: randomUUID() }),
    );
    assert.equal(again.approvalRef, record.approvalRef);
    assert.notEqual(again.stage, "WITHDRAWN");
    assert.equal((await readCase(anomaly.id)).reason, "second try");
  });

  await t.test("once the next approver acts, the employee can neither edit nor withdraw", async () => {
    const { record } = await raiseSelf();
    const verified = await act("HR", record, "VERIFY", "verified");
    await rejectsWith(edit("EMPLOYEE", verified.record, "late change"), 409, /next approver has already acted/);
    await rejectsWith(withdraw("EMPLOYEE", verified.record), 409, /next approver has already acted/);
    assert.ok(!(await actionsOf("EMPLOYEE", verified.record)).includes("WITHDRAW"));
  });

  await t.test("HR's verified on-behalf request: HR (any HR) and the line manager edit and withdraw it until Management decides", async () => {
    const { record } = await raiseOnBehalf("first wording");
    assert.equal(record.stage, "MANAGEMENT", "the filing was HR's verification");
    for (const role of ["HR", "HR2", "MANAGER"])
      for (const action of ["EDIT_REASON", "WITHDRAW"])
        assert.ok((await actionsOf(role, record)).includes(action), `${role} is offered ${action}`);
    const byManager = await edit("MANAGER", record, "the manager's wording");
    const byHr2 = await edit("HR2", byManager.record, "another HR's wording");
    assert.equal(byHr2.record.stage, "MANAGEMENT");
    await rejectsWith(edit("EMPLOYEE", byHr2.record, "mine"), 403, /raised on your behalf/);
    await rejectsWith(withdraw("EMPLOYEE", byHr2.record), 403, /raised on your behalf/);
    await rejectsWith(withdraw("MANAGEMENT", byHr2.record), 403);
    const out = await withdraw("HR", byHr2.record, "duplicate filing");
    assert.equal(out.record.stage, "WITHDRAWN");
  });

  await t.test("after Management decides nobody may edit or withdraw", async () => {
    const { record } = await raiseOnBehalf();
    const approved = await act("MANAGEMENT", record, "APPROVE", "ok");
    assert.equal(approved.record.stage, "APPROVED");
    await rejectsWith(edit("HR", approved.record, "too late"), 409, /already been decided/);
    await rejectsWith(withdraw("HR", approved.record), 409, /already been decided/);
  });

  await t.test("a returned request can be edited or withdrawn by its raiser", async () => {
    const { anomaly, record } = await raiseSelf("needs detail");
    const returned = await act("HR", record, "REVERT", "add the gate name");
    assert.equal(returned.record.stage, "INITIATOR");
    const offered = await actionsOf("EMPLOYEE", returned.record);
    assert.ok(offered.includes("EDIT_REASON"), "edit is offered");
    assert.ok(offered.includes("WITHDRAW"), "withdraw is offered");
    const edited = await edit("EMPLOYEE", returned.record, "needs detail: gate 2 reader was down");
    assert.equal((await readCase(anomaly.id)).reason, "needs detail: gate 2 reader was down");
    const withdrawn = await withdraw("EMPLOYEE", edited.record);
    assert.equal(withdrawn.record.stage, "WITHDRAWN");
    assert.equal((await readCase(anomaly.id)).raisedById, null);
  });

});

test("sealed route: the raiser's own verification does not close the window", { timeout: 300000 }, async (t) => {
  const tenant = (fn) => mcpCtx.run({ user: { tenantId: company } }, fn);
  const named = (name, action, who) => ({ name, action, approverMode: "NAMED", approverIds: [people[who].id] });
  await tenant(() =>
    matrix.saveApprovalMatrixDraft({
      tenantId: company, actorId: "test", kind: "ATTENDANCE",
      levels: [{ ...named("HR verification", "VERIFY", "HR"), satisfiedByInitiator: true }, named("Management", "APPROVE", "MANAGEMENT")],
    }),
  );
  await tenant(() => matrix.publishApprovalMatrix({ tenantId: company, actorId: "test", kind: "ATTENDANCE", reason: "test route" }));

  await t.test("HR raises on behalf (its level is settled by the filing); HR still edits and withdraws; Management never", async () => {
    const { record } = await raiseOnBehalf("routed filing");
    assert.equal(record.stage, "LEVEL");
    assert.ok((await actionsOf("HR", record)).includes("WITHDRAW"));
    assert.ok(!(await actionsOf("MANAGEMENT", record)).includes("EDIT_REASON"));
    await rejectsWith(edit("MANAGEMENT", record, "Management wording"), 403, /Management decides/);
    const edited = await edit("HR", record, "routed filing, corrected");
    const out = await withdraw("HR", edited.record);
    assert.equal(out.record.stage, "WITHDRAWN");
  });

  await t.test("an employee's request closes to the employee once HR verifies it", async () => {
    const { record } = await raiseSelf("routed self");
    assert.ok((await actionsOf("EMPLOYEE", record)).includes("WITHDRAW"));
    const verified = await act("HR", record, "VERIFY", "verified");
    await rejectsWith(withdraw("EMPLOYEE", verified.record), 409, /next approver has already acted/);
  });

  await t.test("a request Management returns goes back to HR, which may withdraw it", async () => {
    const { anomaly, record } = await raiseOnBehalf("worked till 7");
    const returned = await act("MANAGEMENT", record, "REVERT", "7 AM or 7 PM?");
    assert.equal(returned.record.stage, "INITIATOR");
    assert.ok((await actionsOf("HR", returned.record)).includes("WITHDRAW"), "HR is offered withdraw");
    assert.ok(!(await actionsOf("MANAGEMENT", returned.record)).includes("WITHDRAW"), "Management is not");
    await rejectsWith(withdraw("EMPLOYEE", returned.record), 403, /raised on your behalf/);
    await rejectsWith(withdraw("MANAGEMENT", returned.record), 403);
    const withdrawn = await withdraw("HR", returned.record, "no longer needed");
    assert.equal(withdrawn.record.stage, "WITHDRAWN");
    const after = await readCase(anomaly.id);
    assert.equal(after.raisedById, null);
    assert.equal(after.status, "PENDING");
  });
  await tenant(() => matrix.retireApprovalMatrix({ tenantId: company, actorId: "test", kind: "ATTENDANCE", reason: "back to fixed stages" }));
});
