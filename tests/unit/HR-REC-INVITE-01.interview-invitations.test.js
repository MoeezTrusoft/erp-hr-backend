// HR-REC-INVITE — automated interview invitations: everyone's real calendar,
// the AI slot pick (with a rule fallback), the emailed pick-a-slot link and the
// candidate booking a slot.
import { jest } from "@jest/globals";

const T = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-16T05:00:00Z"); // Wed 10:00 in Asia/Karachi
let tables;
let seq;
let aiAnswer;
let mailFails;
const mails = [];
const booked = [];

const inList = (v, list) => (list ? list.includes(v) : true);
const db = {
  application: {
    findFirst: jest.fn(async ({ where }) => {
      const a = tables.application.find((x) => x.id === where.id && x.tenantId === where.tenantId);
      return a ? { ...a, candidate: tables.candidate[a.candidateId], jobRequisition: { id: 3, title: "Backend Engineer", status: "OPEN" } } : null;
    }),
  },
  employee: {
    findMany: jest.fn(async ({ where }) => tables.employee.filter((e) => inList(e.id, where.id?.in))),
    findFirst: jest.fn(async ({ where }) => tables.employee.find((e) => e.id === where.id) ?? null),
  },
  shiftAssignment: { findMany: jest.fn(async ({ where }) => tables.shiftAssignment.filter((s) => inList(s.employeeId, where.employeeId.in))) },
  workSchedule: { findMany: jest.fn(async () => []) },
  employeeHolidayCalendar: { findMany: jest.fn(async () => []) },
  holiday: { findMany: jest.fn(async () => []) },
  leaveRequest: { findMany: jest.fn(async () => []) },
  interview: {
    findMany: jest.fn(async ({ where }) =>
      tables.interview.filter(
        (iv) =>
          iv.status === where.status &&
          (where.OR.some((o) => o.applicationId === iv.applicationId) ||
            iv.interviewers.some((x) => where.OR[0].interviewers.some.employeeId.in.includes(x.employeeId))),
      ),
    ),
  },
  interviewInvite: {
    findMany: jest.fn(async ({ where }) =>
      tables.invite.filter(
        (i) =>
          (!where.status || i.status === where.status) &&
          (!where.applicationId || i.applicationId === where.applicationId) &&
          (!where.id?.notIn || !where.id.notIn.includes(i.id)) &&
          (!where.id?.in || where.id.in.includes(i.id)) &&
          (!where.interviewerIds?.hasSome || i.interviewerIds.some((x) => where.interviewerIds.hasSome.includes(x))) &&
          (!where.expiresAt?.gt || i.expiresAt > where.expiresAt.gt),
      ),
    ),
    findFirst: jest.fn(async ({ where }) => {
      const i = tables.invite.find((x) => x.id === where.id);
      if (!i) return null;
      const a = tables.application.find((x) => x.id === i.applicationId);
      return { ...i, application: { id: a.id, candidate: tables.candidate[a.candidateId], jobRequisition: { id: 3, title: "Backend Engineer" } } };
    }),
    findUnique: jest.fn(async ({ where }) => tables.invite.find((x) => x.tokenHash === where.tokenHash) ?? null),
    create: jest.fn(async ({ data }) => {
      const row = { id: ++seq, status: "SENT", emailStatus: null, emailError: null, bookedStart: null, bookedAt: null, interviewId: null, createdAt: NOW, ...data };
      tables.invite.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }) => {
      const i = tables.invite.find((x) => x.id === where.id);
      Object.assign(i, data);
      return db.interviewInvite.findFirst({ where: { id: i.id } });
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      const rows = tables.invite.filter((i) => (where.id?.in ? where.id.in.includes(i.id) : i.id === where.id) && (!where.status || i.status === where.status));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    }),
  },
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/lib/rlsTenant.js", () => ({ tenantTransaction: async (client, fn) => fn(client) }));
jest.unstable_mockModule("../../src/lib/approvedLeaveDays.js", () => ({
  approvedLeaveDays: jest.fn(async () => tables.leave),
}));
jest.unstable_mockModule("../../src/services/jdMatching.service.js", () => ({
  askJson: jest.fn(async () => {
    if (aiAnswer instanceof Error) throw aiAnswer;
    return aiAnswer;
  }),
}));
jest.unstable_mockModule("../../src/services/preInterviewTest.service.js", () => ({ assertInterviewGate: jest.fn(async () => undefined) }));
jest.unstable_mockModule("../../src/services/interview.service.js", () => ({
  scheduleInterview: jest.fn(async (args) => {
    if (args.applicationId === 99) throw new Error("db down");
    booked.push(args);
    return { id: 500, interviewers: args.interviewerIds.map((id) => ({ employee: tables.employee.find((e) => e.id === id) })) };
  }),
}));
jest.unstable_mockModule("../../src/services/commMail.client.js", () => ({
  sendSystemEmail: jest.fn(async (mail) => {
    if (mailFails) throw new Error("The email service could not be reached.");
    mails.push(mail);
    return { id: "m1" };
  }),
}));

