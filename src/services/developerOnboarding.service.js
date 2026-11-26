// src/services/developerOnboarding.service.js — SDLC P8-R24 onboarding and skills.
//
// Built on the existing onboarding module (OnboardingChecklist / OnboardingTask /
// OnboardingBuddy) and HR skills (EmployeeSkill):
//   * ensureDeveloperOnboarding — a developer who joins a project gets ONE
//     "software_developer" checklist per (tenant, employee, projectRef). A repeat
//     call (retry, redelivered join event) returns the same checklist.
//   * getMentorQueue — developer checklists still waiting for a mentor, each with
//     mentor suggestions ranked by HR skills and current mentoring load.
//   * claimMentor — a mentor takes a waiting developer. A second, different
//     mentor gets a 409 (the queue item was already taken).
// Every write appends to the checklist's activityLog in the same transaction
// (the onboarding module's audit trail). The PM starter task is created by the
// SDLC orchestrator through PM; HR only records the checklist item for it.
import prisma from "../lib/prisma.js";
import { tenantTransaction } from "../lib/rlsTenant.js";
import { requireTenant, scopedWhere, scopedData, scopedEmployeeWhere } from "../lib/tenancy.js";
import { DEVELOPER_TEMPLATE, DEVELOPER_TEMPLATE_TASKS } from "../lib/developerOnboardingTemplate.js";

const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
const name = (e) => e?.employee_name || [e?.first_name, e?.last_name].filter(Boolean).join(" ").trim() || null;
const employeeSelect = { id: true, employee_name: true, first_name: true, last_name: true, job_title: true };
const STAGE_ORDER = { pre_boarding: 0, first_week: 1, equipment: 2 };
const MAX_SUGGESTIONS = 5;
const MAX_CANDIDATES = 500;

// Not separated and not marked Inactive (null status counts as active, as elsewhere).
const activeEmployee = (tenantId, where = {}) => scopedEmployeeWhere(tenantId, {
  ...where,
  separatedAt: null,
  OR: [{ employement_status: null }, { NOT: { employement_status: { equals: "Inactive", mode: "insensitive" } } }],
});

const log = (actor, text) => ({ at: new Date().toISOString(), actor: actor ? `user:${actor}` : "system", text });
const asId = (value, field) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) fail(400, "HR-ONB-4001", `${field} must be a positive integer`);
  return n;
};

const isUniqueViolation = (e) => e?.code === "P2002" || e?.code === "23505" || e?.meta?.code === "23505"
  || /unique constraint/i.test(String(e?.message));

async function findByProject(tx, tenantId, employeeId, projectRef) {
  const rows = await tx.$queryRaw`SELECT id FROM onboarding_checklists
    WHERE "tenantId"=${tenantId}::uuid AND "employeeId"=${employeeId} AND "projectRef"=${projectRef}`;
  return rows[0]?.id ?? null;
}

const checklistInclude = {
  employee: { select: employeeSelect },
  tasks: { orderBy: { sortOrder: "asc" } },
  buddy: { include: { buddy: { select: employeeSelect } } },
};

const shape = (checklist, projectRef, created) => ({
  created,
  checklist: { ...checklist, projectRef },
  starterTask: checklist?.tasks?.find((t) => t.title === "Complete your starter task") ?? null,
});

/**
 * Give a developer the developer checklist for a project (idempotent).
 * @param {{ employeeId, projectRef, projectName?, startDate? }} args
 */
export async function ensureDeveloperOnboarding(args, tenantId, actorId) {
  requireTenant(tenantId);
  const employeeId = asId(args.employeeId, "employeeId");
  const projectRef = String(args.projectRef ?? "").trim();
  if (!projectRef || projectRef.length > 100) fail(400, "HR-ONB-4002", "projectRef must be 1-100 characters");
  const startDate = args.startDate ? new Date(args.startDate) : new Date();
  if (Number.isNaN(startDate.getTime())) fail(400, "HR-ONB-4003", "startDate must be an ISO date");

  return tenantTransaction(prisma, async (tx) => {
    // One writer per (tenant, employee, project); the unique index is the backstop.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:${employeeId}:${projectRef}`}, 0))`;
    const existingId = await findByProject(tx, tenantId, employeeId, projectRef);
    if (existingId) {
      const existing = await tx.onboardingChecklist.findFirst({ where: scopedWhere(tenantId, { id: existingId }), include: checklistInclude });
      return shape(existing, projectRef, false);
    }
    const employee = await tx.employee.findFirst({ where: activeEmployee(tenantId, { id: employeeId }), select: { id: true } });
    if (!employee) fail(404, "HR-ONB-4041", "Active employee not found in this company");

    const label = args.projectName ? String(args.projectName).trim().slice(0, 150) : projectRef;
    const created = await tx.onboardingChecklist.create({
      data: {
        ...scopedData(tenantId, {}),
        employeeId,
        title: `Developer onboarding: ${label}`,
        startDate,
        status: "NOT_STARTED",
        currentStage: "pre_boarding",
        template: DEVELOPER_TEMPLATE,
        memberAssignments: [],
        activityLog: [log(actorId, `Developer onboarding created for project ${projectRef}`)],
        tasks: {
          create: DEVELOPER_TEMPLATE_TASKS.map((t, i) => ({
            ...scopedData(tenantId, {}),
            title: t.title,
            stage: t.stage,
            category: t.category,
            assigneeType: "HR",
            completed: false,
            sortOrder: (STAGE_ORDER[t.stage] ?? 9) * 10 + i,
          })),
        },
      },
      include: checklistInclude,
    });
    try {
      await tx.$executeRaw`UPDATE onboarding_checklists SET "projectRef"=${projectRef}
        WHERE id=${created.id} AND "tenantId"=${tenantId}::uuid`;
    } catch (e) {
      if (isUniqueViolation(e)) fail(409, "HR-ONB-4091", "Developer onboarding for this project is being created; retry");
      throw e;
    }
    return shape(created, projectRef, true);
  });
}

