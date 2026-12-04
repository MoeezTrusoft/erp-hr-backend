// MULTI-COMPANY-MIRROR-03 (2026-12-04) — a copy of a case that was never raised has no approval request, so a
// decision cannot reach it. The dry run used to list it as "would be decided" and the write then did nothing
// (production: three Homenet cases). It is now reported as skipped, with the reason.
import { describe, it, expect, jest } from "@jest/globals";

let requestExists = false;
const SIBLING = { id: 2486, tenantId: "8ff0533b-62f6-4be9-a78e-69adf49e00bc", employeeId: 588, factHash: "h", date: new Date("2026-10-21T00:00:00Z") };
const db = {
  employee: { findFirst: jest.fn(async () => null) },
  attendanceAnomaly: {
    findFirst: jest.fn(async ({ where }) =>
      where.id === 2487 ? { id: 2487, mirrorGroupId: "g", date: SIBLING.date } : { factHash: "h" }),
    findMany: jest.fn(async () => [SIBLING]),
  },
  hrApprovalRequest: { findFirst: jest.fn(async () => (requestExists ? { id: "r" } : null)) },
};
jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/services/attendancePeriod.service.js", () => ({
  attendanceTransaction: async (_d, _t, fn) => fn({}),
  assertAttendancePeriodOpen: async () => {},
  lockAttendancePeriod: async () => {},
}));
jest.unstable_mockModule("../../src/services/attendanceRulePayroll.service.js", () => ({ reconcileRulePayroll: async () => {} }));
jest.unstable_mockModule("../../src/services/attendanceWriter.service.js", () => ({ applyEvaluatedShifts: async () => {} }));

const { mirrorDecision } = await import("../../src/services/attendanceRequestMirror.service.js");
const input = { tenantId: "61b7eb53-ab6e-413f-9d9a-1ecf4e071e73", anomalyId: 2487, decision: "REJECTED", dryRun: true };

describe("mirrorDecision dry run", () => {
  it("lists a copy with no approval request as skipped, not as decided", async () => {
    requestExists = false;
    const r = await mirrorDecision(input);
    expect(r.applied).toEqual([]);
    expect(r.skipped).toEqual([{ tenantId: SIBLING.tenantId, anomalyId: 2486, reason: expect.stringContaining("raise the case first") }]);
  });

  it("lists a copy that has its request as one that would be decided", async () => {
    requestExists = true;
    const r = await mirrorDecision(input);
    expect(r.applied).toEqual([{ tenantId: SIBLING.tenantId, anomalyId: 2486 }]);
    expect(r.skipped).toEqual([]);
  });
});
