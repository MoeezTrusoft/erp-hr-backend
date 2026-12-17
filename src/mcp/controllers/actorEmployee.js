import prisma from "../../lib/prisma.js";
import { tenantTransaction } from "../../lib/rlsTenant.js";

const INACTIVE = /inactive|terminated|exited|offboard|separated/i;

/**
 * Service tokens carry an employee id only when the RBAC user was minted with
 * one; most admin/HR sessions are not. Recruitment writes that need a real
 * employee (offer initiator, interview reviewer, createdBy stamps) resolve it
 * the same way the approval engine does: the single active Employee linked to
 * the verified user in the verified tenant. Returns the user unchanged when no
 * such employee exists, so callers keep their own "employee required" errors.
 */
export async function withActorEmployee(user = {}) {
  if (user.employeeId || !user.tenantId) return user;
  const uid = Number(user.userId);
  if (!Number.isInteger(uid) || uid <= 0) return user;
  const rows = await tenantTransaction(
    prisma,
    (tx) =>
      tx.employee.findMany({
        where: { tenant_id: user.tenantId, userId: uid },
        select: { id: true, status: true, employement_status: true },
        take: 2,
      }),
    { tenantId: user.tenantId },
  );
  if (rows.length !== 1 || INACTIVE.test(`${rows[0].status} ${rows[0].employement_status}`)) return user;
  return { ...user, employeeId: rows[0].id };
}
