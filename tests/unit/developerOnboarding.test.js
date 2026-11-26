// tests/unit/developerOnboarding.test.js — SDLC P8-R24 onboarding and skills.
// DB-free: prisma and the tenant transaction are mocked; the service's tenant
// scoping, idempotency, ranking and conflict rules are asserted.
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const tx = {
  $executeRaw: jest.fn(async () => 1),
  $queryRaw: jest.fn(async () => []),
  onboardingChecklist: { findFirst: jest.fn(), create: jest.fn() },
  onboardingBuddy: { findFirst: jest.fn(), create: jest.fn() },
  employee: { findFirst: jest.fn() },
};
const prismaMock = {
  onboardingChecklist: { findMany: jest.fn() },
  employee: { findMany: jest.fn() },
};
const tenantTransaction = jest.fn(async (_client, fn) => fn(tx));

jest.unstable_mockModule('../../src/lib/prisma.js', () => ({ default: prismaMock, prisma: prismaMock }));
jest.unstable_mockModule('../../src/lib/rlsTenant.js', () => ({ tenantTransaction }));

const { ensureDeveloperOnboarding, getMentorQueue, claimMentor } = await import('../../src/services/developerOnboarding.service.js');
const { DEVELOPER_TEMPLATE_TASKS } = await import('../../src/lib/developerOnboardingTemplate.js');

const TENANT = '11111111-1111-4111-8111-111111111111';
const sqlText = (call) => call[0].join('?');
const reset = () => {
  for (const group of [tx, prismaMock]) for (const v of Object.values(group)) {
    if (typeof v === 'function') v.mockReset?.();
    else for (const fn of Object.values(v)) fn.mockReset();
  }
  tx.$executeRaw.mockResolvedValue(1);
  tx.$queryRaw.mockResolvedValue([]);
};

describe('ensureDeveloperOnboarding — a new developer gets the checklist and starter task on joining a project', () => {
  beforeEach(() => {
    reset();
    tx.employee.findFirst.mockResolvedValue({ id: 7 });
    tx.onboardingChecklist.create.mockImplementation(async ({ data }) => ({
      id: 41, ...data, tasks: data.tasks.create.map((t, i) => ({ id: 100 + i, ...t })),
    }));
  });

  it('creates one software_developer checklist with the starter task, scoped to the tenant, with an activity entry', async () => {
    const res = await ensureDeveloperOnboarding({ employeeId: '7', projectRef: 'p-uuid', projectName: 'Payments' }, TENANT, '9');
    expect(res.created).toBe(true);
    expect(res.checklist.projectRef).toBe('p-uuid');
    expect(res.starterTask.title).toBe('Complete your starter task');
    const { data } = tx.onboardingChecklist.create.mock.calls[0][0];
    expect(data).toMatchObject({ tenantId: TENANT, employeeId: 7, template: 'software_developer', title: 'Developer onboarding: Payments' });
    expect(data.tasks.create).toHaveLength(DEVELOPER_TEMPLATE_TASKS.length);
    expect(data.tasks.create.every((t) => t.tenantId === TENANT && t.completed === false)).toBe(true);
    expect(data.activityLog[0]).toMatchObject({ actor: 'user:9', text: expect.stringContaining('p-uuid') });
    // Employee lookup is scoped to this company and to active employees.
    expect(tx.employee.findFirst.mock.calls[0][0].where).toMatchObject({ id: 7, tenant_id: TENANT, separatedAt: null });
    // Advisory lock, then projectRef stamped on the new row of this tenant only.
    expect(sqlText(tx.$executeRaw.mock.calls[0])).toContain('pg_advisory_xact_lock');
    const update = tx.$executeRaw.mock.calls[1];
    expect(sqlText(update)).toContain('UPDATE onboarding_checklists SET "projectRef"=');
    expect(update.slice(1)).toEqual(['p-uuid', 41, TENANT]);
  });

  it('a repeated join (retry or redelivered event) returns the same checklist and creates nothing', async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ id: 41 }]);
    tx.onboardingChecklist.findFirst.mockResolvedValue({ id: 41, tasks: [{ title: 'Complete your starter task' }] });
    const res = await ensureDeveloperOnboarding({ employeeId: 7, projectRef: 'p-uuid' }, TENANT, '9');
    expect(res.created).toBe(false);
    expect(res.checklist.id).toBe(41);
    expect(tx.onboardingChecklist.create).not.toHaveBeenCalled();
    const lookup = tx.$queryRaw.mock.calls[0];
    expect(sqlText(lookup)).toContain('"tenantId"=');
    expect(lookup.slice(1)).toEqual([TENANT, 7, 'p-uuid']);
    expect(tx.onboardingChecklist.findFirst.mock.calls[0][0].where).toMatchObject({ id: 41, tenantId: TENANT });
  });

  it('another company\'s employee is not found (404) and nothing is written', async () => {
    tx.employee.findFirst.mockResolvedValue(null);
    await expect(ensureDeveloperOnboarding({ employeeId: 7, projectRef: 'p' }, TENANT, '9')).rejects.toMatchObject({ status: 404 });
    expect(tx.onboardingChecklist.create).not.toHaveBeenCalled();
  });

  it('a concurrent duplicate hitting the unique index is a 409, not a second checklist', async () => {
    tx.$executeRaw.mockResolvedValueOnce(1).mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 'P2010', meta: { code: '23505' } }));
    await expect(ensureDeveloperOnboarding({ employeeId: 7, projectRef: 'p' }, TENANT, '9')).rejects.toMatchObject({ status: 409, code: 'HR-ONB-4091' });
  });

  it('fails closed without a tenant and rejects bad input', async () => {
    tenantTransaction.mockClear();
    await expect(ensureDeveloperOnboarding({ employeeId: 7, projectRef: 'p' }, undefined, '9')).rejects.toMatchObject({ code: 'HR-TENANT-REQUIRED' });
    await expect(ensureDeveloperOnboarding({ employeeId: 'x', projectRef: 'p' }, TENANT, '9')).rejects.toMatchObject({ status: 400 });
    await expect(ensureDeveloperOnboarding({ employeeId: 7, projectRef: ' ' }, TENANT, '9')).rejects.toMatchObject({ status: 400 });
    await expect(ensureDeveloperOnboarding({ employeeId: 7, projectRef: 'p', startDate: 'nope' }, TENANT, '9')).rejects.toMatchObject({ status: 400 });
    expect(tenantTransaction).not.toHaveBeenCalled();
  });
});

