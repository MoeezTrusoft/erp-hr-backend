// A change to a running loan, by approval (LOAN_ADJUSTMENT): pay it off early, pay an extra amount on top of the
// instalment, skip one month's instalment, or lower the instalment. No loan carries interest, so none of these changes what
// is owed, only when. The employee asks for their own loan, or HR files for them (that is the HR verification); Management
// decides. A payroll payment or skip names the payroll month it applies to, and payroll reads the approved row for that
// month; a direct payment (HR records money received) and a lower instalment are applied on the final approval.
import { randomUUID } from 'node:crypto';
import prisma from '../lib/prisma.js';
import { getCtx } from '../mcp/context.js';
import { tenantTransaction } from '../lib/rlsTenant.js';
import { actor } from './separation/base.js';
import { dateKey, dateOnly } from '../lib/attendanceDates.js';
import { todayInZone } from '../lib/holidayDates.js';
import { fail } from './approval/adapters.js';
import { legacySubmit } from './approval/legacy.js';
import { assertNoPayrollLoanReservation } from './payrollLoans.service.js';

export const LOAN_ADJUSTMENT_TYPES = ['EARLY_PAYOFF', 'EXTRA_PAYMENT', 'SKIP_INSTALMENT', 'CHANGE_INSTALMENT'];
export const LOAN_PAY_METHODS = ['PAYROLL', 'DIRECT'];
// How many instalments one loan may skip in total (owner has not set this yet; a default, easy to change here).
export const MAX_SKIPPED_INSTALMENTS = 2;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])(-01)?$/;
const monthStart = (value) => dateOnly(`${String(value).slice(0, 7)}-01`);

// Refuse now what the final approval would refuse later, so the person sees the reason when they ask.
async function assertAdjustable(tx, tenantId, loan, { type, method, amountMinor, month, selfId }) {
  if (loan.status !== 'ACTIVE' || loan.outstandingMinor <= 0) fail('Only a loan that is being repaid can be changed', 409);
  if (type === 'SKIP_INSTALMENT' && loan.kind !== 'LOAN') fail('A salary advance has one instalment and cannot be skipped', 409);
  if (type === 'CHANGE_INSTALMENT' && loan.kind !== 'LOAN') fail('A salary advance has one instalment and cannot be rescheduled', 409);
  if (type === 'EXTRA_PAYMENT' && amountMinor > loan.outstandingMinor) fail('The extra payment is more than the loan still owes', 409);
  if (type === 'CHANGE_INSTALMENT') {
    if (amountMinor > loan.outstandingMinor) fail('The new instalment is more than the loan still owes', 409);
    if (amountMinor === loan.monthlyInstallmentMinor) fail('That is already the instalment', 409);
  }
  if (type === 'SKIP_INSTALMENT') {
    const skipped = await tx.loanAdjustment.count({
      where: { tenantId, loanId: loan.id, type: 'SKIP_INSTALMENT', status: { in: ['PENDING', 'APPROVED'] }, ...(selfId ? { id: { not: selfId } } : {}) },
    });
    if (skipped >= MAX_SKIPPED_INSTALMENTS) fail(`A loan may skip at most ${MAX_SKIPPED_INSTALMENTS} instalments`, 409);
  }
  if (month) {
    // The month must still be open: not before this month, and no payroll for it already started.
    const thisMonth = monthStart(dateKey(todayInZone()));
    if (month < thisMonth) fail('Choose this month or a later one', 422);
    const next = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
    const run = await tx.payrollRun.findFirst({
      where: { tenantId, status: { notIn: ['FAILED', 'CANCELLED'] }, periodStart: { lt: next }, periodEnd: { gte: month } },
      select: { id: true },
    });
    if (run) fail('Payroll for that month has already started; choose a later month', 409);
  }
  if (method === 'DIRECT' || type === 'CHANGE_INSTALMENT') await assertNoPayrollLoanReservation(tx, tenantId, loan.id).catch((e) => fail(e.message, 409));
}

export async function requestLoanAdjustment(input) {
  const ctx = getCtx();
  if (!ctx.actorVerified || !ctx.user?.tenantId || !ctx.permissions?.includes('hr.approvals.self'))
    fail('A verified employee account and request permission are required', 403);
  const tenantId = ctx.user.tenantId;
  if (!LOAN_ADJUSTMENT_TYPES.includes(input.type)) fail('Select what to change on the loan', 422);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) fail('Give a reason (at least 3 characters)', 422);
  const type = input.type;
  const payment = type === 'EARLY_PAYOFF' || type === 'EXTRA_PAYMENT';
  const method = payment ? input.method : null;
  if (payment && !LOAN_PAY_METHODS.includes(method)) fail('Say whether it is paid through payroll or directly', 422);
  if (!payment && input.method) fail('Only a payment has a payment method', 422);
  const needsAmount = type === 'EXTRA_PAYMENT' || type === 'CHANGE_INSTALMENT';
  const amountMinor = needsAmount ? Number(input.amountMinor) : null;
  if (needsAmount && !(Number.isSafeInteger(amountMinor) && amountMinor > 0)) fail('Give the amount in minor currency units', 422);
  if (!needsAmount && input.amountMinor != null) fail('This change takes no amount', 422);
  const needsMonth = type === 'SKIP_INSTALMENT' || method === 'PAYROLL';
  if (needsMonth && !MONTH.test(String(input.month ?? ''))) fail('Choose the payroll month (YYYY-MM)', 422);
  if (!needsMonth && input.month) fail('This change takes no payroll month', 422);
  const month = needsMonth ? monthStart(input.month) : null;

  let onBehalf = false;
  const row = await tenantTransaction(
    prisma,
    async (tx) => {
      const filer = await actor(tx, ctx);
      const loan = await tx.loan.findFirst({ where: { id: Number(input.loanId), tenantId } });
      if (!loan) fail('Loan not found', 404);
      onBehalf = loan.employeeId !== filer.id;
      if (onBehalf && ctx.permissions?.includes('hr.approvals.verify') !== true) fail('Only HR may change another employee’s loan', 403);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:loan-adjustment:${loan.id}`}, 0))`;
      const open = await tx.loanAdjustment.findFirst({ where: { tenantId, loanId: loan.id, status: 'PENDING' }, select: { id: true } });
      if (open) fail('A change to this loan is already waiting for approval', 409);
      if (month) {
        const clash = await tx.loanAdjustment.findFirst({
          where: { tenantId, loanId: loan.id, month, status: { in: ['PENDING', 'APPROVED'] } }, select: { id: true },
        });
        if (clash) fail('This loan already has a change for that payroll month', 409);
      }
      await assertAdjustable(tx, tenantId, loan, { type, method, amountMinor, month });
      return tx.loanAdjustment.create({
        data: {
          id: randomUUID(), tenantId, loanId: loan.id, employeeId: loan.employeeId, filedById: onBehalf ? filer.id : null,
          type, method, amountMinor, month, reason,
        },
      });
    },
    { tenantId },
  );

  try {
    await legacySubmit('LOAN_ADJUSTMENT', row.id, reason, onBehalf ? { onBehalf: true } : {});
  } catch (error) {
    await prisma.loanAdjustment.deleteMany({ where: { id: row.id, tenantId, status: 'PENDING' } });
    throw error;
  }
  return { pendingApproval: true, requestId: row.id, loanId: row.loanId, type, method, amountMinor, month: month ? dateKey(month) : null, status: 'PENDING' };
}

