// ATT-WFH-BATCH-01 — a request for several days is decided once; the approver may decline single days.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const writes = [];
const fakeTx = {
  $executeRaw: async () => 1,
  attendanceAnomaly: { updateMany: jest.fn(async (a) => { writes.push(a); return { count: 1 }; }) },
  hrApprovalRequest: { updateMany: jest.fn(async () => ({ count: 1 })) },
  attendanceRuleAudit: { create: jest.fn(async () => ({ id: 1 })) },
};
const day = (d) => new Date(`${d}T00:00:00Z`);
const rows = [
  { id: 11, tenantId: "t1", employeeId: 5, factHash: "h11", date: day("2026-12-02"), status: "PENDING", requestBatchId: "b1" },
  { id: 12, tenantId: "t1", employeeId: 5, factHash: "h12", date: day("2026-12-03"), status: "PENDING", requestBatchId: "b1" },
  { id: 13, tenantId: "t1", employeeId: 5, factHash: "h13", date: day("2026-12-04"), status: "APPROVED", requestBatchId: "b1" },
];
const db = {
  attendanceAnomaly: {
    findFirst: jest.fn(async ({ where }) => rows.find((r) => r.id === where.id) ?? null),
    findMany: jest.fn(async ({ where }) =>
      rows.filter((r) => r.requestBatchId === where.requestBatchId && (!where.status || r.status === where.status) && r.id !== where.id?.not),
    ),
  },
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/services/attendancePeriod.service.js", () => ({
  attendanceTransaction: async (_db, _t, fn) => fn(fakeTx),
  assertAttendancePeriodOpen: async () => {},
  lockAttendancePeriod: async () => {},
}));
jest.unstable_mockModule("../../src/services/attendanceRulePayroll.service.js", () => ({ reconcileRulePayroll: async () => {} }));
jest.unstable_mockModule("../../src/services/attendanceWriter.service.js", () => ({ applyEvaluatedShifts: async () => {} }));

jest.unstable_mockModule("../../src/services/attendanceRules.service.js", () => ({
  raiseRuleRequest: async () => ({}), raiseRuleRequestOnBehalf: async () => ({}),
}));

const { decideBatchMembers, batchDaysFor } = await import("../../src/services/attendanceRequestBatch.service.js");

describe("multi-day attendance request", () => {
  beforeEach(() => { writes.length = 0; });

  it("approves the other open days and skips a day that is already decided", async () => {
    const { applied } = await decideBatchMembers({ tenantId: "t1", anomalyId: 11, decision: "APPROVED", comment: "ok", deciderName: "M1" }, db);
    expect(applied.map((a) => [a.anomalyId, a.decision])).toEqual([[12, "APPROVED"]]);
  });

  it("declines the days the approver names and approves the rest", async () => {
    rows[2].status = "PENDING";
    const { applied } = await decideBatchMembers({ tenantId: "t1", anomalyId: 11, decision: "APPROVED", rejectedDates: ["2026-12-03"], deciderName: "M1" }, db);
    expect(applied.map((a) => [a.date, a.decision])).toEqual([["2026-12-03", "REJECTED"], ["2026-12-04", "APPROVED"]]);
    rows[2].status = "APPROVED";
  });

  it("a rejection rejects every open day", async () => {
    const { applied } = await decideBatchMembers({ tenantId: "t1", anomalyId: 11, decision: "REJECTED", rejectedDates: [], deciderName: "M1" }, db);
    expect(applied.every((a) => a.decision === "REJECTED")).toBe(true);
  });

  it("lists the days with the current one marked", async () => {
    const days = await batchDaysFor(db, "t1", 12);
    expect(days.map((d) => [d.date, d.current])).toEqual([["2026-12-02", false], ["2026-12-03", true], ["2026-12-04", false]]);
  });
});
