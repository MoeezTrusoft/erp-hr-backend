// A different shift (or a day off) for one employee on one day, by approval (DAY_SHIFT_CHANGE). The employee asks, or HR
// files for them. Like an anomaly request it lands at HR verification and Management decides; HR filing for an employee is
// the HR verification. Only the final approval writes that day's shift, and it queues the day for re-evaluation in the
// same transaction, so a shift can never change without its attendance being re-evaluated.
import { randomUUID } from 'node:crypto';
import prisma from '../lib/prisma.js';
import { getCtx } from '../mcp/context.js';
import { tenantTransaction } from '../lib/rlsTenant.js';
import { actor } from './separation/base.js';
import { dateKey, dateOnly } from '../lib/attendanceDates.js';
import { loadAttendanceRuntime } from '../lib/attendanceRuntime.js';
import { settleCrossesMidnight, validateSchedulePattern } from '../lib/schedulePattern.js';
import { todayInZone } from '../lib/holidayDates.js';
import { fail } from './approval/adapters.js';
import { legacySubmit } from './approval/legacy.js';
import { assertRosterPeriodEditable } from './workScheduleService.js';
import { queueChangedShift } from './shiftGovernance.service.js';

export const DAY_SHIFT_CATEGORIES = ['BUSINESS_NEED', 'PERSONAL', 'OTHER'];
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
// Why a day cannot take another shift: the shift would not count on that day, or the day has no usable roster.
const REFUSED = {
  APPROVED_LEAVE: 'The employee is on approved leave that day',
  HOLIDAY: 'That day is a holiday for the employee',
  NOT_ELIGIBLE: 'The employee is not employed on that day',
  MANUAL_MONTHLY: 'The employee is paid monthly without attendance',
  MISSING_ROSTER: 'The employee has no roster on that day',
  CONFLICTING_ROSTER: 'The employee has more than one roster on that day',
  INVALID_ROSTER: "The employee's roster for that day is not valid",
  MISSING_CALENDAR: 'The employee has no holiday calendar for that day',
};

// Whose request is this: the caller's own, or (HR only) an employee's HR files for.
async function subjectOf(tx, ctx, filer, tenantId, employeeId) {
  if (employeeId == null || Number(employeeId) === filer.id) return filer;
  if (ctx.permissions?.includes('hr.approvals.verify') !== true) fail('Only HR may file a shift change for another employee', 403);
  const subject = await tx.employee.findFirst({ where: { id: Number(employeeId), tenant_id: tenantId } });
  if (!subject) fail('Employee not found', 404);
  return subject;
}

// Refuse now what the final approval would refuse later, so the person sees the reason when they ask.
async function assertDayChangeable(tx, tenantId, employeeId, date, { working, fromTime, toTime }) {
  await assertRosterPeriodEditable(tx, tenantId, date, date).catch((e) => fail(e.message, 409));
  const runtime = await loadAttendanceRuntime({ tenantId, from: dateOnly(date), to: dateOnly(date), db: tx });
  if (!runtime.configOn?.(dateOnly(date))) fail('Attendance is not set up for that day', 409);
  const info = runtime.resolve(employeeId, dateOnly(date));
  if (REFUSED[info.reason]) fail(REFUSED[info.reason], 409);
  if (working && !validateSchedulePattern(dayShiftPattern(info.pattern, fromTime, toTime)).valid)
    fail('That start and end time is not a valid shift for this roster', 422);
}

// DAY-SHIFT-MIDNIGHT-01 — the one-day shift on the employee's roster. Whether it crosses midnight follows its own hours,
// not the roster's: a night-crew employee given a day shift (or the reverse) was refused as "not a valid shift".
export function dayShiftPattern(base, fromTime, toTime) {
  return settleCrossesMidnight({
    ...base,
    shift: { from: fromTime, to: toTime },
    rotatingShifts: undefined, shifts: undefined, shiftByDay: undefined, cycle: undefined, offDays: [],
  });
}

export async function requestDayShiftChange(input) {
  const ctx = getCtx();
  if (!ctx.actorVerified || !ctx.user?.tenantId || !ctx.permissions?.includes('hr.approvals.self'))
    fail('A verified employee account and request permission are required', 403);
  const tenantId = ctx.user.tenantId;
  const working = input.working !== false;
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) fail('Give a reason (at least 3 characters)', 422);
  if (!DAY_SHIFT_CATEGORIES.includes(input.reasonCategory)) fail('Select a valid reason category', 422);
  const day = dateKey(input.date);
  if (working) {
    if (!CLOCK.test(input.fromTime ?? '') || !CLOCK.test(input.toTime ?? '')) fail('Give the shift start and end as HH:MM', 422);
    if (input.fromTime === input.toTime) fail('The shift cannot start and end at the same time', 422);
  } else if (input.fromTime || input.toTime || input.templateId) fail('A day off has no shift times', 422);

  let onBehalf = false;
  const row = await tenantTransaction(
    prisma,
    async (tx) => {
      const filer = await actor(tx, ctx);
      const subject = await subjectOf(tx, ctx, filer, tenantId, input.employeeId);
      onBehalf = subject.id !== filer.id;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:day-shift:${subject.id}:${day}`}, 0))`;
      const open = await tx.dayShiftChangeRequest.findFirst({
        where: { tenantId, employeeId: subject.id, date: dateOnly(day), status: 'PENDING' },
        select: { id: true },
      });
      if (open) fail('A shift change for this day is already waiting for approval', 409);
      await assertDayChangeable(tx, tenantId, subject.id, day, { working, fromTime: input.fromTime, toTime: input.toTime });
      return tx.dayShiftChangeRequest.create({
        data: {
          id: randomUUID(), tenantId, employeeId: subject.id, filedById: onBehalf ? filer.id : null, date: dateOnly(day), working,
          fromTime: working ? input.fromTime : null, toTime: working ? input.toTime : null,
          templateId: working && input.templateId ? Number(input.templateId) : null,
          reasonCategory: input.reasonCategory, reason,
        },
      });
    },
    { tenantId },
  );

  try {
    await legacySubmit('DAY_SHIFT_CHANGE', row.id, reason, onBehalf ? { onBehalf: true } : {});
  } catch (error) {
    await prisma.dayShiftChangeRequest.deleteMany({ where: { id: row.id, tenantId, status: 'PENDING' } });
    throw error;
  }
  return { pendingApproval: true, requestId: row.id, employeeId: row.employeeId, date: day, status: 'PENDING' };
}