describe('getMentorQueue — mentors ranked by HR skills', () => {
  beforeEach(reset);
  const skill = (name, extra = {}) => ({ skill: { name }, verified: false, score: null, level: null, ...extra });

  it('lists waiting developers and ranks mentors by matched skills, verified first, then lighter load', async () => {
    prismaMock.onboardingChecklist.findMany.mockResolvedValue([{
      id: 41, employeeId: 7, title: 'Developer onboarding: Payments', startDate: new Date('2026-11-20'), status: 'NOT_STARTED',
      employee: { id: 7, employee_name: 'New Dev', employeeSkills: [skill('Node.js'), skill('PostgreSQL')] },
    }]);
    prismaMock.employee.findMany.mockResolvedValue([
      { id: 2, employee_name: 'A', employeeSkills: [skill('node.js')], buddyAssignments: [{ id: 1 }, { id: 2 }] },
      { id: 3, employee_name: 'B', employeeSkills: [skill('Node.js', { verified: true, score: 90 }), skill('PostgreSQL')], buddyAssignments: [] },
      { id: 4, employee_name: 'C', employeeSkills: [skill('Node.js')], buddyAssignments: [] },
      { id: 5, employee_name: 'D', employeeSkills: [skill('Figma')], buddyAssignments: [] },
    ]);
    const res = await getMentorQueue({}, TENANT);
    expect(res.count).toBe(1);
    const item = res.items[0];
    expect(item).toMatchObject({ checklistId: 41, employeeId: 7, skills: ['node.js', 'postgresql'] });
    expect(item.suggestions.map((s) => s.employeeId)).toEqual([3, 4, 2]);
    expect(item.suggestions[0]).toMatchObject({ score: 3.9, currentMentees: 0 });
    // Queue and candidates are tenant-scoped; the new hires never mentor themselves.
    expect(prismaMock.onboardingChecklist.findMany.mock.calls[0][0].where).toMatchObject({
      tenantId: TENANT, template: 'software_developer', buddy: { is: null },
    });
    expect(prismaMock.employee.findMany.mock.calls[0][0].where).toMatchObject({ tenant_id: TENANT, separatedAt: null, id: { notIn: [7] } });
  });

  it('explicit skills override the developer\'s own and an empty queue reads no employees', async () => {
    prismaMock.onboardingChecklist.findMany.mockResolvedValue([]);
    expect(await getMentorQueue({ skills: ['React'] }, TENANT)).toEqual({ items: [], count: 0 });
    expect(prismaMock.employee.findMany).not.toHaveBeenCalled();
    await expect(getMentorQueue({}, null)).rejects.toMatchObject({ code: 'HR-TENANT-REQUIRED' });
  });
});

