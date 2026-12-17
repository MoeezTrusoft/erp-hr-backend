import { consumeApproval } from './approval/adapters.js';
import { prepareEmployeeInsert } from "./employee-code.service.js";
import prisma from "../config/prisma.js";
import { tenantTransaction } from "../lib/rlsTenant.js"; // TEN-2: GUC-in-tx for FORCE-RLS writes
import { uploadFileToDAM } from "./dam.media.service.js";
import { scopedWhere, scopedData } from "../lib/tenancy.js";
import { normalizeExpectedVersion, preconditionFailedError } from "../lib/optimisticConcurrency.js";
import { enqueueHrDomainEvent } from "./hrDomainEvent.service.js";
import { auditTermsCreated } from "../lib/termsAudit.js";
import { offerSentEvent } from "./hrEvents.js";
import { checkReason, closeApplication } from "./screeningGuide.service.js";
import { enqueueEmployeeLifecycle, mapEmployeeToLifecycleInput } from "./employeeOutbox.service.js";

// C.2 — verified tenant (T-P2.1) threaded in as `tenantId` on the args / trailing
// param; folded into reads and stamped on creates. Offer mutations pre-read
// tenant-scoped so a cross-tenant id is never sent/responded/updated
// (fail-closed); offers carry compensation, so isolation is sensitive.

export const createOffer = async ({ applicationId, candidateId, jobRequisitionId, salary, currency, startDate, expiryDate, notes, createdById, tenantId }) => {
    // Offer.candidateId / jobRequisitionId / salary are NOT-NULL columns (salary is
    // a C4-encrypted String). Assert the required FKs/amount are present so we never
    // write NaN into an Int FK or null into a NOT-NULL column.
    const candidateFk = Number(candidateId);
    if (!Number.isFinite(candidateFk)) throw new Error("candidateId is required");
    const requisitionFk = Number(jobRequisitionId);
    if (!Number.isFinite(requisitionFk)) throw new Error("jobRequisitionId is required");
    if (salary == null || salary === "") throw new Error("baseSalary is required");

    // Validate FK existence to prevent Prisma FK constraint violations
    const [candidate, requisition] = await Promise.all([
        prisma.candidate.findUnique({ where: { id: candidateFk }, select: { id: true } }),
        prisma.jobRequisition.findUnique({ where: { id: requisitionFk }, select: { id: true } }),
    ]);
    if (!candidate) throw new Error(`Candidate #${candidateFk} not found`);
    if (!requisition) throw new Error(`Job requisition #${requisitionFk} not found`);

    return prisma.offer.create({
        data: scopedData(tenantId, {
            applicationId: applicationId ? Number(applicationId) : null,
            candidateId: candidateFk,
            jobRequisitionId: requisitionFk,
            salary: String(salary), // NOT-NULL String column (C4-encrypted at rest)
            currency: currency || "USD",
            startDate: startDate ? new Date(startDate) : null,
            expiryDate: expiryDate ? new Date(expiryDate) : null,
            notes,
            createdById: createdById ? Number(createdById) : null,
        }),
    });
};

export const getOffer = async (id, tenantId) => {
    return prisma.offer.findFirst({
        where: scopedWhere(tenantId, { id: Number(id) }),
        include: { candidate: true, jobRequisition: true },
    });
};

export const listOffers = async ({ page = 1, limit = 20, tenantId }) => {
    const skip = (page - 1) * limit;
    const where = scopedWhere(tenantId, {});
    const [items, total] = await Promise.all([
        prisma.offer.findMany({
            where,
            skip,
            take: limit,
            orderBy: { created_at: "desc" },
            include: { candidate: true, jobRequisition: { include: { position: true } }, application: true },
        }),
        prisma.offer.count({ where }),
    ]);
    return { items, total, page, limit };
};

// Tenant-scoped pre-read guard reused by every offer mutation (fail-closed).
const assertOfferInTenant = async (id, tenantId) => {
    const existing = await prisma.offer.findFirst({ where: scopedWhere(tenantId, { id: Number(id) }) });
    if (!existing) throw new Error("Offer not found");
    return existing;
};

export const sendOffer = async (id, tenantId, ctx = {}) => {
    const existing = await assertOfferInTenant(id, tenantId);
    // M1-HR: the SENT flip + hr.recruitment.offer_sent.v1 outbox event are
    // atomic (outbox-on-write, validate-before-write). Ids-only, tenant-scoped.
    return tenantTransaction(prisma, async (tx) => {
        await consumeApproval(tx, tenantId, "OFFER", String(id));
        const row = await tx.offer.update({ where: { id: Number(id) }, data: { status: "SENT", sentAt: new Date() } });
        const event = offerSentEvent(
            { id: row.id, candidateId: row.candidateId, tenantId: row.tenantId ?? existing.tenantId ?? tenantId },
            ctx
        );
        if (event) await enqueueHrDomainEvent(tx, event);
        return row;
    });
};

