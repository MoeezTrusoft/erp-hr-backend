// HR-OFFER-ACCEPT-01 — accepting an offer creates the employee, salary terms and payroll
// assignment, whichever door it comes through (hr_offer_update status=ACCEPTED or /respond).
import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const T = "11111111-1111-4111-8111-111111111111";
let offer;
let rawSql;
const created = (name) => db[name].create.mock.calls[0]?.[0].data;

const db = {
  $queryRaw: jest.fn(async (strings) => { rawSql = strings.join("?"); return []; }),
  offer: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  employee: { create: jest.fn() },
  employmentTerms: { create: jest.fn(), findFirst: jest.fn() },
  payrollAuditLog: { create: jest.fn() },
  payrollEarningType: { upsert: jest.fn() },
  payrollAssignment: { create: jest.fn() },
  outboxEvent: { create: jest.fn() },
};

jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/config/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/lib/rlsTenant.js", () => ({ tenantTransaction: async (_p, fn) => fn(db) }));
jest.unstable_mockModule("../../src/services/approval/adapters.js", () => ({ consumeApproval: jest.fn() }));
jest.unstable_mockModule("../../src/services/dam.media.service.js", () => ({ uploadFileToDAM: jest.fn() }));
jest.unstable_mockModule("../../src/services/employee-code.service.js", () => ({
  prepareEmployeeInsert: async (_tx, data, { tenantId, category }) => ({
    ...data, tenant_id: tenantId, employeeCategory: category, employee_code: "EMP-0001",
  }),
}));

const { updateOffer, respondOffer, monthlyOfferSalary } = await import("../../src/services/offer.service.js");

beforeEach(() => {
  jest.clearAllMocks();
  rawSql = "";
  offer = {
    id: 5, tenantId: T, status: "SENT", version: 2, salary: 1200000, currency: "PKR",
    startDate: new Date("2027-01-04"), createdById: 9,
    notes: JSON.stringify({ salaryFrequency: "annually", employmentType: "Contract" }),
    candidate: { firstName: "Ayesha", lastName: "Khan", email: "ayesha@example.test", phone: null },
    jobRequisition: { title: "QA Engineer" },
  };
  db.offer.findFirst.mockImplementation(async () => offer);
  db.offer.update.mockImplementation(async ({ data }) => {
    offer = { ...offer, status: data.status, respondedAt: data.respondedAt };
    return offer;
  });
  db.employee.create.mockImplementation(async ({ data }) => ({ id: 77, ...data }));
  db.employmentTerms.create.mockImplementation(async ({ data }) => ({ id: 88, ...data }));
  db.payrollEarningType.upsert.mockResolvedValue({ id: 3 });
});

describe("accepting an offer", () => {
  it("creates the employee, monthly salary terms, payroll assignment and the hired event", async () => {
    const result = await updateOffer(5, { status: "ACCEPTED", employeeCategory: "EMPLOYEE" }, T, { actorId: 9 });

    expect(result.status).toBe("ACCEPTED");
    expect(rawSql).toContain('FROM "offers"'); // the mapped table name; "Offer" does not exist
    expect(created("employee")).toMatchObject({
      tenant_id: T, employeeCategory: "EMPLOYEE", employee_name: "Ayesha Khan", email: "ayesha@example.test",
      job_title: "QA Engineer", employee_type: "Contract", status: "Active",
    });
    // 1,200,000 a year is 100,000 a month: EmploymentTerms.baseSalary is always monthly.
    expect(created("employmentTerms")).toMatchObject({ employeeId: 77, baseSalary: "100000", currency: "PKR", payFrequency: "MONTHLY" });
    expect(created("payrollAssignment")).toMatchObject({ employeeId: 77, earningTypeId: 3, amount: 100000 });
    expect(created("outboxEvent")).toMatchObject({ eventName: "hr.employee.lifecycle.v1", aggregateId: "77" });
  });

  it("needs an employee category, and changes nothing without one", async () => {
    await expect(updateOffer(5, { status: "ACCEPTED" }, T)).rejects.toMatchObject({ status: 422 });
    expect(db.offer.update).not.toHaveBeenCalled();
    expect(db.offer.updateMany).not.toHaveBeenCalled();
  });

  it("creates one employee when the acceptance is repeated", async () => {
    await respondOffer(5, true, T, "EMPLOYEE");
    await respondOffer(5, true, T, "EMPLOYEE");
    expect(db.employee.create).toHaveBeenCalledTimes(1);
  });

  it("refuses an offer that was never sent, because it has not been approved", async () => {
    offer.status = "DRAFT";
    await expect(respondOffer(5, true, T, "EMPLOYEE")).rejects.toMatchObject({ status: 409 });
    expect(db.employee.create).not.toHaveBeenCalled();
  });

  it("records a decline without creating an employee", async () => {
    const result = await updateOffer(5, { status: "DECLINED", declineReason: "Took a higher offer" }, T);
    expect(result.status).toBe("DECLINED");
    expect(db.employee.create).not.toHaveBeenCalled();
  });

  it("refuses a decline without the reason (R9 records why)", async () => {
    await expect(updateOffer(5, { status: "DECLINED" }, T)).rejects.toThrow(/why the offer was declined/);
  });

  it("refuses a stale version", async () => {
    await expect(updateOffer(5, { status: "ACCEPTED", employeeCategory: "EMPLOYEE", expectedVersion: 1 }, T))
      .rejects.toMatchObject({ status: 412 });
    expect(db.employee.create).not.toHaveBeenCalled();
  });
});

describe("monthlyOfferSalary", () => {
  it.each([
    [90000, undefined, 90000],
    [90000, "Monthly", 90000],
    [1200000, "annually", 100000],
    [12000, "weekly", 52000],
    [24000, "Bi-Weekly", 52000],
  ])("%s %s is %s a month", (salary, frequency, expected) => {
    expect(monthlyOfferSalary(salary, frequency)).toBe(expected);
  });

  it("refuses a frequency it does not know, and a missing salary", () => {
    expect(() => monthlyOfferSalary(500, "per project")).toThrow(/not recognised/);
    expect(() => monthlyOfferSalary(null, "monthly")).toThrow(/no valid base salary/);
  });
});
