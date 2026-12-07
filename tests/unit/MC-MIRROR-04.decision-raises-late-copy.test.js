// MULTI-COMPANY-MIRROR-04 (2026-12-07) — the copy of a case in the person's other company can be detected AFTER the
// origin was raised (production: HomeVision raised 16:43, Homenet detected its copy 17:25). The raise-time mirror
// found nothing, and the decision later skipped the copy as "no approval request", so the two companies disagreed.
// A decision now raises such a copy first (same person/device/shift rule as a live raise), then decides it.
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const HV = "61b7eb53-ab6e-413f-9d9a-1ecf4e071e73";
const HN = "8ff0533b-62f6-4be9-a78e-69adf49e00bc";
const DAY = new Date("2026-11-03T00:00:00.000Z");
const PATTERN = { schedule_pattern: { shift: { from: "10:00", to: "18:00" }, offDays: [7] } };
const ENROLMENT = { sn: "TTQ5261300360", deviceUserId: "306", effectiveFrom: DAY };

const matches = (row, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("notIn" in v) return !v.notIn.includes(row[k]);
      if ("not" in v) return row[k] !== v.not;
      if ("startsWith" in v) return String(row[k]).startsWith(v.startsWith);
      return true; // date ranges and OR clauses: every fixture row is in force
    }
    if (v instanceof Date) return +row[k] === +v;
    return row[k] === v;
  });

let state;
function fresh(withCopyInGroup) {
  state = {
    cases: [
      { id: 2967, tenantId: HV, employeeId: 159, date: DAY, type: "LATE_CHECKIN", rulesVersion: 2, evidenceState: "ACTIVE",
        status: "APPROVED", factHash: "h", reason: "medical issue.", raisedByName: null, mirrorGroupId: "g",
        expectedTime: new Date("2026-11-03T10:00:00Z"), actualTime: new Date("2026-11-03T16:52:26Z") },
      { id: 2980, tenantId: HN, employeeId: 559, date: DAY, type: "LATE_CHECKIN", rulesVersion: 2, evidenceState: "ACTIVE",
        status: "PENDING", factHash: "h", reason: null, mirrorGroupId: withCopyInGroup ? "g" : null,
        expectedTime: new Date("2026-11-03T10:00:00Z"), actualTime: new Date("2026-11-03T16:52:26Z") },
    ],
    employees: [
      { id: 159, tenant_id: HV, personId: "p", userId: 7, status: "Active", employement_status: "Active", employee_name: "A" },
      { id: 559, tenant_id: HN, personId: "p", userId: 7, status: "Active", employement_status: "Active", employee_name: "A" },
    ],
    requests: [{ id: "r-hv", tenantId: HV, kind: "ATTENDANCE", sourceRef: "2967@h", stage: "APPROVED" }],
    audits: [],
  };
}

const db = {
  $executeRaw: async () => 1,
  attendanceAnomaly: {
    findFirst: async ({ where }) => state.cases.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }) => state.cases.filter((r) => matches(r, where)),
    updateMany: async ({ where, data }) => {
      const rows = state.cases.filter((r) => matches(r, where));
      for (const r of rows)
        for (const [k, v] of Object.entries(data)) if (!(v && typeof v === "object" && "increment" in v)) r[k] = v;
      return { count: rows.length };
    },
  },
  employee: {
    findFirst: async ({ where }) => state.employees.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }) => state.employees.filter((r) => matches(r, where)),
  },
  employeeDeviceEnrolment: { findMany: async () => [ENROLMENT] },
  workSchedule: { findFirst: async () => PATTERN },
  approvalMatrix: { findFirst: async () => ({ id: 1, levels: [] }) },
  hrApprovalRequest: {
    findFirst: async ({ where }) => state.requests.find((r) => matches(r, where)) ?? null,
    updateMany: async ({ where, data }) => {
      const rows = state.requests.filter((r) => matches(r, where));
      for (const r of rows) r.stage = data.stage;
      return { count: rows.length };
    },
  },
  attendanceRuleAudit: { create: async ({ data }) => state.audits.push(data) },
};