/** Developer checklists without a mentor, oldest first, with ranked mentor suggestions. */
export async function getMentorQueue(args, tenantId) {
  requireTenant(tenantId);
  const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 50);
  const wanted = [...new Set((args?.skills ?? []).map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  const waiting = await prisma.onboardingChecklist.findMany({
    where: scopedWhere(tenantId, { template: DEVELOPER_TEMPLATE, status: { not: "COMPLETED" }, buddy: { is: null } }),
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
    take: limit,
    select: {
      id: true, employeeId: true, title: true, startDate: true, status: true,
      employee: { select: { ...employeeSelect, employeeSkills: { select: { skill: { select: { name: true } } } } } },
    },
  });
  if (!waiting.length) return { items: [], count: 0 };

  const skillsFor = (c) => wanted.length ? wanted
    : [...new Set((c.employee?.employeeSkills ?? []).map((s) => s.skill?.name?.toLowerCase()).filter(Boolean))];
  const allSkills = [...new Set(waiting.flatMap(skillsFor))];
  const newHireIds = waiting.map((c) => c.employeeId);
  const candidates = await prisma.employee.findMany({
    where: activeEmployee(tenantId, {
      id: { notIn: newHireIds },
      ...(allSkills.length ? { employeeSkills: { some: { skill: { name: { in: allSkills, mode: "insensitive" } } } } } : {}),
    }),
    take: MAX_CANDIDATES,
    orderBy: { id: "asc" },
    select: {
      ...employeeSelect,
      employeeSkills: { select: { verified: true, score: true, level: true, skill: { select: { name: true } } } },
      buddyAssignments: { where: { checklist: { status: { not: "COMPLETED" } } }, select: { id: true } },
    },
  });

  const items = waiting.map((c) => {
    const need = skillsFor(c);
    const suggestions = candidates.map((m) => {
      const matched = (m.employeeSkills ?? []).filter((s) => need.includes(s.skill?.name?.toLowerCase()));
      const score = matched.reduce((sum, s) => sum + (s.verified ? 2 : 1) + (Number(s.score) || 0) / 100, 0);
      return {
        employeeId: m.id, name: name(m), jobTitle: m.job_title ?? null,
        matchedSkills: matched.map((s) => ({ name: s.skill.name, level: s.level ?? null, verified: s.verified === true })),
        score: Math.round(score * 100) / 100,
        currentMentees: m.buddyAssignments?.length ?? 0,
      };
    }).filter((s) => !need.length || s.matchedSkills.length)
      .sort((a, b) => b.score - a.score || a.currentMentees - b.currentMentees || a.employeeId - b.employeeId)
      .slice(0, MAX_SUGGESTIONS);
    return {
      checklistId: c.id, employeeId: c.employeeId, name: name(c.employee), title: c.title,
      waitingSince: c.startDate, status: c.status, skills: need, suggestions,
    };
  });
  return { items, count: items.length };
}

/** A mentor takes a waiting developer. Same mentor again = replay; another mentor = 409. */
export async function claimMentor(args, tenantId, actorId) {
  requireTenant(tenantId);
  const checklistId = asId(args.checklistId, "checklistId");
  const mentorId = asId(args.mentorEmployeeId, "mentorEmployeeId");
  return tenantTransaction(prisma, async (tx) => {
    const rows = await tx.$queryRaw`SELECT id,"employeeId",template,status FROM onboarding_checklists
      WHERE id=${checklistId} AND "tenantId"=${tenantId}::uuid FOR UPDATE`;
    const checklist = rows[0];
    if (!checklist || checklist.template !== DEVELOPER_TEMPLATE) fail(404, "HR-ONB-4042", "Developer onboarding not found");
    if (checklist.employeeId === mentorId) fail(400, "HR-ONB-4004", "A developer cannot mentor themselves");
    const current = await tx.onboardingBuddy.findFirst({ where: scopedWhere(tenantId, { checklistId }) });
    if (current) {
      if (current.buddyId === mentorId) return { claimed: false, alreadyAssigned: true, checklistId, mentorEmployeeId: mentorId };
      fail(409, "HR-ONB-4092", "This developer already has a mentor");
    }
    if (checklist.status === "COMPLETED") fail(409, "HR-ONB-4093", "Onboarding is already completed");
    const mentor = await tx.employee.findFirst({ where: activeEmployee(tenantId, { id: mentorId }), select: { id: true } });
    if (!mentor) fail(404, "HR-ONB-4043", "Active mentor not found in this company");
    try {
      await tx.onboardingBuddy.create({ data: scopedData(tenantId, { checklistId, buddyId: mentorId }) });
    } catch (e) {
      if (isUniqueViolation(e)) fail(409, "HR-ONB-4092", "This developer already has a mentor");
      throw e;
    }
    const entry = JSON.stringify([log(actorId, `Mentor ${mentorId} assigned from the mentor queue`)]);
    await tx.$executeRaw`UPDATE onboarding_checklists
      SET "activityLog"=COALESCE("activityLog",'[]'::jsonb) || ${entry}::jsonb, updated_at=now()
      WHERE id=${checklistId} AND "tenantId"=${tenantId}::uuid`;
    return { claimed: true, alreadyAssigned: false, checklistId, mentorEmployeeId: mentorId };
  });
}

export const _internal = { activeEmployee, isUniqueViolation };
