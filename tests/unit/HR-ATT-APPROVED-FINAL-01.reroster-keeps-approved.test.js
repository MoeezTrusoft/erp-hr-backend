// HR-ATT-APPROVED-FINAL-01 (2026-12-04) — an approved case is final. A roster
// change after the approval re-keys the day's session, and re-evaluation used to
// close or re-state the approved case. The database refuses any content change
// under an APPROVED request (HR-4204), so the evaluation job failed on every
// retry and blocked the November timesheet submit (Trusoft and JOC).
import { describe, it, expect, jest } from "@jest/globals";

jest.unstable_mockModule("../../src/services/attendanceRulePayroll.service.js", () => ({
  reconcileRulePayroll: async () => {},
}));

const { syncRuleCases } = await import("../../src/services/attendanceRuleCases.service.js");

const TENANT = "40314ef4-0a81-4390-b631-b3ad3f21f523";
const DAY = new Date("2026-11-24T00:00:00.000Z");

const approved = (extra = {}) => ({
  id: 3409,
  tenantId: TENANT,
  employeeId: 485,
  date: DAY,
  type: "MISSING_CHECKIN",
  status: "APPROVED",
  decisionRole: "Management",
  evidenceState: "ACTIVE",
  rulesVersion: 2,
  sourceKind: "RULES_V2",
  sourceRef: "rules-v2:485:2026-11-24T09:00:00.000Z:MISSING_CHECKIN",
  sessionKey: "2026-11-24T09:00:00.000Z",
  factHash: "approved-hash",
  workflowVersion: 3,
  ...extra,
});

function fakeDb(rows, approvedRequests = rows.filter((r) => r.status === "APPROVED")) {
  const created = [];
  const updated = [];
  const refs = approvedRequests.map((r) => `${r.id}@${r.factHash}`);
  const db = {
    attendanceAnomaly: {
      findMany: async () => rows,
      update: async ({ where, data }) => {
        const row = rows.find((r) => r.id === where.id);
        // The hr_approval_guard trigger: content under an APPROVED request is immutable.
        if (row && refs.includes(`${row.id}@${row.factHash}`))
          throw new Error("HR-4204: Approved request content is immutable; create a new request");
        updated.push({ id: where.id, data });
        return row;
      },
      create: async ({ data }) => {
        if (rows.some((r) => r.sourceRef === data.sourceRef))
          throw new Error("unique constraint on (tenantId, sourceKind, sourceRef)");
        const row = { id: 9000 + created.length, ...data };
        created.push(row);
        return row;
      },
    },
    hrApprovalRequest: {
      updateMany: async () => ({ count: 0 }),
      findMany: async ({ where }) =>
        refs.filter((ref) => where.stage === "APPROVED" && where.sourceRef.in.includes(ref)).map((sourceRef) => ({ sourceRef })),
    },
    attendanceRuleAudit: { create: async () => ({}) },
  };
  return { db, created, updated };
}

const session = (sessionKey, anomalies) => ({
  sessionKey,
  verdict: { status: "MISSING_CHECKIN", processingState: "FINALIZED", issues: [], anomalies },
});

describe("re-evaluation keeps an approved case", () => {
  it("leaves the approved case alone when a new roster re-keys the session", async () => {
    const { db, created, updated } = fakeDb([approved()]);
    await syncRuleCases(db, {
      tenantId: TENANT,
      employeeId: 485,
      day: DAY,
      sessions: [session("2026-11-24T15:00:00.000Z", [{ type: "MISSING_CHECKIN" }])],
    });
    expect(updated).toEqual([]);
    // The new session's evidence still gets its own case.
    expect(created.map((r) => r.sessionKey)).toEqual(["2026-11-24T15:00:00.000Z"]);
  });

  it("leaves the approved case alone when its evidence changes in the same session", async () => {
    const { db, created, updated } = fakeDb([approved()]);
    await syncRuleCases(db, {
      tenantId: TENANT,
      employeeId: 485,
      day: DAY,
      sessions: [session("2026-11-24T09:00:00.000Z", [{ type: "MISSING_CHECKIN", expectedTime: "10:00" }])],
    });
    expect(updated).toEqual([]);
    expect(created).toEqual([]);
  });

  it("still closes an approved case with no Approval Centre request when the punch turns up", async () => {
    const { db, updated } = fakeDb([approved()], []);
    await syncRuleCases(db, { tenantId: TENANT, employeeId: 485, day: DAY, sessions: [] });
    expect(updated[0]).toMatchObject({ id: 3409, data: { status: "RESOLVED" } });
  });

  it("still closes an undecided case that is no longer detected", async () => {
    const { db, updated } = fakeDb([approved({ status: "PENDING", decisionRole: null })]);
    await syncRuleCases(db, { tenantId: TENANT, employeeId: 485, day: DAY, sessions: [] });
    expect(updated[0]).toMatchObject({ id: 3409, data: { status: "RESOLVED" } });
  });
});
