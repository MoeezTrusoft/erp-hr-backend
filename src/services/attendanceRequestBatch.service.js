// ATT-WFH-BATCH-01 — a request for several days at once ("I worked from home on these days").
//
// Each day keeps its own case, its own request and its own place in the approval route, so nothing about a single day
// changes. What is new is that the cases are tied together by `requestBatchId`: the person raises them in one go with one
// reason, and a decision on any of them is applied to the days of the same request that are still pending. The approver
// may decline individual days while approving (`rejectedDates`, the field leave already uses); a day already decided keeps
// its decision. The days of a request are never decided one by one unless the approver chooses to.
import { randomUUID } from "node:crypto";
import prisma from "../lib/prisma.js";
import { mcpCtx } from "../lib/requestContext.js";
import { dateKey, dateOnly } from "../lib/attendanceDates.js";
import { applyCaseDecision } from "./attendanceRequestMirror.service.js";
import { raiseRuleRequest, raiseRuleRequestOnBehalf } from "./attendanceRules.service.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 31;
const fail = (status, message) => Object.assign(new Error(message), { status });

// The employee's own act, or HR's for an employee (`onBehalf`). Each date resolves to the person's open, unraised case(s)
// of that day; a date with none is reported, not an error, so one quiet day never blocks the rest.
export async function raiseDaysRequest(
  { user, dates, employeeId, reason, onBehalf = false },
  db = prisma,
) {
  const text = String(reason ?? "").trim();
  if (text.length < 3) throw fail(400, "Give a reason (at least 3 characters)");
  const days = [...new Set((dates ?? []).map(String))].sort();
  if (!days.length || days.length > MAX_DAYS || !days.every((d) => DAY.test(d)))
    throw fail(400, `Choose between 1 and ${MAX_DAYS} days`);
  const eid = onBehalf ? Number(employeeId) : Number(user.employeeId);
  if (!Number.isInteger(eid) || eid < 1) throw fail(400, "Valid employee is required");

  const batchId = randomUUID();
  const raised = [];
  const skipped = [];
  for (const day of days) {
    const cases = await db.attendanceAnomaly.findMany({
      where: {
        tenantId: user.tenantId, employeeId: eid, date: dateOnly(day), rulesVersion: 2,
        evidenceState: "ACTIVE", status: "PENDING", raisedById: null,
      },
      orderBy: { id: "asc" },
      select: { id: true, type: true },
    });
    if (!cases.length) {
      skipped.push({ date: day, reason: "No open case on this day" });
      continue;
    }
    for (const c of cases) {
      try {
        const args = { user, anomalyId: c.id, reason: text };
        const record = onBehalf
          ? await raiseRuleRequestOnBehalf({ ...args, employeeId: eid }, db)
          : await raiseRuleRequest(args, db);
        await db.attendanceAnomaly.updateMany({
          where: { tenantId: user.tenantId, id: c.id },
          data: { requestBatchId: batchId },
        });
        raised.push({ date: day, type: c.type, anomalyId: c.id, approvalRef: record?.approvalRef ?? null });
      } catch (err) {
        skipped.push({ date: day, reason: String(err?.message ?? err) });
      }
    }
  }
  if (!raised.length) throw fail(422, "None of those days has an open case to request");
  return { batchId, raised, skipped };
}

// The days of the request a case belongs to, for the review screen. null when it is a single-day request.
export async function batchDaysFor(db, tenantId, anomalyId) {
  const own = await db.attendanceAnomaly.findFirst({
    where: { tenantId, id: anomalyId },
    select: { requestBatchId: true },
  });
  if (!own?.requestBatchId) return null;
  const rows = await db.attendanceAnomaly.findMany({
    where: { tenantId, requestBatchId: own.requestBatchId, evidenceState: "ACTIVE" },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { id: true, date: true, status: true },
  });
  if (rows.length < 2) return null;
  return rows.map((r) => ({
    date: dateKey(r.date),
    decision: ["APPROVED", "REJECTED"].includes(r.status) ? r.status : "PENDING",
    current: r.id === anomalyId,
  }));
}

// The pending days of the request, other than the one just decided.
export async function pendingBatchMembers(db, tenantId, anomalyId) {
  const own = await db.attendanceAnomaly.findFirst({
    where: { tenantId, id: anomalyId },
    select: { requestBatchId: true },
  });
  if (!own?.requestBatchId) return [];
  return db.attendanceAnomaly.findMany({
    where: {
      tenantId, requestBatchId: own.requestBatchId, id: { not: anomalyId },
      status: "PENDING", evidenceState: "ACTIVE",
    },
    select: { id: true, tenantId: true, employeeId: true, factHash: true, date: true },
  });
}

// A decision on one day applies to the others still pending: approved days stay approved except `rejectedDates`, which
// are rejected; a rejection rejects them all. Same effect as a decision on each (status, sealed request, re-pricing,
// re-evaluation, payroll-lock flag).
export async function decideBatchMembers(
  { tenantId, anomalyId, decision, rejectedDates = [], comment, deciderName, deductionDays },
  db = prisma,
) {
  const members = await pendingBatchMembers(db, tenantId, anomalyId);
  const declined = new Set(rejectedDates);
  const applied = [];
  for (const member of members) {
    const outcome =
      decision === "REJECTED" || declined.has(dateKey(member.date)) ? "REJECTED" : "APPROVED";
    const { locked, skipped } = await applyCaseDecision(db, member, {
      decision: outcome,
      comment,
      deciderName,
      deductionDays: outcome === "REJECTED" ? deductionDays : undefined,
      fromTenant: tenantId,
      via: "request-batch",
      auditPrefix: "BATCH",
      noteSuffix: "Decided together with the other days of this request.",
    });
    if (skipped) continue;
    applied.push({ anomalyId: member.id, date: dateKey(member.date), decision: outcome, decidedAfterPayrollLock: locked });
  }
  return { applied };
}

export const inBatchContext = (fn) => mcpCtx.run({ system: true }, fn);
