import * as svc from "../services/offer.service.js";
import { respondServerError, respondPreconditionAware } from '../utils/httpError.js';

// The verified tenant comes from the runner-built req.user. Without it the
// service's scopedWhere/scopedData fall back to unscoped legacy behaviour and
// approval lookups (tenantId_kind_sourceRef) fail, so every offer action passes it.
const tenantOf = (req) => req.user?.tenantId;
// Offer.createdById is the OFFER approval initiator (an Employee id), never an RBAC user id.
const actorOf = (req) => req.user?.employeeId ?? (Number(req.headers["x-employee-id"]) || null);
const statusOf = (e) => (Number(e?.status || e?.statusCode) >= 400 ? Number(e.status || e.statusCode) : 400);

export const createOffer = async (req, res) => {
    try {
        const result = await svc.createOffer({ ...req.body, createdById: actorOf(req), tenantId: tenantOf(req) });
        res.status(201).json({ success: true, message: "Success", data: result });
    } catch (e) { res.status(statusOf(e)).json({ success: false, message: e.message }); }
};

export const getOffer = async (req, res) => {
    try {
        const result = await svc.getOffer(req.params.id, tenantOf(req));
        if (!result) return res.status(404).json({ success: false, message: "Not found" });
        res.status(200).json({ success: true, message: "Success", data: result });
    } catch (e) { res.status(statusOf(e)).json({ success: false, message: e.message }); }
};

export const listOffers = async (req, res) => {
    try {
        const { page, limit } = req.query;
        const result = await svc.listOffers({ page: Number(page) || 1, limit: Number(limit) || 20, tenantId: tenantOf(req) });
        res.status(200).json({ success: true, message: "Success", data: result });
    } catch (e) { respondServerError(req, res, e); }
};

export const sendOffer = async (req, res) => {
    try {
        const result = await svc.sendOffer(req.params.id, tenantOf(req), { actorId: actorOf(req) });
        res.status(200).json({ success: true, message: "Success", data: result });
    } catch (e) { res.status(statusOf(e)).json({ success: false, message: e.message }); }
};

export const respondOffer = async (req, res) => {
    try {
        const { accepted } = req.body;
        const result = await svc.respondOffer(req.params.id, accepted, tenantOf(req), req.body.employeeCategory, { actorId: actorOf(req) });
        res.status(200).json({ success: true, message: "Success", data: result });
    } catch (e) { res.status(statusOf(e)).json({ success: false, message: e.message }); }
};

export const uploadOfferLetter = async (req, res) => {
    try {
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }
        const result = await svc.uploadOfferLetter(req.params.id, req.files[0], tenantOf(req));
        res.status(200).json({ success: true, message: "Success", data: result });
    } catch (e) { res.status(statusOf(e)).json({ success: false, message: e.message }); }
};

export const updateOffer = async (req, res) => {
    try {
        const { id } = req.params;
        const result = await svc.updateOffer(id, req.body, tenantOf(req), { actorId: actorOf(req) });
        res.status(200).json({ success: true, message: "Success", data: result });
    } catch (e) {
        // API-2 — surface a stale-write as 412 (HR-4120) with currentVersion.
        if (respondPreconditionAware(res, e)) return;
        res.status(statusOf(e)).json({ success: false, message: e.message });
    }
};
