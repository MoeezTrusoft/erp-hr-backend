import prisma from '../lib/prisma.js';
import { tenantTransaction } from '../lib/rlsTenant.js';
import { displayName, toIdentity } from '../lib/personIdentity.js';
import { loadAttendanceRuntime } from './attendanceSetup.service.js';
import { approvedLeaveDays, unpaidLeaveDaysByEmployee } from '../lib/approvedLeaveDays.js';
import { dateRange } from '../lib/attendanceDates.js';
import {
  payrollMonth,
  validatePayableDays,
  groupOfficePayroll,
} from '../lib/monthlyPayrollAttendance.js';
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
// HR-PAY-LEAVE-RECON-01 — unpaid leave days (rounded to the 2 decimals payableDays is stored in) per
// employee for one month, from a single query. `db` may be a transaction.
export async function unpaidLeaveForMonth(db, tenantId, employeeIds, month) {
  if (!employeeIds.length) return new Map();
  const { start, end } = payrollMonth(month);
  const rows = await approvedLeaveDays(db, { tenantId, employeeIds, from: start, to: end, includeSuspensions: true });
  return new Map(
    [...unpaidLeaveDaysByEmployee(rows)].map(([id, n]) => [id, Math.round(n * 100) / 100]),
  );
}
// payable + unpaid may not exceed the month (1e-9 keeps float noise from refusing a valid entry).
export const exceedsMonth = (payable, unpaid, days) =>
  Math.round(payable * 100) / 100 + unpaid > days + 1e-9;