const A = await import("../../src/lib/interviewAvailability.js");
const svc = await import("../../src/services/interviewScheduling.service.js");
const { mcpCtx } = await import("../../src/mcp/context.js");

const asHr = (fn) => mcpCtx.run({ user: { tenantId: T, userId: "u1" }, permissions: [] }, fn);
const at = (day, hhmm) => A.zonedTime(day, hhmm);

beforeEach(() => {
  seq = 0;
  aiAnswer = null;
  mailFails = false;
  mails.length = 0;
  booked.length = 0;
  process.env.HR_KIOSK_CREDENTIAL_SECRET = "test-secret";
  delete process.env.OPENAI_API_KEY;
  delete process.env.HR_INVITE_BASE_URL;
  process.env.ALLOWED_ORIGINS = "http://erp.example.test";
  tables = {
    application: [
      { id: 14, tenantId: T, stage: "screening", status: "open", candidateId: 1 },
      { id: 15, tenantId: T, stage: "screening", status: "open", candidateId: 2 },
      { id: 99, tenantId: T, stage: "screening", status: "open", candidateId: 1 },
    ],
    candidate: { 1: { id: 1, firstName: "Zain", lastName: "Ahmed", email: "zain@example.test" }, 2: { id: 2, firstName: "No", lastName: "Mail", email: "" } },
    employee: [
      { id: 1, employee_name: "Sara Khan", work_email: "sara@example.test" },
      { id: 2, employee_name: "Ali Raza", email: "ali@example.test" },
    ],
    shiftAssignment: [],
    leave: [],
    interview: [],
    invite: [],
  };
});

describe("availability rules", () => {
  test("reads work hours in the company zone, and weekends are off by default", () => {
    const thu = A.workWindows({ day: "2026-12-17" });
    expect(thu.windows[0].start.toISOString()).toBe("2026-12-17T04:00:00.000Z");
    expect(A.localTime(thu.windows[0].end)).toBe("17:00");
    expect(A.workWindows({ day: "2026-12-19" })).toMatchObject({ windows: [], off: "Weekend" });
  });

  test("a shift assignment wins over the default week", () => {
    const sat = A.workWindows({ day: "2026-12-19", assignment: { status: "on_shift", fromTime: "10:00", toTime: "14:00" } });
    expect(sat.windows.map((w) => A.localTime(w.start) + "-" + A.localTime(w.end))).toEqual(["10:00-14:00"]);
    expect(A.workWindows({ day: "2026-12-17", assignment: { status: "on_leave" } })).toMatchObject({ windows: [], off: "On leave" });
  });

  test("busy time with a buffer is cut out, and slots start on the half hour", () => {
    const day = A.workWindows({ day: "2026-12-17" }).windows;
    const free = A.subtract(day, [{ start: at("2026-12-17", "11:00"), end: at("2026-12-17", "12:00") }], 15);
    const starts = A.slotsIn(free, { durationMin: 60 }).map((s) => A.localTime(s.start));
    expect(starts.slice(0, 3)).toEqual(["09:00", "09:30", "12:30"]);
    expect(starts).not.toContain("10:00");
    expect(A.intersect(free, [{ start: at("2026-12-17", "12:00"), end: at("2026-12-17", "13:00") }]).map((w) => A.localTime(w.start))).toEqual(["12:15"]);
  });
});

