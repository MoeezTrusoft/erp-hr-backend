import { runController } from "./_runner.js";
import { withActorEmployee } from "./actorEmployee.js";
import {
  createRequisitionController,
  getRequisitionsController,
  approveRequisitionController,
  postRequisitionController,
  deletRequisitionsController,
  updateRequisitionController,
} from "../../controllers/requisition.controller.js";
import { createCandidate, updateCandidate, listCandidates } from "../../controllers/candidateController.js";
import { createApplication, listApplications, updateStage, updateStatus } from "../../controllers/applicationController.js";
import { listTags } from "../../controllers/tagController.js";
import { listPools, addToPool, removeFromPool } from "../../controllers/talentPool.controller.js";
import { scheduleInterview, listInterviews, updateInterview } from "../../controllers/interview.controller.js";
import { createOffer, updateOffer, listOffers, sendOffer } from "../../controllers/offer.controller.js";

export const mcpListRequisitions = (user) => runController(getRequisitionsController, { user });
export const mcpListCandidates = (user, query = {}) => runController(listCandidates, { user, query });
// These two resources take no page argument and the screens page in the browser, so they return the newest 500, not the REST default of 20.
export const mcpListApplications = (user) => runController(listApplications, { user, query: { limit: 500 } });
export const mcpListTalentPool = (user) => runController(listPools, { user });
export const mcpListRecruitmentTags = (user) => runController(listTags, { user });
export const mcpListInterviews = (user) => runController(listInterviews, { user });
export const mcpListOffers = (user) => runController(listOffers, { user, query: { limit: 500 } });

export const mcpCreateRequisition = (user, data) => runController(createRequisitionController, { user, body: data });
export const mcpUpdateRequisition = (user, id, data) => runController(updateRequisitionController, { user, params: { id: String(id) }, body: data });
export const mcpApproveRequisition = (user, id, data) => runController(approveRequisitionController, { user, params: { id: String(id) }, body: data });
export const mcpPostRequisition = (user, id, data) => runController(postRequisitionController, { user, params: { id: String(id) }, body: data });
export const mcpDeleteRequisition = (user, id) => runController(deletRequisitionsController, { user, params: { id: String(id) } });

export const mcpCreateCandidate = async (user, data) => runController(createCandidate, { user: await withActorEmployee(user), body: data });
export const mcpUpdateCandidate = async (user, id, data) => runController(updateCandidate, { user: await withActorEmployee(user), params: { id: String(id) }, body: data });

export const mcpCreateApplication = async (user, data) => runController(createApplication, { user: await withActorEmployee(user), body: data });
export const mcpUpdateApplicationStage = (user, id, data) => runController(updateStage, { user, params: { id: String(id) }, body: data });
export const mcpUpdateApplicationStatus = (user, id, data) => runController(updateStatus, { user, params: { id: String(id) }, body: data });

export const mcpCreateInterview = (user, data) => runController(scheduleInterview, { user, body: data });
export const mcpUpdateInterview = async (user, id, data) => {
  // The reviewer is the acting employee; resolve it from the linked user when the token has no employee claim.
  const actor = await withActorEmployee(user);
  return runController(updateInterview, { user: actor, params: { id: String(id) }, body: { ...data, reviewerId: data.reviewerId ?? actor.employeeId } });
};

export const mcpCreateOffer = async (user, data) => {
  const body = {
    ...data,
    salary: data.salary !== undefined ? data.salary : data.baseSalary,
    notes: data.notes !== undefined ? data.notes : data.benefits,
  };
  // Offer.createdById is the approval initiator (adapters OFFER), so it must be the acting employee.
  return runController(createOffer, { user: await withActorEmployee(user), body });
};
export const mcpUpdateOffer = async (user, id, data) => {
  const body = {
    ...data,
    salary: data.salary !== undefined ? data.salary : data.baseSalary,
    notes: data.notes !== undefined ? data.notes : data.benefits,
  };
  return runController(updateOffer, { user: await withActorEmployee(user), params: { id: String(id) }, body });
};
export const mcpSendOffer = async (user, id) => runController(sendOffer, { user: await withActorEmployee(user), params: { id: String(id) } });
export const mcpAddTalentPool = (user, data) => runController(addToPool, { user, body: data });
export const mcpRemoveTalentPool = (user, id) => runController(removeFromPool, { user, params: { id: String(id) } });