/** Final approval applies what applies at once (a direct payment, a lower instalment); a payroll payment or skip is read by payroll for its month. */
export async function finalizeLoanAdjustment(tx, env, row, approved) {
  if (approved) {
    const { tenantId } = env;
    const loan = await tx.loan.findFirst({ where: { id: row.loanId, tenantId } });
    if (!loan) fail('Loan not found', 404);
    await assertAdjustable(tx, tenantId, loan, {
      type: row.type, method: row.method, amountMinor: row.amountMinor, month: row.month ? dateOnly(row.month) : null, selfId: row.id,
    });
    const direct = row.method === 'DIRECT';
    if (direct) {
      const paid = row.type === 'EARLY_PAYOFF' ? loan.outstandingMinor : row.amountMinor;
      const left = loan.outstandingMinor - paid;
      await tx.loanRepayment.create({
        data: { tenantId, loanId: loan.id, amountMinor: paid, settledAt: new Date(), note: `Direct payment (approved request ${row.id})` },
      });
      await tx.loan.update({ where: { id: loan.id }, data: { outstandingMinor: left, status: left <= 0 ? 'PAID_OFF' : 'ACTIVE' } });
    } else if (row.type === 'CHANGE_INSTALMENT') {
      await tx.loan.update({ where: { id: loan.id }, data: { monthlyInstallmentMinor: row.amountMinor } });
    }
    await tx.payrollAuditLog.create({
      data: {
        tenantId,
        action: 'LOAN_ADJUSTMENT_APPLIED',
        details: `Loan #${loan.id} ${row.type}${row.method ? ` (${row.method})` : ''}${row.amountMinor ? ` ${row.amountMinor}` : ''}${row.month ? ` for ${dateKey(row.month).slice(0, 7)}` : ''}: ${row.reason}`,
        oldValues: { outstandingMinor: loan.outstandingMinor, monthlyInstallmentMinor: loan.monthlyInstallmentMinor, status: loan.status },
        newValues: { requestId: row.id, type: row.type, method: row.method, amountMinor: row.amountMinor, month: row.month ? dateKey(row.month) : null },
      },
    });
  }
  await tx.loanAdjustment.update({ where: { id: row.id }, data: { status: approved ? 'APPROVED' : 'REJECTED' } });
}

/** Loan changes with their approval stage: an employee sees their own, HR and Management anyone's. */
export async function listLoanAdjustments({ loanId, employeeId } = {}) {
  const ctx = getCtx();
  if (!ctx.actorVerified || !ctx.user?.tenantId || !ctx.permissions?.includes('hr.approvals.self')) fail('A verified employee account is required', 403);
  const tenantId = ctx.user.tenantId;
  const wide = ['verify', 'approve', 'read'].some((p) => ctx.permissions?.includes(`hr.approvals.${p}`));
  return tenantTransaction(
    prisma,
    async (tx) => {
      const me = await actor(tx, ctx);
      const rows = await tx.loanAdjustment.findMany({
        where: {
          tenantId,
          ...(loanId ? { loanId: Number(loanId) } : {}),
          ...(wide ? (employeeId ? { employeeId: Number(employeeId) } : {}) : { employeeId: me.id }),
        },
        orderBy: [{ createdAt: 'desc' }],
        take: 500,
      });
      const approvals = rows.length
        ? await tx.hrApprovalRequest.findMany({ where: { tenantId, kind: 'LOAN_ADJUSTMENT', sourceRef: { in: rows.map((r) => r.id) } } })
        : [];
      const byRef = new Map(approvals.map((a) => [a.sourceRef, a]));
      return {
        items: rows.map((r) => ({
          id: r.id, loanId: r.loanId, employeeId: r.employeeId, type: r.type, method: r.method, amountMinor: r.amountMinor,
          month: r.month ? dateKey(r.month).slice(0, 7) : null, reason: r.reason, status: r.status,
          approvalRef: byRef.get(r.id)?.id ?? null, stage: byRef.get(r.id)?.stage ?? null, createdAt: r.createdAt,
        })),
      };
    },
    { tenantId },
  );
}