const raised = [];
jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/services/attendancePeriod.service.js", () => ({
  attendanceTransaction: async (_d, _t, fn) => fn(db),
  assertAttendancePeriodOpen: async () => {},
  lockAttendancePeriod: async () => {},
}));
jest.unstable_mockModule("../../src/services/attendanceRulePayroll.service.js", () => ({ reconcileRulePayroll: async () => {} }));
jest.unstable_mockModule("../../src/services/attendanceWriter.service.js", () => ({ applyEvaluatedShifts: async () => {} }));
// The target company's own raise: files the request against the copy, as the real service does.
jest.unstable_mockModule("../../src/services/attendanceRules.service.js", () => ({
  raiseRuleRequest: async ({ user, anomalyId, reason }) => {
    const c = state.cases.find((r) => r.id === anomalyId);
    state.requests.push({ id: `r-${anomalyId}`, tenantId: user.tenantId, kind: "ATTENDANCE", sourceRef: `${anomalyId}@${c.factHash}`, stage: "LEVEL" });
    c.reason = reason;
    raised.push({ tenantId: user.tenantId, anomalyId });
    return { approvalRef: `r-${anomalyId}` };
  },
  raiseRuleRequestOnBehalf: async () => {
    throw new Error("the copy's owner has a login; nothing is filed on their behalf");
  },
}));

const { mirrorDecision } = await import("../../src/services/attendanceRequestMirror.service.js");
const decide = (dryRun = false) =>
  mirrorDecision({ tenantId: HV, anomalyId: 2967, decision: "APPROVED", comment: "ok", deciderName: "MGMT-0001", dryRun });

describe("a decision reaches a copy that was detected after the raise", () => {
  beforeEach(() => {
    raised.length = 0;
  });

  it("raises the copy already in the group, then decides it", async () => {
    fresh(true);
    const r = await decide();
    expect(raised).toEqual([{ tenantId: HN, anomalyId: 2980 }]);
    expect(r.applied).toEqual([{ tenantId: HN, anomalyId: 2980, decidedAfterPayrollLock: false }]);
    expect(r.skipped).toEqual([]);
    expect(state.cases[1]).toMatchObject({ status: "APPROVED", originAnomalyId: 2967, mirrorGroupId: "g" });
    expect(state.requests.find((q) => q.id === "r-2980").stage).toBe("APPROVED");
  });

  it("raises and decides a copy that never joined the group", async () => {
    fresh(false);
    const r = await decide();
    expect(raised).toEqual([{ tenantId: HN, anomalyId: 2980 }]);
    expect(r.applied).toEqual([{ tenantId: HN, anomalyId: 2980, decidedAfterPayrollLock: false }]);
    expect(state.cases[1].status).toBe("APPROVED");
  });

  it("the dry run lists such a copy as one that would be decided, and raises nothing", async () => {
    fresh(true);
    const r = await decide(true);
    expect(raised).toEqual([]);
    expect(r.applied).toEqual([{ tenantId: HN, anomalyId: 2980 }]);
    expect(r.skipped).toEqual([]);
    expect(state.cases[1].status).toBe("PENDING");
  });

  it("still leaves a copy whose shift differs alone (the operator's independence rule)", async () => {
    fresh(true);
    db.workSchedule.findFirst = async ({ where }) =>
      where.tenantId === HN ? { schedule_pattern: { shift: { from: "07:30", to: "15:00" }, offDays: [7] } } : PATTERN;
    try {
      const r = await decide();
      expect(raised).toEqual([]);
      expect(r.applied).toEqual([]);
      expect(state.cases[1].status).toBe("PENDING");
    } finally {
      db.workSchedule.findFirst = async () => PATTERN;
    }
  });
});
