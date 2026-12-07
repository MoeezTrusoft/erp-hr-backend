// Resigned, terminated, left (stopped attending without notice) or suspended, by approval (EMPLOYMENT_STATUS_CHANGE).
// HR files it with a date; HR filing is the HR verification, so it goes straight to Management. This is the quick path that
// records the date only; the full Separation workflow (notice, clearance, settlement) stays for those who want it.
// An exit ends the employment period on the date, which attendance and payroll already follow (no absences after it, pay
// prorated to it). A suspension keeps the employee employed but excuses the days, paid or unpaid (approvedLeaveDays).
import { randomUUID } from 'node:crypto';
import prisma from '../lib/prisma.js';
import { getCtx } from '../mcp/context.js';
import { tenantTransaction } from '../lib/rlsTenant.js';
import { actor } from './separation/base.js';
import { addDays, dateKey, dateOnly, employedOn } from '../lib/attendanceDates.js';
import { todayInZone } from '../lib/holidayDates.js';
import { fail } from './approval/adapters.js';
import { legacySubmit } from './approval/legacy.js';
import { assertRosterPeriodEditable } from './workScheduleService.js';
import { queueChangedShift } from './shiftGovernance.service.js';

export const STATUS_VALUES = ['RESIGNED', 'TERMINATED', 'LEFT', 'SUSPENDED'];
export const STATUS_CATEGORIES = ['RESIGNATION', 'MISCONDUCT', 'PERFORMANCE', 'ABSENCE', 'INVESTIGATION', 'OTHER'];
const EXIT = ['RESIGNED', 'TERMINATED', 'LEFT'];
const STATUS_LABEL = { RESIGNED: 'Resigned', TERMINATED: 'Terminated', LEFT: 'Left' };
const GONE = /^(resigned|terminated|left|separated)$/i;
const MAX_REQUEUE_DAYS = 93;
const OPEN_SEPARATION = { notIn: ['EXIT_COMPLETED', 'WITHDRAWN', 'CANCELLED'] };

async function periodsOf(tx, tenantId, employeeId) {
  return tx.employmentPeriod.findMany({ where: { tenantId, employeeId }, orderBy: { startDate: 'asc' } });
}

// Refuse now what the final approval would refuse later, so HR sees the reason when filing.
async function assertChangeable(tx, tenantId, subject, { newStatus, effectiveDate, endDate }, today) {
  if (GONE.test(subject.employement_status || '') || GONE.test(subject.status || ''))
    fail('This employee has already left', 409);
  const open = await tx.separation.findFirst({
    where: { tenantId, employeeCode: subject.employee_code, state: OPEN_SEPARATION },
    select: { id: true },
  });
  if (open) fail('A separation is already in progress for this employee; finish it there', 409);
  const periods = await periodsOf(tx, tenantId, subject.id);
  const first = dateKey(effectiveDate);
  if (!employedOn(subject, periods, first)) fail('The employee is not employed on that date', 409);
  if (newStatus === 'SUSPENDED') {
    if (!endDate) fail('Give the date the suspension ends', 422);
    if (dateKey(endDate) < first) fail('The suspension cannot end before it starts', 422);
    if (!employedOn(subject, periods, dateKey(endDate))) fail('The employee is not employed until the end date', 409);
    const clash = await tx.employmentStatusChange.findFirst({
      where: {
        tenantId, employeeId: subject.id, newStatus: 'SUSPENDED', status: 'APPROVED',
        effectiveDate: { lte: dateOnly(endDate) }, endDate: { gte: dateOnly(effectiveDate) },
      },
      select: { id: true },
    });
    if (clash) fail('The employee already has a suspension covering part of these days', 409);
  } else if (dateKey(addDays(first, 1)) <= today) {
    // Days after the last day are re-evaluated; refuse if a payroll period already run covers them.
    await assertRosterPeriodEditable(tx, tenantId, addDays(first, 1), dateOnly(today)).catch((e) => fail(e.message, 409));
  }
}