describe('claimMentor — the mentor queue conflict rules', () => {
  beforeEach(() => {
    reset();
    tx.$queryRaw.mockResolvedValue([{ id: 41, employeeId: 7, template: 'software_developer', status: 'NOT_STARTED' }]);
    tx.onboardingBuddy.findFirst.mockResolvedValue(null);
    tx.employee.findFirst.mockResolvedValue({ id: 3 });
    tx.onboardingBuddy.create.mockResolvedValue({ id: 1 });
  });

  it('assigns the mentor and writes the activity entry in the same transaction', async () => {
    const res = await claimMentor({ checklistId: '41', mentorEmployeeId: '3' }, TENANT, '9');
    expect(res).toEqual({ claimed: true, alreadyAssigned: false, checklistId: 41, mentorEmployeeId: 3 });
    expect(tx.onboardingBuddy.create).toHaveBeenCalledWith({ data: { tenantId: TENANT, checklistId: 41, buddyId: 3 } });
    expect(sqlText(tx.$queryRaw.mock.calls[0])).toContain('FOR UPDATE');
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual([41, TENANT]);
    const audit = tx.$executeRaw.mock.calls.at(-1);
    expect(sqlText(audit)).toContain('"activityLog"');
    expect(JSON.parse(audit[1])[0]).toMatchObject({ actor: 'user:9', text: expect.stringContaining('Mentor 3') });
    expect(tx.employee.findFirst.mock.calls[0][0].where).toMatchObject({ id: 3, tenant_id: TENANT, separatedAt: null });
  });

  it('the same mentor again is a no-op; a different mentor gets 409', async () => {
    tx.onboardingBuddy.findFirst.mockResolvedValue({ buddyId: 3 });
    expect(await claimMentor({ checklistId: 41, mentorEmployeeId: 3 }, TENANT, '9')).toMatchObject({ claimed: false, alreadyAssigned: true });
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 4 }, TENANT, '9')).rejects.toMatchObject({ status: 409, code: 'HR-ONB-4092' });
    expect(tx.onboardingBuddy.create).not.toHaveBeenCalled();
  });

  it('a lost race on the unique buddy row is a 409', async () => {
    tx.onboardingBuddy.create.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 3 }, TENANT, '9')).rejects.toMatchObject({ status: 409 });
  });

  it('refuses other checklists, self-mentoring, completed onboarding and unknown mentors', async () => {
    tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 3 }, TENANT, '9')).rejects.toMatchObject({ status: 404 });
    tx.$queryRaw.mockResolvedValueOnce([{ id: 41, employeeId: 7, template: 'engineering', status: 'NOT_STARTED' }]);
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 3 }, TENANT, '9')).rejects.toMatchObject({ status: 404 });
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 7 }, TENANT, '9')).rejects.toMatchObject({ status: 400 });
    tx.$queryRaw.mockResolvedValueOnce([{ id: 41, employeeId: 7, template: 'software_developer', status: 'COMPLETED' }]);
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 3 }, TENANT, '9')).rejects.toMatchObject({ status: 409 });
    tx.employee.findFirst.mockResolvedValue(null);
    await expect(claimMentor({ checklistId: 41, mentorEmployeeId: 3 }, TENANT, '9')).rejects.toMatchObject({ status: 404 });
    expect(tx.onboardingBuddy.create).not.toHaveBeenCalled();
  });
});
