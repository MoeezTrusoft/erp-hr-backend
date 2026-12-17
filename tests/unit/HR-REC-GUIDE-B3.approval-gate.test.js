// HR-REC-GUIDE B3: a requisition goes for approval (raiser, line manager, HR,
// Management) only with a complete role scorecard (Form F1), and the scorecard
// cannot change while the approvers are looking at it.
import { jest } from "@jest/globals";

const requisitions = new Map();
const db = {
  jobRequisition: {
    findFirst: jest.fn(async ({ where }) => requisitions.get(Number(where.id)) ?? null),
    update: jest.fn(async ({ where, data }) => Object.assign(requisitions.get(Number(where.id)), data)),
  },
};
jest.unstable_mockModule("../../src/lib/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../src/utils/logs.js", () => ({ logAction: jest.fn(async () => null) }));

const { onSubmit } = await import("../../src/services/approval/adapters.js");
const { saveRoleScorecard } = await import("../../src/services/screeningGuide.service.js");

const T = "11111111-1111-4111-8111-111111111111";
const F1 = {
  mustHaves: [{ text: "Has built Node.js APIs", howChecked: "CV, then the technical round", round: "Technical" }],
  roleType: "TECH_CREATIVE",
  terms: { employeeCategory: "EMPLOYEE", hoursAndDays: "6 pm to 3 am, Monday to Friday", location: "Karachi", payMin: 150000, payMax: 220000 },
  roleQuestion: "Tell us about a bug you fixed in a live system.",
};
const submit = (row) => {
  const tx = { jobRequisition: { update: jest.fn(async () => row) } };
  return onSubmit(tx, { tenantId: T }, "REQUISITION", { row, definition: { model: "jobRequisition" } }).then(() => tx);
};

describe("sending a requisition for approval", () => {
  test("is refused without a role scorecard, naming what is missing", async () => {
    await expect(submit({ id: 1, roleScorecard: null })).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/Form F1/) });
    await expect(submit({ id: 1, roleScorecard: { ...F1, roleQuestion: null } })).rejects.toThrow(/role question/);
  });

  test("goes through with a complete scorecard", async () => {
    const tx = await submit({ id: 1, roleScorecard: F1 });
    expect(tx.jobRequisition.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { status: "PENDING_APPROVAL" } });
  });
});

describe("changing the scorecard", () => {
  test("is refused while the requisition waits for approval", async () => {
    requisitions.set(7, { id: 7, tenantId: T, status: "PENDING_APPROVAL", roleScorecard: F1 });
    await expect(saveRoleScorecard({ tenantId: T, requisitionId: 7, scorecard: F1 })).rejects.toThrow(/waiting for approval/);
  });

  test("is allowed on a draft", async () => {
    requisitions.set(8, { id: 8, tenantId: T, status: "DRAFT", roleScorecard: null });
    const view = await saveRoleScorecard({ tenantId: T, requisitionId: 8, scorecard: F1 });
    expect(view.gaps).toEqual([]);
  });
});