describe("finding common slots", () => {
  test("skips leave days and booked interviews; picks by rule, one a day, with reasons", async () => {
    tables.leave = [{ employeeId: 2, date: "2026-12-17" }];
    tables.interview = [{ id: 1, applicationId: 3, status: "SCHEDULED", scheduledAt: at("2026-12-18", "10:30"), durationMinutes: 60, interviewers: [{ employeeId: 1 }] }];
    const r = await asHr(() =>
      svc.findSlots({ tenantId: T, applicationId: 14, interviewerIds: [1, 2], durationMinutes: 60, from: "2026-12-17", to: "2026-12-21", count: 3, now: NOW }),
    );
    expect(r.aiUsed).toBe(false);
    expect(r.slots).toHaveLength(3);
    // Thursday is leave, the weekend is off: Friday and Monday both get a slot first.
    expect(new Set(r.slots.map((s) => s.day))).toEqual(new Set(["2026-12-18", "2026-12-21"]));
    expect(r.slots.every((s) => s.day !== "2026-12-17" && s.day !== "2026-12-19")).toBe(true);
    // Sara's 10:30-11:30 interview (+15 min) blocks 09:30-12:30 starts on Friday.
    const fri = r.slots.filter((s) => s.day === "2026-12-18").map((s) => s.time);
    expect(fri.every((t) => t < "09:30" || t >= "12:00")).toBe(true);
    expect(r.slots[0].reason).toMatch(/interviewers are free/);
    expect(r.interviewers[1].days[0]).toMatchObject({ day: "2026-12-17", off: "On leave", freeMinutes: 0 });
    expect(r.days.find((d) => d.day === "2026-12-17").everyoneFree).toBe(false);
  });

  test("the AI picks from the free options and invalid picks are ignored", async () => {
    process.env.OPENAI_API_KEY = "set";
    aiAnswer = { picks: [{ index: 999, reason: "bad" }, { index: 0, reason: "Earliest comfortable time" }, { index: 1, reason: "overlaps" }] };
    const r = await asHr(() =>
      svc.findSlots({ tenantId: T, applicationId: 14, interviewerIds: [1], durationMinutes: 60, from: "2026-12-17", to: "2026-12-17", count: 2, now: NOW }),
    );
    expect(r.aiUsed).toBe(true);
    expect(r.slots).toEqual([expect.objectContaining({ day: "2026-12-17", reason: "Earliest comfortable time" })]);
  });

  test("falls back to rules when the AI fails, and says so", async () => {
    process.env.OPENAI_API_KEY = "set";
    aiAnswer = new Error("down");
    const r = await asHr(() =>
      svc.findSlots({ tenantId: T, applicationId: 14, interviewerIds: [1], durationMinutes: 60, from: "2026-12-17", to: "2026-12-18", count: 2, now: NOW }),
    );
    expect(r.aiUsed).toBe(false);
    expect(r.slots).toHaveLength(2);
    expect(r.note).toMatch(/picked by rule/);
  });

  test("checks the range and the people", async () => {
    await expect(asHr(() => svc.findSlots({ tenantId: T, applicationId: 14, interviewerIds: [1], from: "2026-12-01", now: NOW }))).rejects.toMatchObject({ status: 400 });
    await expect(asHr(() => svc.findSlots({ tenantId: T, applicationId: 14, interviewerIds: [1], from: "2026-12-17", to: "2027-01-30", now: NOW }))).rejects.toMatchObject({ status: 400 });
    await expect(asHr(() => svc.findSlots({ tenantId: T, applicationId: 14, interviewerIds: [1, 42], now: NOW }))).rejects.toMatchObject({ status: 404 });
  });
});

const slotsFor = (day, ...times) => times.map((t) => ({ start: at(day, t).toISOString(), reason: `why ${t}` }));