/** Final approval writes the day's shift and queues re-evaluation (inside the approval's own transaction); a rejection or withdrawal only closes the request. */
export async function finalizeDayShiftChange(tx, env, row, approved) {
  if (approved) {
    const { tenantId } = env;
    const date = dateOnly(row.date);
    await assertRosterPeriodEditable(tx, tenantId, date, date);
    const before = await tx.shiftAssignment.findMany({ where: { tenantId, employeeId: row.employeeId, date } });
    // One shift row per employee and day: a swap or an earlier change for this day is replaced, and kept in the audit.
    await tx.shiftAssignment.deleteMany({ where: { tenantId, employeeId: row.employeeId, date } });
    await tx.shiftAssignment.create({
      data: {
        tenantId, employeeId: row.employeeId, date, shiftType: 'morning',
        status: row.working ? 'on_shift' : 'off',
        fromTime: row.working ? row.fromTime : null, toTime: row.working ? row.toTime : null, templateId: row.templateId,
      },
    });
    await queueChangedShift(tx, tenantId, row.employeeId, date, dateKey(todayInZone()));
    await tx.payrollAuditLog.create({
      data: {
        tenantId,
        action: 'DAY_SHIFT_CHANGE_APPLIED',
        details: `Shift for employee #${row.employeeId} on ${dateKey(date)}: ${row.working ? `${row.fromTime}-${row.toTime}` : 'day off'} (${row.reasonCategory}): ${row.reason}`,
        oldValues: before.map((a) => ({ status: a.status, fromTime: a.fromTime, toTime: a.toTime, templateId: a.templateId })),
        newValues: { requestId: row.id, date: dateKey(date), working: row.working, fromTime: row.fromTime, toTime: row.toTime },
      },
    });
  }
  await tx.dayShiftChangeRequest.update({ where: { id: row.id }, data: { status: approved ? 'APPROVED' : 'REJECTED' } });
}

/** Shift changes in a date range, for the Timesheet to mark the days: HR sees anyone's, an employee only their own. */
export async function listDayShiftChanges({ from, to, employeeId }) {
  const ctx = getCtx();
  if (!ctx.actorVerified || !ctx.user?.tenantId || !ctx.permissions?.includes('hr.approvals.self'))
    fail('A verified employee account is required', 403);
  const tenantId = ctx.user.tenantId;
  const wide = ['verify', 'approve', 'read'].some((p) => ctx.permissions?.includes(`hr.approvals.${p}`));
  return tenantTransaction(
    prisma,
    async (tx) => {
      const me = await actor(tx, ctx);
      const where = {
        tenantId, date: { gte: dateOnly(from), lte: dateOnly(to) },
        ...(wide ? (employeeId ? { employeeId: Number(employeeId) } : {}) : { employeeId: me.id }),
      };
      const rows = await tx.dayShiftChangeRequest.findMany({ where, orderBy: [{ date: 'asc' }, { createdAt: 'desc' }] });
      const approvals = rows.length
        ? await tx.hrApprovalRequest.findMany({ where: { tenantId, kind: 'DAY_SHIFT_CHANGE', sourceRef: { in: rows.map((r) => r.id) } } })
        : [];
      const byRef = new Map(approvals.map((a) => [a.sourceRef, a]));
      const people = await tx.employee.findMany({
        where: { tenant_id: tenantId, id: { in: [...new Set(rows.flatMap((r) => [r.employeeId, r.filedById].filter(Boolean)))] } },
        select: { id: true, employee_code: true },
      });
      const code = new Map(people.map((p) => [p.id, p.employee_code]));
      return {
        items: rows.map((r) => ({
          id: r.id, employeeId: r.employeeId, employeeCode: code.get(r.employeeId) ?? null, date: dateKey(r.date),
          working: r.working, fromTime: r.fromTime, toTime: r.toTime, reasonCategory: r.reasonCategory, reason: r.reason,
          status: r.status, filedByCode: r.filedById ? (code.get(r.filedById) ?? null) : null,
          approvalRef: byRef.get(r.id)?.id ?? null, stage: byRef.get(r.id)?.stage ?? null, createdAt: r.createdAt,
        })),
      };
    },
    { tenantId },
  );
}