export const fmtDays = (n) => String(Math.round(n * 100) / 100);
export function monthlyMode(runtime, employeeId, month) {
  const { start, end } = payrollMonth(month),
    modes = new Set();
  for (const day of dateRange(start, end)) {
    const info = runtime.resolve(employeeId, day);
    if (info.working === null)
      fail(
        409,
        `Attendance setup required for employee ${employeeId} on ${day}: ${info.reason}`,
      );
    if (info.reason !== 'NOT_ELIGIBLE') modes.add(info.profile.mode);
  }
  if (modes.size > 1)
    fail(
      409,
      'Attendance method changes within this month; publish a consistent operating period',
    );
  return [...modes][0] || 'NOT_ELIGIBLE';
}
export async function assertMonthlyEditable(tx, tenantId, month) {
  const { start, end } = payrollMonth(month);
  const runs = await tx.payrollRun.findMany({
    where: {
      tenantId,
      periodStart: { lte: end },
      periodEnd: { gte: start },
      status: { notIn: ['CANCELLED', 'FAILED'] },
    },
    select: { id: true, status: true },
  });
  if (runs.some((r) => r.status !== 'PENDING'))
    fail(
      409,
      'Recall or cancel the processed payroll before editing monthly attendance',
    );
  if (
    runs.length &&
    (await tx.payrollAuditLog.count({
      where: {
        tenantId,
        payrollRunId: { in: runs.map((r) => r.id) },
        action: 'TIMESHEET_SUBMITTED',
      },
    }))
  )
    fail(409, 'Unsubmit the timesheet before editing monthly attendance');
}
export async function listMonthlyAttendance({ tenantId, month }) {
  payrollMonth(month);
  const { start, end } = payrollMonth(month);
  const [employees, entries, runtime] = await Promise.all([
    prisma.employee.findMany({
      where: { tenant_id: tenantId, payroll_included: { not: false } },
      select: {
        id: true,
        employee_code: true,
        employee_name: true,
        first_name: true,
        last_name: true,
        preferred_name: true,
        // The Employee cell reads as a person (avatar, name, position ·
        // department) like the timesheet, so the payroll screen does not show
        // a bare payroll code twice.
        job_title: true,
        photo_url: true,
        Position: { select: { title: true } },
        businessUnit: { select: { name: true } },
        payrollOffice: true,
        attendanceInputMode: true,
        version: true,
      },
      orderBy: { id: 'asc' },
    }),
    prisma.monthlyPayrollAttendance.findMany({ where: { tenantId, month } }),
    loadAttendanceRuntime({ tenantId, from: start, to: end }),
  ]);
  const byId = new Map(entries.map((r) => [r.employeeId, r]));
  const unpaid = await unpaidLeaveForMonth(prisma, tenantId, employees.map((e) => e.id), month);
  return {
    month,
    days: payrollMonth(month).days,
    defaultPaidDays: Math.min(30, payrollMonth(month).days),
    items: employees.map((e) => {
      let mode,
        setupIssue = null;
      try {
        mode = monthlyMode(runtime, e.id, month);
      } catch (error) {
        mode = 'SETUP_REQUIRED';
        setupIssue = error.message;
      }
      const identity = toIdentity(e);
      return {
        id: e.id,
        name: identity.name || displayName(e) || e.employee_code || 'Employee code required',
        code: e.employee_code,
        position: identity.position,
        department: identity.department,
        photoUrl: identity.photoUrl,
        office: e.payrollOffice,
        mode,
        draftMode: e.attendanceInputMode,
        setupIssue,
        employeeVersion: e.version,
        unpaidLeaveDays: unpaid.get(e.id) ?? 0,
        entry: byId.get(e.id) || null,
      };
    }),
  };
}
export async function saveMonthlyAttendance({
  tenantId,
  employeeId,
  month,
  payableDays,
  reason,
  version,
  actorId,
}) {
  const days = validatePayableDays(month, payableDays);
  if (!reason?.trim()) fail(400, 'A reason or attendance source is required');
  return tenantTransaction(
    prisma,
    async (tx) => {
      const employee = await tx.employee.findFirst({
        where: { id: employeeId, tenant_id: tenantId },
        select: {
          id: true,
          tenant_id: true,
          payrollOffice: true,
          attendanceInputMode: true,
        },
      });
      if (!employee) fail(404, 'Employee not found');
      const { start, end } = payrollMonth(month);
      const runtime = await loadAttendanceRuntime({
        tenantId,
        from: start,
        to: end,
        db: tx,
      });
      if (monthlyMode(runtime, employeeId, month) !== 'MANUAL_MONTHLY')
        fail(
          400,
          'Publish manual monthly attendance for this employee before entering payable days',
        );
      await assertMonthlyEditable(tx, tenantId, month);
      const unpaid = (await unpaidLeaveForMonth(tx, tenantId, [employeeId], month)).get(employeeId) ?? 0;
      if (exceedsMonth(days, unpaid, payrollMonth(month).days))
        fail(
          409,
          `Payable days plus approved unpaid leave (${fmtDays(unpaid)}) exceed the ${payrollMonth(month).days} days in ${month}`,
        );
      const previous = await tx.monthlyPayrollAttendance.findFirst({
        where: { tenantId, employeeId, month },
      });
      if ((previous?.version || 0) !== version)
        fail(409, 'Attendance changed; refresh before saving');
      let saved;
      if (previous) {
        const result = await tx.monthlyPayrollAttendance.updateMany({
          where: { id: previous.id, tenantId, version },
          data: {
            payableDays: days,
            reason: reason.trim(),
            updatedById: actorId,
            version: { increment: 1 },
          },
        });
        if (result.count !== 1)
          fail(409, 'Attendance changed; refresh before saving');
        saved = await tx.monthlyPayrollAttendance.findFirst({
          where: { id: previous.id, tenantId },
        });
      } else
        saved = await tx.monthlyPayrollAttendance.create({
          data: {
            tenantId,
            employeeId,
            month,
            payableDays: days,
            reason: reason.trim(),
            updatedById: actorId,
          },
        });
      await tx.payrollAuditLog.create({
        data: {
          tenantId,
          employeeId,
          action: 'MONTHLY_ATTENDANCE_SAVED',
          details: JSON.stringify({
            month,
            actorId,
            reason: reason.trim(),
            previousDays: previous?.payableDays?.toString() ?? null,
            payableDays: days,
            version: saved.version,
          }),
        },
      });
      return saved;
    },
    { tenantId, txOptions: { isolationLevel: 'Serializable' } },
  );
}
export async function assignPayrollOffice({
  tenantId,
  employeeId,
  office,
  mode,
  version,
  reason,
  actorId,
}) {
  if (
    !office?.trim() ||
    office.trim().length > 100 ||
    !['DEVICE', 'MANUAL_MONTHLY'].includes(mode) ||
    !reason?.trim()
  )
    fail(400, 'Office, attendance method and reason are required');
  return tenantTransaction(
    prisma,
    async (tx) => {
      const previous = await tx.employee.findFirst({
        where: { tenant_id: tenantId, id: employeeId },
        select: {
          id: true,
          version: true,
          payrollOffice: true,
          attendanceInputMode: true,
        },
      });
      if (!previous) fail(404, 'Employee not found');
      if (previous.version !== version)
        fail(409, 'Employee changed; refresh before saving');
      const busy = await tx.payrollRun.findFirst({
        where: {
          tenantId,
          status: { in: ['PROCESSING', 'COMPLETED', 'APPROVED'] },
        },
      });
      if (busy)
        fail(
          409,
          'Finish or cancel open payroll processing before changing office or attendance method',
        );
      const changed = await tx.employee.updateMany({
        where: { id: employeeId, tenant_id: tenantId, version },
        data: {
          payrollOffice: office.trim(),
          attendanceInputMode: mode,
          version: { increment: 1 },
        },
      });
      if (changed.count !== 1)
        fail(409, 'Employee changed; refresh before saving');
      await tx.payrollAuditLog.create({
        data: {
          tenantId,
          employeeId,
          action: 'PAYROLL_OFFICE_ASSIGNED',
          details: JSON.stringify({
            actorId,
            reason: reason.trim(),
            previous: {
              office: previous.payrollOffice,
              mode: previous.attendanceInputMode,
            },
            office: office.trim(),
            mode,
          }),
        },
      });
      return {
        id: employeeId,
        office: office.trim(),
        mode,
        version: version + 1,
      };
    },
    { tenantId, txOptions: { isolationLevel: 'Serializable' } },
  );
}
export async function getOfficePayroll({ tenantId, runId }) {
  const run = await prisma.payrollRun.findFirst({
    where: { tenantId, id: runId },
  });
  if (!run) fail(404, 'Payroll run not found');
  const rows = await prisma.payrollPayslip.findMany({
    where: { tenantId, payrollRunId: runId },
    select: {
      id: true,
      employeeId: true,
      payrollOffice: true,
      attendanceInputMode: true,
      payableDays: true,
      grossAmount: true,
      totalDeductions: true,
      netAmount: true,
      employee: {
        select: {
          employee_name: true,
          first_name: true,
          last_name: true,
          employee_code: true,
        },
      },
    },
    orderBy: { employeeId: 'asc' },
  });
  return {
    runId,
    currencyCode: run.currencyCode,
    periodStart: run.periodStart,
    periodEnd: run.periodEnd,
    ...groupOfficePayroll(
      rows.map((r) => ({
        ...r,
        name:
          displayName(r.employee) || `Employee #${r.employeeId} (record unavailable)`,
        code: r.employee?.employee_code ?? null,
        employee: undefined,
      })),
    ),
  };
}
export async function assertMonthlyInputsComplete({ tenantId, month }) {
  const { start, end } = payrollMonth(month);

  const employees = await prisma.employee.findMany({
    where: {
      tenant_id: tenantId,
      payroll_included: { not: false },
      OR: [
        { status: { equals: 'active', mode: 'insensitive' } },
        {
          employmentPeriods: {
            some: {
              startDate: { lte: end },
              OR: [{ endDate: null }, { endDate: { gte: start } }],
            },
          },
        },
      ],
    },
    select: { id: true, employee_code: true, first_name: true, last_name: true, attendanceInputMode: true },
  });
  if (!employees.length) return;
  // §362 — a manual-monthly employee must have entered their payable days before
  // the month is submitted, so processing cannot silently pay a full month (and HR
  // does not have to unsubmit the timesheet to enter them). The published setup is
  // authoritative for the method; the employee's own field is the fallback.
  let runtime = null;
  try {
    runtime = await loadAttendanceRuntime({ tenantId, from: start, to: end });
  } catch {
    runtime = null;
  }
  const entries = await prisma.monthlyPayrollAttendance.findMany({
    where: { tenantId, month },
    select: { employeeId: true, payableDays: true },
  });
  const byId = new Map(entries.map((r) => [r.employeeId, r]));
  for (const employee of employees) {
    let mode = employee.attendanceInputMode;
    if (runtime) {
      try {
        mode = monthlyMode(runtime, employee.id, month);
      } catch {
        continue; // A setup gap blocks processing, not the timesheet.
      }
    }
    if (mode !== 'MANUAL_MONTHLY') continue;
    const input = byId.get(employee.id);
    if (!input)
      fail(
        409,
        `Enter payable days for ${month} in Payroll Setup > Offices & monthly attendance before submitting the timesheet: ${employee.employee_code || [employee.first_name, employee.last_name].filter(Boolean).join(' ') || 'employee ' + employee.id}`,
      );
    // An explicit zero is a valid entry and stays allowed.
    validatePayableDays(month, input.payableDays);
  }
}
