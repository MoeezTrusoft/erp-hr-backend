import prisma from "../config/prisma.js";
import { scopedWhere, scopedData } from "../lib/tenancy.js";
import { upsertInterviewScorecard } from "./interview-scorecard.service.js";
import { tenantTransaction } from "../lib/rlsTenant.js"; // GUC-in-tx so the atomic interview+stage write passes FORCE-RLS
import { mcpCtx } from "../mcp/context.js";
import { assertInterviewGate } from "./preInterviewTest.service.js";

// C.2 — verified tenant (T-P2.1) threaded in as a `tenantId` field on the args
// object / trailing param; folded into reads and stamped on creates, fail-closed
// so tenant B can never read/mutate tenant A's interviews/scorecards.

export const scheduleInterview = async ({ applicationId, type, interviewType, scheduledAt, durationMinutes, location, interviewerIds, notes, tenantId }) => {
    // Scheduling an interview also advances the linked application's pipeline
    // stage to "interview" (parity with hr_application_update_stage), so the
    // recruitment board stays coherent without a separate manual move. The two
    // writes are atomic (one tx) and tenant-scoped. The stage move is guarded so
    // it never REGRESSES an application already further along or closed
    // (offer/hired/rejected) — a follow-up interview must not undo an offer.
    const scheduledDate = new Date(scheduledAt);
    if (Number.isNaN(scheduledDate.getTime())) {
        throw new Error("scheduledAt must be a valid ISO 8601 datetime");
    }
    return tenantTransaction(prisma, async (tx) => {
        // HR-REC-KIOSK: an application moving into interview needs a cleared
        // pre-interview test when its requisition has one.
        if (applicationId != null) {
            await assertInterviewGate(tx, tenantId ?? mcpCtx.getStore()?.user?.tenantId, Number(applicationId));
        }
        const interview = await tx.interview.create({
            data: scopedData(tenantId, {
                applicationId: Number(applicationId),
                interviewType: interviewType || type || "PANEL",
                scheduledAt: scheduledDate,
                durationMinutes: durationMinutes || 60,
                location,
                notes,
                interviewers: interviewerIds?.length
                    ? { create: interviewerIds.map(id => ({ employeeId: Number(id), ...(tenantId === undefined ? {} : { tenantId: tenantId ?? null }) })) }
                    : undefined,
            }),
            include: {
                interviewers: {
                    include: {
                        employee: {
                            select: { id: true, employee_name: true, first_name: true, last_name: true, job_title: true, photo_url: true },
                        },
                    },
                },
            },
        });

        if (applicationId != null) {
            await tx.application.updateMany({
                where: scopedWhere(tenantId, {
                    id: Number(applicationId),
                    stage: { notIn: ["interview", "offer", "hired", "rejected"] },
                }),
                data: { stage: "interview" },
            });
        }

        return interview;
    });
};

export const listInterviews = async ({ applicationId, page = 1, limit = 20, tenantId }) => {
    const where = scopedWhere(tenantId, applicationId ? { applicationId: Number(applicationId) } : {});
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
        prisma.interview.findMany({
            where,
            skip,
            take: limit,
            orderBy: { scheduledAt: "asc" },
            include: {
                application: {
                    include: {
                        candidate: true,
                        jobRequisition: { include: { position: true } },
                    },
                },
                interviewers: {
                    include: {
                        employee: {
                            select: { id: true, employee_name: true, first_name: true, last_name: true, job_title: true, photo_url: true },
                        },
                    },
                },
                scorecards: true,
            },
        }),
        prisma.interview.count({ where }),
    ]);
    return { items, total, page, limit };
};

const interviewInclude = {
    application: {
        include: {
            candidate: true,
            jobRequisition: { include: { position: true } },
        },
    },
    interviewers: {
        include: {
            employee: {
                select: { id: true, employee_name: true, first_name: true, last_name: true, job_title: true, photo_url: true },
            },
        },
    },
    scorecards: true,
};

