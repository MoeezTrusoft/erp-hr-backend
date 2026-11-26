// tests/unit/mcp/developerOnboarding.tools.test.js — SDLC P8-R24 tool gate + dispatch.
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const service = {
  ensureDeveloperOnboarding: jest.fn(async () => ({ created: true })),
  getMentorQueue: jest.fn(async () => ({ items: [], count: 0 })),
  claimMentor: jest.fn(async () => ({ claimed: true })),
};
const seen = new Map();
jest.unstable_mockModule('../../../src/services/developerOnboarding.service.js', () => service);
jest.unstable_mockModule('../../../src/middlewares/idempotency.middleware.js', () => ({
  // One effect per key, like the real store.
  runMcpIdempotent: jest.fn(async ({ toolName, idempotencyKey, run }) => {
    const key = idempotencyKey && `${toolName}:${idempotencyKey}`;
    if (key && seen.has(key)) return { value: seen.get(key), replayed: true };
    const value = await run();
    if (key) seen.set(key, value);
    return { value, replayed: false };
  }),
}));

const { registerDeveloperOnboardingTools } = await import('../../../src/mcp/tools/developerOnboardingTools.js');
const { mcpCtx } = await import('../../../src/mcp/context.js');

const handlers = new Map();
registerDeveloperOnboardingTools({ tool: (name, ...rest) => handlers.set(name, rest[rest.length - 1]) });

const USER = { userId: '9', isAdmin: false, tenantId: 'tenant-A' };
const call = (name, args, { user = USER, permissions = {} } = {}) =>
  mcpCtx.run({ user, permissions }, () => handlers.get(name)(args));
const parse = (res) => JSON.parse(res.content[0].text);

const TOOLS = [
  { name: 'hr_onboarding_developer_ensure', action: 'CREATE', args: { employeeId: '7', projectRef: 'p' }, fn: 'ensureDeveloperOnboarding' },
  { name: 'hr_onboarding_mentor_queue', action: 'VIEW', args: {}, fn: 'getMentorQueue' },
  { name: 'hr_onboarding_mentor_claim', action: 'CREATE', args: { checklistId: '41', mentorEmployeeId: '3' }, fn: 'claimMentor' },
];

describe.each(TOOLS)('$name', ({ name, action, args, fn }) => {
  beforeEach(() => jest.clearAllMocks());

  it('allowed role: dispatches with the verified tenant', async () => {
    const res = await call(name, args, { permissions: { 'hr:onboarding': [action] } });
    expect(parse(res).success).toBe(true);
    expect(service[fn]).toHaveBeenCalledTimes(1);
    expect(service[fn].mock.calls[0][1]).toBe('tenant-A');
  });

  it('role without hr:onboarding is denied (403) and the service is not called', async () => {
    const res = await call(name, args, { permissions: { 'hr:employees': ['VIEW', 'CREATE'] } });
    expect(res.isError).toBe(true);
    expect(parse(res).status).toBe(403);
    expect(service[fn]).not.toHaveBeenCalled();
  });

  it('forged isAdmin grants nothing', async () => {
    const res = await call(name, args, { user: { ...USER, isAdmin: true } });
    expect(parse(res).status).toBe(403);
  });

  it('no session is 401', async () => {
    const res = await mcpCtx.run({}, () => handlers.get(name)(args));
    expect(res.isError).toBe(true);
    expect(parse(res).status).toBe(401);
  });
});

it('the same idempotency key on ensure has one effect', async () => {
  jest.clearAllMocks();
  const grant = { permissions: { 'hr:onboarding': ['CREATE'] } };
  const args = { employeeId: 7, projectRef: 'p', idempotencyKey: 'k-1' };
  await call('hr_onboarding_developer_ensure', args, grant);
  await call('hr_onboarding_developer_ensure', args, grant);
  expect(service.ensureDeveloperOnboarding).toHaveBeenCalledTimes(1);
  expect(service.ensureDeveloperOnboarding.mock.calls[0]).toEqual([{ employeeId: 7, projectRef: 'p' }, 'tenant-A', '9']);
});