// The recruitment screens keep employment type, pay frequency, etc. as JSON in Offer.notes;
// hr_offer_create_full uses the terms / compensation columns. Notes may also be plain text.
const offerExtras = (offer) => {
    try {
        const parsed = JSON.parse(offer.notes);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
};

// EmploymentTerms.baseSalary is always a MONTHLY amount (payroll derives the other periods from it),
// but an offer can quote a yearly, weekly or two-weekly salary. Never guess: an unknown unit is refused.
export const monthlyOfferSalary = (salary, frequency) => {
    const amount = Number(salary);
    if (!Number.isFinite(amount) || amount <= 0) throw Object.assign(new Error("This offer has no valid base salary"), { status: 422 });
    const unit = String(frequency || "monthly").toLowerCase().replace(/[^a-z]/g, "");
    const perYear = { monthly: 12, permonth: 12, month: 12, annually: 1, annual: 1, yearly: 1, peryear: 1, weekly: 52, perweek: 52, biweekly: 26, fortnightly: 26 }[unit];
    if (!perYear) {
        throw Object.assign(
            new Error(`The offer's salary frequency "${frequency}" is not recognised, so the monthly salary cannot be worked out. Add this employee from the Employee Directory instead.`),
            { status: 422 }
        );
    }
    return Number(((amount * perYear) / 12).toFixed(4));
};

export const respondOffer = async (id, accepted, tenantId, employeeCategory, ctx = {}) => {
  if (accepted && !employeeCategory) throw Object.assign(new Error("Choose the employee category (Management, Employee or Internee) to accept this offer"), { status: 422 });
  // HR-REC-GUIDE B6: a declined offer closes the application with R9, and R9 records why.
  const declineReason = accepted ? null : checkReason("R9", ctx.declineReason).note;
  return tenantTransaction(prisma, async (tx) => {
    if(!tenantId)throw Object.assign(new Error('Verified company is required'),{status:403});
    await tx.$queryRaw`SELECT id FROM "offers" WHERE id=${Number(id)} AND "tenantId"=${tenantId}::uuid FOR UPDATE`;
    const prior=await tx.offer.findFirst({where:{id:Number(id),tenantId}});
    if(!prior)throw Object.assign(new Error('Offer not found'),{status:404});
    if(prior.status===(accepted?'ACCEPTED':'DECLINED'))return prior;
    if(['ACCEPTED','DECLINED'].includes(prior.status))throw Object.assign(new Error('Offer was already decided'),{status:409});
    // Only a sent offer has been through approval, so only a sent offer can create an employee.
    if(prior.status!=='SENT')throw Object.assign(new Error('Only a sent offer can be accepted or declined'),{status:409});

    const updated = await tx.offer.update({
        where: { id: Number(id) },
        data: { status: accepted ? "ACCEPTED" : "DECLINED", respondedAt: new Date(), version: { increment: 1 } },
    });
    if (!accepted && prior.applicationId) {
        await closeApplication({ tenantId, applicationId: prior.applicationId, code: "R9", note: declineReason, actorId: ctx.actorId, db: tx });
    }

    // AUTO-PROVISION: When offer is accepted, create Employee + EmploymentTerms + PayrollAssignment
    if (accepted) {
        const offer = await tx.offer.findFirst({
            where: { id: Number(id), tenantId },
            include: { candidate: true, jobRequisition: { select: { title: true } } },
        });
        const { candidate } = offer;
        const extras = offerExtras(offer);
        const salary = monthlyOfferSalary(offer.salary, offer.compensation?.salaryFrequency || extras.salaryFrequency);
        const startDate = offer.startDate || new Date();

        // 1) Create Employee from Candidate data
        const employee = await tx.employee.create({
            data: await prepareEmployeeInsert(tx, {
                first_name: candidate.firstName,
                last_name: candidate.lastName || '',
                employee_name: [candidate.firstName, candidate.lastName].filter(Boolean).join(' '),
                email: candidate.email,
                personal_contact: candidate.phone || null,
                hire_date: startDate,
                employee_type: offer.employmentType || extras.employmentType || 'Full Time',
                // "Active", as the employee form writes it: directory, shift and payroll filters match it exactly.
                employement_status: 'Active',
                status: 'Active',
                job_title: offer.terms?.jobTitle || offer.jobRequisition?.title || null,
                createdById: offer.createdById || null,
            }, { tenantId, category: employeeCategory }),
        });
        // Same transaction as the hire, like the employee form: other services learn about hires from this event.
        await enqueueEmployeeLifecycle(tx, {
            ...mapEmployeeToLifecycleInput(employee, 'hired'),
            aggregateId: employee.id,
            actorId: ctx.actorId,
            correlationId: ctx.correlationId,
        });

        // 2) Create EmploymentTerms from Offer salary
        const employmentTerm = await tx.employmentTerms.create({
            data: {
                tenantId,
                employeeId: employee.id,
                baseSalary: String(salary),
                currency: offer.currency || 'USD',
                payFrequency: 'MONTHLY',
                effectiveFrom: startDate,
            },
        });
        await auditTermsCreated(tx, { tenantId, created: employmentTerm, salary: String(salary) });

        // 3) Resolve or create BASE_SALARY earning type
        const earningType = await tx.payrollEarningType.upsert({
            where: { tenantId_code: { tenantId, code: 'BASE_SALARY' } },
            create: { tenantId, code: 'BASE_SALARY', name: 'Base Salary' },
            update: {},
        });

        // 4) Create PayrollAssignment for base salary
        await tx.payrollAssignment.create({
            data: {
                tenantId,
                employeeId: employee.id,
                earningTypeId: earningType.id,
                amount: salary,
                effectiveFrom: startDate,
                isActive: true,
            },
        });
    }

    return updated;
  }, { tenantId });
};

export const uploadOfferLetter = async (id, file, tenantId) => {
    await assertOfferInTenant(id, tenantId);
    const uploaded = await uploadFileToDAM(file, "document");
    if (!uploaded || !uploaded[0]) throw new Error("DAM upload failed");
    return prisma.offer.update({
        where: { id: Number(id) },
        data: { offerLetterMediaId: uploaded[0].id },
    });
};

// Status changes an update may make. SENT is reached only through sendOffer, which consumes
// the approved OFFER request; a SENT offer can only record the candidate's response, and
// ACCEPTED / DECLINED go through respondOffer so an accepted offer always creates the employee.
const OFFER_STATUS_MOVES = {
    DRAFT: ["DRAFT", "WITHDRAWN"],
    SENT: ["SENT", "ACCEPTED", "DECLINED", "EXPIRED", "WITHDRAWN"],
};
const conflict = (message) => Object.assign(new Error(message), { status: 409 });

export const updateOffer = async (id, { applicationId, candidateId, jobRequisitionId, salary, currency, startDate, expiryDate, notes, status, expectedVersion, employeeCategory, declineReason }, tenantId, ctx = {}) => {
    const existing = await assertOfferInTenant(id, tenantId);
    const current = String(existing.status || "DRAFT").toUpperCase();
    const next = status === undefined ? undefined : String(status).toUpperCase();
    const editsTerms = [applicationId, candidateId, jobRequisitionId, salary, currency, startDate, expiryDate, notes]
        .some((v) => v !== undefined);
    if (editsTerms && current !== "DRAFT") {
        throw conflict(`This offer is ${current.toLowerCase()}; only draft offers can be edited.`);
    }
    if (next !== undefined && !(OFFER_STATUS_MOVES[current] || [current]).includes(next)) {
        throw conflict(
            next === "SENT"
                ? "Offers are sent with Send Offer once their approval is complete."
                : `A ${current.toLowerCase()} offer cannot be marked ${next.toLowerCase()}.`
        );
    }
    // API-2 — optimistic-concurrency guard (opt-in). Absent ⇒ no reject.
    const expected = normalizeExpectedVersion(expectedVersion);
    if (["ACCEPTED", "DECLINED"].includes(next) && next !== current) {
        if (expected != null && expected !== existing.version) throw preconditionFailedError(existing.version);
        return respondOffer(id, next === "ACCEPTED", tenantId, employeeCategory, { ...ctx, declineReason });
    }
    const data = {};
    if (applicationId !== undefined) data.applicationId = applicationId ? Number(applicationId) : null;
    // candidateId / jobRequisitionId are NOT-NULL FKs: only overwrite when a truthy
    // value is supplied so a partial update (or an explicit null) never clobbers
    // them to 0/NaN.
    if (candidateId) data.candidateId = Number(candidateId);
    if (jobRequisitionId) data.jobRequisitionId = Number(jobRequisitionId);
    if (salary !== undefined && salary != null && salary !== "") data.salary = String(salary); // NOT-NULL C4-encrypted String column
    if (currency !== undefined) data.currency = currency || "USD";
    if (startDate !== undefined) data.startDate = startDate ? new Date(startDate) : null;
    if (expiryDate !== undefined) data.expiryDate = expiryDate ? new Date(expiryDate) : null;
    if (notes !== undefined) data.notes = notes;
    if (next !== undefined) data.status = next;

    // API-2 — atomic compare-and-set + version bump, still tenant-scoped.
    const versionWhere = expected == null ? {} : { version: expected };
    const { count } = await prisma.offer.updateMany({
        where: scopedWhere(tenantId, { id: Number(id), ...versionWhere }),
        data: { ...data, version: { increment: 1 } },
    });
    if (count === 0 && expected != null) {
        const fresh = await prisma.offer.findFirst({
            where: scopedWhere(tenantId, { id: Number(id) }),
            select: { version: true },
        });
        throw preconditionFailedError(fresh?.version);
    }
    return prisma.offer.findFirst({ where: scopedWhere(tenantId, { id: Number(id) }) });
};