const normalizeInterviewUpdateData = (data = {}) => {
    const { feedback, decision, type, interviewType, reviewerId, ...rest } = data;
    const updateData = { ...rest };

    if (type || interviewType) {
        updateData.interviewType = interviewType || type;
    }

    if (decision) {
        updateData.notes = updateData.notes
            ? `${updateData.notes}\nDecision: ${decision}`
            : `Decision: ${decision}`;
    }

    return { updateData, feedback, reviewerId };
};

const averageRating = (ratings = {}) => {
    const values = Object.values(ratings).filter((value) => Number.isFinite(Number(value)));
    if (!values.length) return null;
    return values.reduce((sum, value) => sum + Number(value), 0) / values.length;
};

export const updateInterview = async (id, data = {}, tenantId) => {
    const interviewId = Number(id);
    const { updateData, feedback, reviewerId } = normalizeInterviewUpdateData(data);

    // Tenant-scoped pre-read so a cross-tenant id cannot be mutated (fail-closed).
    const existingInterview = await prisma.interview.findFirst({ where: scopedWhere(tenantId, { id: interviewId }) });
    if (!existingInterview) throw new Error("Interview not found");

    await prisma.interview.update({
        where: { id: interviewId },
        data: updateData,
    });

    if (feedback) {
        const { ratings = {}, decision, recommendation, comments, amendmentReason } = feedback;
        // HR-INTERVIEW-FEEDBACK-01 — a scorecard is attributable evidence, so it
        // must name a real reviewer. This used to fall back to employee id 1,
        // silently filing feedback under whoever that is whenever the caller's
        // token carried no employeeId. Fail loudly instead, like scoreInterview.
        const resolvedReviewerId = Number(reviewerId);
        if (!Number.isInteger(resolvedReviewerId) || resolvedReviewerId <= 0) {
            throw Object.assign(
                new Error("A reviewer (employee) id is required to submit interview feedback"),
                { status: 400 },
            );
        }
        const scorePayload = {
            scores: ratings,
            overallScore: averageRating(ratings),
            recommendation: recommendation || decision || null,
            notes: comments || null,
            submittedAt: new Date(),
        };

        // HR-INTERVIEW-FEEDBACK-01 — feedback must be re-submittable: one shared
        // create-or-update keyed on the real unique index, so an existing (or
        // legacy tenant-less) scorecard is updated instead of colliding on
        // insert with "Unique constraint failed".
        await upsertInterviewScorecard({
            interviewId,
            reviewerId: resolvedReviewerId,
            data: scorePayload,
            tenantId,
            // A submitted scorecard is locked (guide 9.4): changing it needs a
            // reason, which goes on its amendment log. An identical resubmit
            // stays a no-op.
            amendment: typeof amendmentReason === "string" && amendmentReason.trim()
                ? { reason: amendmentReason.trim().slice(0, 500), by: resolvedReviewerId }
                : null,
        });
    }

    return prisma.interview.findFirst({
        where: scopedWhere(tenantId, { id: interviewId }),
        include: interviewInclude,
    });
};

export const submitScorecard = async ({ interviewId, reviewerId, scores, overallScore, recommendation, notes, tenantId }) => {
    // HR-INTERVIEW-FEEDBACK-01 — was an unconditional create, so a reviewer
    // could never revise their own scorecard (P2002 on the second submit).
    const interview = await prisma.interview.findFirst({
        where: scopedWhere(tenantId, { id: Number(interviewId) }),
        select: { id: true },
    });
    if (!interview) throw Object.assign(new Error("Interview not found"), { status: 404 });

    return upsertInterviewScorecard({
        interviewId: Number(interviewId),
        reviewerId: Number(reviewerId),
        data: {
            scores: scores || {},
            overallScore: overallScore ? Number(overallScore) : null,
            recommendation,
            notes,
        },
        tenantId,
    });
};

export const getScorecards = async (interviewId, tenantId) => {
    return prisma.interviewScorecard.findMany({
        where: scopedWhere(tenantId, { interviewId: Number(interviewId) }),
        include: { reviewer: { select: { id: true, employee_name: true, first_name: true, last_name: true } } },
    });
};