export async function requestEmploymentStatusChange(input) {
  const ctx = getCtx();
  if (!ctx.actorVerified || !ctx.user?.tenantId || ctx.permissions?.includes('hr.approvals.verify') !== true)
    fail('Only HR may change an employee’s employment status', 403);
  const tenantId = ctx.user.tenantId;
  if (!STATUS_VALUES.includes(input.newStatus)) fail('Select a valid employment status', 422);
  if (!STATUS_CATEGORIES.includes(input.reasonCategory)) fail('Select a valid reason category', 422);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) fail('Give a reason (at least 3 characters)', 422);
  const suspended = input.newStatus === 'SUSPENDED';
  if (suspended && typeof input.paid !== 'boolean') fail('Say whether the suspension is paid', 422);
  if (!suspended && (input.endDate || input.paid !== undefined)) fail('Only a suspension has an end date or a paid choice', 422);
  const effectiveDate = dateKey(input.effectiveDate);
  if (suspended && !input.endDate) fail('Give the date the suspension ends', 422);
  const endDate = suspended ? dateKey(input.endDate) : null;
  const today = dateKey(todayInZone());

  const row = await tenantTransaction(
    prisma,
    async (tx) => {
      const filer = await actor(tx, ctx);
      const subject = await tx.employee.findFirst({ where: { id: Number(input.employeeId), tenant_id: tenantId } });
      if (!subject) fail('Employee not found', 404);
      if (subject.id === filer.id) fail('You cannot change your own employment status', 403);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:employment-status:${subject.id}`}, 0))`;
      const pending = await tx.employmentStatusChange.findFirst({
        where: { tenantId, employeeId: subject.id, status: 'PENDING' }, select: { id: true },
      });
      if (pending) fail('A status change for this employee is already waiting for approval', 409);
      await assertChangeable(tx, tenantId, subject, { newStatus: input.newStatus, effectiveDate, endDate }, today);
      return tx.employmentStatusChange.create({
        data: {
          id: randomUUID(), tenantId, employeeId: subject.id, filedById: filer.id, newStatus: input.newStatus,
          effectiveDate: dateOnly(effectiveDate), endDate: endDate ? dateOnly(endDate) : null,
          paid: suspended ? input.paid : null, reasonCategory: input.reasonCategory, reason,
        },
      });
    },
    { tenantId },
  );

  try {
    await legacySubmit('EMPLOYMENT_STATUS_CHANGE', row.id, reason, { onBehalf: true });
  } catch (error) {
    await prisma.employmentStatusChange.deleteMany({ where: { id: row.id, tenantId, status: 'PENDING' } });
    throw error;
  }
  return { pendingApproval: true, requestId: row.id, employeeId: row.employeeId, newStatus: row.newStatus, effectiveDate, endDate, status: 'PENDING' };
}

async function requeue(tx, tenantId, employeeId, from, to) {
  const last = dateKey(to);
  for (let d = dateKey(from), n = 0; d <= last && n < MAX_REQUEUE_DAYS; d = dateKey(addDays(d, 1)), n++)
    await queueChangedShift(tx, tenantId, employeeId, dateOnly(d), last);
}