describe("sending an invitation", () => {
  test("stores only a hash, emails the candidate the link, and returns it to HR", async () => {
    const r = await asHr(() =>
      svc.sendInvite({ tenantId: T, applicationId: 14, interviewerIds: [1, 2], durationMinutes: 45, interviewType: "TECHNICAL", slots: slotsFor("2026-12-17", "11:00", "14:00"), appOrigin: "http://erp.example.test", now: NOW }),
    );
    const token = r.link.split("/interview/pick/")[1];
    expect(r.link.startsWith("http://erp.example.test/interview/pick/")).toBe(true);
    expect(tables.invite[0].tokenHash).toBe(svc.hashInviteToken(token));
    expect(JSON.stringify(tables.invite[0])).not.toContain(token);
    expect(r).toMatchObject({ status: "SENT", emailStatus: "SENT", candidate: "Zain Ahmed", interviewers: [{ name: "Sara Khan" }, { name: "Ali Raza" }] });
    expect(r.slots[0].reason).toBe("why 11:00");
    expect(mails[0].to).toEqual(["zain@example.test"]);
    expect(mails[0].subject).toBe("Interview invitation: Technical interview for Backend Engineer");
    expect(mails[0].text).toContain(r.link);
    expect(mails[0].html).toContain("Choose my interview time");
  });

  test("a slot that is no longer free is refused", async () => {
    tables.interview = [{ id: 1, applicationId: 3, status: "SCHEDULED", scheduledAt: at("2026-12-17", "11:00"), durationMinutes: 60, interviewers: [{ employeeId: 2 }] }];
    await expect(
      asHr(() => svc.sendInvite({ tenantId: T, applicationId: 14, interviewerIds: [1, 2], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:00"), now: NOW })),
    ).rejects.toMatchObject({ status: 409, code: "HR-INVITE-SLOT-TAKEN" });
    expect(tables.invite).toHaveLength(0);
  });

  test("a new invitation replaces the open one, and its own held slots stay offerable", async () => {
    await asHr(() => svc.sendInvite({ tenantId: T, applicationId: 14, interviewerIds: [1], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:00"), now: NOW }));
    const r = await asHr(() => svc.sendInvite({ tenantId: T, applicationId: 14, interviewerIds: [1], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:00"), now: NOW }));
    expect(r.replaced).toBe(1);
    expect(tables.invite.map((i) => i.status)).toEqual(["CANCELLED", "SENT"]);
  });

  test("another candidate's open invitation holds its slots", async () => {
    await asHr(() => svc.sendInvite({ tenantId: T, applicationId: 14, interviewerIds: [1], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:00"), now: NOW }));
    await expect(
      asHr(() => svc.sendInvite({ tenantId: T, applicationId: 99, interviewerIds: [1], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:30"), now: NOW })),
    ).rejects.toMatchObject({ code: "HR-INVITE-SLOT-TAKEN" });
  });

  test("a candidate without an email can't be invited; a failed email is recorded, not lost", async () => {
    await expect(
      asHr(() => svc.sendInvite({ tenantId: T, applicationId: 15, interviewerIds: [1], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:00"), now: NOW })),
    ).rejects.toMatchObject({ status: 400 });
    mailFails = true;
    const r = await asHr(() => svc.sendInvite({ tenantId: T, applicationId: 14, interviewerIds: [1], durationMinutes: 60, slots: slotsFor("2026-12-17", "11:00"), now: NOW }));
    expect(r).toMatchObject({ status: "SENT", emailStatus: "FAILED" });
    expect(r.link).toMatch(/\/interview\/pick\//);
  });

  test("the link uses a served origin only", () => {
    const env = { ALLOWED_ORIGINS: "http://erp.example.test", NODE_ENV: "production" };
    expect(svc.inviteOrigin("http://erp.example.test/", env)).toBe("http://erp.example.test");
    expect(svc.inviteOrigin("https://evil.example", env)).toBe("http://erp.example.test");
    expect(svc.inviteOrigin("http://127.0.0.1:5173", { ...env, NODE_ENV: "development" })).toBe("http://127.0.0.1:5173");
    expect(svc.inviteOrigin("http://127.0.0.1:5173", { ...env, HR_INVITE_BASE_URL: "https://hr.example.test/" })).toBe("https://hr.example.test");
  });
});

describe("the candidate picks a slot", () => {
  const send = async (applicationId = 14) => {
    const r = await asHr(() =>
      svc.sendInvite({ tenantId: T, applicationId, interviewerIds: [1, 2], durationMinutes: 60, location: "Head office", slots: slotsFor("2026-12-17", "11:00", "14:00"), now: NOW }),
    );
    mails.length = 0;
    return r.link.split("/interview/pick/")[1];
  };

  test("a wrong link is refused without saying why", async () => {
    await expect(svc.openInvite({ credential: "x".repeat(32), now: NOW })).rejects.toMatchObject({ status: 403 });
    await expect(svc.openInvite({ credential: "short", now: NOW })).rejects.toMatchObject({ status: 403 });
  });

  test("opens with the role and which offered times are still free", async () => {
    const token = await send();
    tables.interview = [{ id: 7, applicationId: 3, status: "SCHEDULED", scheduledAt: at("2026-12-17", "14:00"), durationMinutes: 30, interviewers: [{ employeeId: 2 }] }];
    const v = await svc.openInvite({ credential: token, now: NOW });
    expect(v).toMatchObject({ status: "SENT", candidate: "Zain", jobTitle: "Backend Engineer", location: "Head office", zone: "Asia/Karachi" });
    expect(v.slots.map((s) => s.available)).toEqual([true, false]);
    expect(JSON.stringify(v)).not.toMatch(/tenant|tokenHash|zain@/);
  });

  test("booking creates the interview with the existing code and confirms by email", async () => {
    const token = await send();
    const start = at("2026-12-17", "11:00").toISOString();
    const r = await svc.bookInvite({ credential: token, start, now: NOW });
    expect(r).toMatchObject({ status: "BOOKED", bookedStart: start, location: "Head office" });
    expect(booked[0]).toMatchObject({ applicationId: 14, scheduledAt: start, durationMinutes: 60, interviewerIds: [1, 2], location: "Head office", tenantId: T });
    expect(tables.invite[0]).toMatchObject({ status: "BOOKED", interviewId: 500 });
    expect(mails.map((m) => m.to[0])).toEqual(["zain@example.test", "sara@example.test", "ali@example.test"]);
    expect(mails[0].subject).toMatch(/^Interview confirmed/);
    await expect(svc.bookInvite({ credential: token, start, now: NOW })).rejects.toMatchObject({ code: "HR-INVITE-BOOKED" });
  });

  test("only an offered, still-free time can be booked; a failed booking reopens the invitation", async () => {
    const token = await send();
    await expect(svc.bookInvite({ credential: token, start: at("2026-12-17", "12:00").toISOString(), now: NOW })).rejects.toMatchObject({ status: 400 });
    await asHr(() => svc.cancelInvite({ tenantId: T, inviteId: tables.invite[0].id })); // release its held slots
    const failing = await send(99);
    await expect(svc.bookInvite({ credential: failing, start: at("2026-12-17", "11:00").toISOString(), now: NOW })).rejects.toMatchObject({ status: 500 });
    expect(tables.invite.find((i) => i.applicationId === 99)).toMatchObject({ status: "SENT", bookedStart: null });
  });

  test("an expired or cancelled invitation can't be booked", async () => {
    const token = await send();
    await asHr(() => svc.cancelInvite({ tenantId: T, inviteId: tables.invite[0].id }));
    await expect(svc.bookInvite({ credential: token, start: at("2026-12-17", "11:00").toISOString(), now: NOW })).rejects.toMatchObject({ status: 410 });
    const later = await send();
    const v = await svc.openInvite({ credential: later, now: new Date("2026-12-30T00:00:00Z") });
    expect(v.status).toBe("EXPIRED");
  });
});
