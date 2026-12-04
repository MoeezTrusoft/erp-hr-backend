// APPROVAL-RECALL-01 — an approver takes back their own decision on an attendance request.
//
// The case goes back to PENDING, the day is priced and evaluated again without the decision, and the days that followed
// the decision (the other days of a multi-day request, and the same person's copies in other companies) are reopened with
// it, so the approver's new decision reaches them the way the first one did. A day whose payroll is locked, or whose
// payroll run is with its approvers, is never reopened: the caller is refused for the case itself, and a propagated day is
// left alone and reported.
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { dateKey } from "../lib/attendanceDates.js";
import { assertAttendancePeriodOpen, attendanceTransaction } from "./attendancePeriod.service.js";
import { reconcileRulePayroll, assertPayrollNotAwaitingApproval } from "./attendanceRulePayroll.service.js";
import { applyEvaluatedShifts } from "./attendanceWriter.service.js";

const PROPAGATED = /^(BATCH|MIRRORED)_(APPROVED|REJECTED)$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

// Put one decided case back to PENDING inside the caller's transaction. `strict` refuses a locked or in-approval day
// (the case the approver is recalling); otherwise a locked day is skipped (returns false).
async function reopenCase(tx, c, { actorId, strict, reason }) {
  if (!["APPROVED", "REJECTED"].includes(c.status) || c.evidenceState !== "ACTIVE") return false;
  try {
    await assertAttendancePeriodOpen(tx, c.tenantId, c.date, c.date);
    await assertPayrollNotAwaitingApproval(tx, { tenantId: c.tenantId, employeeId: c.employeeId, date: c.date });
  } catch (err) {
    if (strict) throw fail(409, `This decision can no longer be changed: ${err.message}`);
    return false;
  }
  if (c.decidedAfterPayrollLock) {
    if (strict) throw fail(409, "This decision was made after payroll locked the day and can no longer be changed");
    return false;
  }
  const changed = await tx.attendanceAnomaly.updateMany({
    where: { tenantId: c.tenantId, id: c.id, status: c.status, workflowVersion: c.workflowVersion },
    data: {
      status: "PENDING", decidedAt: null, decisionRole: null, reviewerId: null, reviewNote: null,
      manualDeductionDays: null, decidedAfterPayrollLock: false, workflowVersion: { increment: 1 },
    },
  });
  if (changed.count !== 1) {
    if (strict) throw fail(409, "The case changed; refresh and try again");
    return false;
  }
  await tx.attendanceRuleAudit.create({
    data: {
      tenantId: c.tenantId, employeeId: c.employeeId, anomalyId: c.id, action: "DECISION_RECALLED",
      actorId, data: { was: c.status, reason: reason ?? null },
    },
  });
  await reconcileRulePayroll(tx, { tenantId: c.tenantId, employeeId: c.employeeId, date: c.date, actorId });
  await applyEvaluatedShifts({
    tenantId: c.tenantId, employeeIds: [c.employeeId], from: dateKey(c.date), to: dateKey(c.date),
    db: tx, dryRun: false, rulesReconciliation: true, trigger: "DECISION_RECALLED",
  });
  return true;
}

// The case the approver is recalling, in the caller's own transaction. Refuses when it is not theirs to reopen.
export async function reopenOwnCase(tx, { tenantId, anomalyId, actorId, reason }) {
  const c = await tx.attendanceAnomaly.findFirst({ where: { tenantId, id: anomalyId, rulesVersion: 2 } });
  if (!c) throw fail(404, "Anomaly not found");
  await reopenCase(tx, c, { actorId, strict: true, reason });
  return c;
}

// The cases that were decided by propagation from this one: the other days of its request and the copies in the person's
// other companies (and their own request days). Reopened one by one, each in its own company's transaction; a case
// decided on its own (its own approver, or an override of that day) is left alone.
export async function reopenPropagated({ tenantId, anomalyId, actorId, reason }, db = prisma) {
  const origin = await db.attendanceAnomaly.findFirst({
    where: { tenantId, id: anomalyId },
    select: { id: true, mirrorGroupId: true, requestBatchId: true },
  });
  if (!origin) return { reopened: [], left: [] };
  const seen = new Set([`${tenantId}:${anomalyId}`]);
  const reopened = [];
  const left = [];
  let frontier = [origin];
  for (let pass = 0; pass < 2 && frontier.length; pass += 1) {
    const where = [];
    for (const f of frontier) {
      if (f.mirrorGroupId) where.push({ mirrorGroupId: f.mirrorGroupId });
      if (f.requestBatchId) where.push({ requestBatchId: f.requestBatchId });
    }
    if (!where.length) break;
    const found = await db.attendanceAnomaly.findMany({
      where: { OR: where, status: { in: ["APPROVED", "REJECTED"] }, evidenceState: "ACTIVE" },
    });
    frontier = [];
    for (const c of found) {
      const key = `${c.tenantId}:${c.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const latest = await db.attendanceRuleAudit.findFirst({
        where: { tenantId: c.tenantId, anomalyId: c.id, action: { in: ["BATCH_APPROVED", "BATCH_REJECTED", "MIRRORED_APPROVED", "MIRRORED_REJECTED", "MANAGEMENT_DECISION"] } },
        orderBy: { id: "desc" },
        select: { action: true },
      });
      if (!PROPAGATED.test(latest?.action ?? "")) {
        left.push({ tenantId: c.tenantId, anomalyId: c.id, reason: "decided on its own" });
        continue;
      }
      try {
        const done = await attendanceTransaction(db, c.tenantId, async (tx) => {
          const ok = await reopenCase(tx, c, { actorId, strict: false, reason });
          if (ok && c.factHash)
            await tx.hrApprovalRequest.updateMany({
              where: { tenantId: c.tenantId, kind: "ATTENDANCE", sourceRef: `${c.id}@${c.factHash}`, stage: { in: ["APPROVED", "REJECTED"] } },
              data: { stage: "MANAGEMENT", execution: "PENDING", version: { increment: 1 } },
            });
          return ok;
        });
        if (done) {
          reopened.push({ tenantId: c.tenantId, anomalyId: c.id });
          frontier.push(c);
        } else left.push({ tenantId: c.tenantId, anomalyId: c.id, reason: "payroll covers the day" });
      } catch (err) {
        logger.error({ err, tenantId: c.tenantId, anomalyId: c.id }, "attendance recall: could not reopen a propagated day");
        left.push({ tenantId: c.tenantId, anomalyId: c.id, reason: "could not be reopened" });
      }
    }
  }
  return { reopened, left };
}