/** Final approval records the change (inside the approval's own transaction); a rejection or withdrawal only closes the request. */
export async function finalizeEmploymentStatusChange(tx, env, row, approved) {
  if (approved) {
    const { tenantId } = env;
    const today = dateKey(todayInZone());
    const subject = await tx.employee.findFirst({ where: { id: row.employeeId, tenant_id: tenantId } });
    if (!subject) fail('Employee not found', 404);
    const effective = dateKey(row.effectiveDate);
    await assertChangeable(tx, tenantId, subject, { newStatus: row.newStatus, effectiveDate: effective, endDate: row.endDate }, today);
    if (EXIT.includes(row.newStatus)) {
      const periods = await periodsOf(tx, tenantId, subject.id);
      const spell = periods.find((p) => dateKey(p.startDate) <= effective && (p.endDate == null || dateKey(p.endDate) >= effective));
      if (spell) {
        await tx.employmentPeriod.update({ where: { id: spell.id }, data: { endDate: dateOnly(effective), reason: row.newStatus, note: row.reason } });
      } else {
        const start = subject.hire_date || subject.joining_date || row.effectiveDate;
        await tx.employmentPeriod.create({
          data: { tenantId, employeeId: subject.id, startDate: dateOnly(start), endDate: dateOnly(effective), reason: row.newStatus, note: row.reason },
        });
      }
      // The directory status changes on the day; attendance and payroll already follow the period's end date.
      await tx.employee.update({
        where: { id: subject.id },
        data: {
          separatedAt: dateOnly(effective),
          ...(effective <= today ? { status: STATUS_LABEL[row.newStatus], employement_status: STATUS_LABEL[row.newStatus] } : {}),
          version: { increment: 1 },
        },
      });
      if (dateKey(addDays(effective, 1)) <= today) await requeue(tx, tenantId, subject.id, addDays(effective, 1), today);
    } else if (effective <= today) {
      await requeue(tx, tenantId, subject.id, effective, dateKey(row.endDate) < today ? dateKey(row.endDate) : today);
    }
    await tx.payrollAuditLog.create({
      data: {
        tenantId,
        action: 'EMPLOYMENT_STATUS_APPLIED',
        details: `Employee #${subject.id} ${row.newStatus} from ${effective}${row.endDate ? ` to ${dateKey(row.endDate)} (${row.paid ? 'paid' : 'unpaid'})` : ''} (${row.reasonCategory}): ${row.reason}`,
        oldValues: { status: subject.status, employementStatus: subject.employement_status },
        newValues: { requestId: row.id, newStatus: row.newStatus, effectiveDate: effective, endDate: row.endDate ? dateKey(row.endDate) : null, paid: row.paid },
      },
    });
  }
  await tx.employmentStatusChange.update({ where: { id: row.id }, data: { status: approved ? 'APPROVED' : 'REJECTED' } });
}

/** Status changes for HR and Management to see: filter by employee or state. */
export async function listEmploymentStatusChanges({ employeeId, status } = {}) {
  const ctx = getCtx();
  const wide = ['verify', 'approve', 'read'].some((p) => ctx.permissions?.includes(`hr.approvals.${p}`));
  if (!ctx.actorVerified || !ctx.user?.tenantId || !wide) fail('Employment status changes are visible to HR and Management only', 403);
  const tenantId = ctx.user.tenantId;
  return tenantTransaction(
    prisma,
    async (tx) => {
      const rows = await tx.employmentStatusChange.findMany({
        where: { tenantId, ...(employeeId ? { employeeId: Number(employeeId) } : {}), ...(status ? { status } : {}) },
        orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
        take: 500,
      });
      const approvals = rows.length
        ? await tx.hrApprovalRequest.findMany({ where: { tenantId, kind: 'EMPLOYMENT_STATUS_CHANGE', sourceRef: { in: rows.map((r) => r.id) } } })
        : [];
      const byRef = new Map(approvals.map((a) => [a.sourceRef, a]));
      const people = await tx.employee.findMany({
        where: { tenant_id: tenantId, id: { in: [...new Set(rows.flatMap((r) => [r.employeeId, r.filedById]))] } },
        select: { id: true, employee_code: true },
      });
      const code = new Map(people.map((p) => [p.id, p.employee_code]));
      return {
        items: rows.map((r) => ({
          id: r.id, employeeId: r.employeeId, employeeCode: code.get(r.employeeId) ?? null, newStatus: r.newStatus,
          effectiveDate: dateKey(r.effectiveDate), endDate: r.endDate ? dateKey(r.endDate) : null, paid: r.paid,
          reasonCategory: r.reasonCategory, reason: r.reason, status: r.status, filedByCode: code.get(r.filedById) ?? null,
          approvalRef: byRef.get(r.id)?.id ?? null, stage: byRef.get(r.id)?.stage ?? null, createdAt: r.createdAt,
        })),
      };
    },
    { tenantId },
  );
}
