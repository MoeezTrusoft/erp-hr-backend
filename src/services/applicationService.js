// src/services/applicationService.js
import prisma from "../config/prisma.js";
import { logAction } from "../utils/logs.js";
import { mcpCtx } from "../mcp/context.js";
import { assertInterviewGate } from "./preInterviewTest.service.js";
import { closeApplication } from "./screeningGuide.service.js";
import { assertCvScreenedForMove } from "./screeningForms.service.js";
/**
 * Create an application: candidate → jobRequisition
 */
export const createApplication = async ({
    candidateId,
    jobRequisitionId,
    stage = "applied",
    status = "open",
    tenantId,
    createdById,
}) => {
    const create = await prisma.application.create({
        data: {
            // candidateId / jobRequisitionId are NOT-NULL Int FKs — coerce (arrive as
            // numeric strings from the MCP boundary) to align with sibling services.
            candidateId: Number(candidateId),
            jobRequisitionId: Number(jobRequisitionId),
            stage,
            status,
            tenantId: tenantId ?? null,
            // Guard against NaN: Number(undefined) ?? null === NaN. Only write a
            // finite creator id, else null (createdById is nullable).
            createdById: Number.isFinite(Number(createdById)) ? Number(createdById) : null,
        },
        include: {
            candidate: true,
            jobRequisition: true,
        },
    });
    await logAction({
        employeeId: createdById ?? null,
        type: "CREATE",
        module: "Application",
        result: "SUCCESS",
            notes: `Application "${create.id}" created successfully for candidate "${candidateId}" on job "${jobRequisitionId}".`,
    tenantId: typeof tenantId !== "undefined" ? tenantId : null,
  });


    return create;
};

/**
 * Update stage of an application
 */
export const updateApplicationStage = async ({ id, tenantId, stage, updatedById, reasonCode, reasonNote }) => {
    // The Kanban board groups by the lowercase PIPELINE_STAGES enum and SKIPS
    // unknown-cased stages, so normalize here — callers may send "SCREENING".
    const normalizedStage = String(stage).toLowerCase();
    // HR-REC-GUIDE B6: a rejection always carries a reason code (Form F12).
    if (normalizedStage === "rejected") {
        const closed = await closeApplication({
            tenantId: tenantId ?? null, applicationId: Number(id), code: reasonCode, note: reasonNote, actorId: updatedById,
        });
        return { success: true, id, stage: "rejected", count: 1, reason: { code: closed.reasonCode, note: closed.reasonNote } };
    }
    // HR-REC-GUIDE B7/B8: a new application moves on only after its CV screening (F3).
    if (normalizedStage !== "applied") await assertCvScreenedForMove({ tenantId: tenantId ?? mcpCtx.getStore()?.user?.tenantId ?? null, applicationId: Number(id) });
    // HR-REC-KIOSK: moving into interview needs a cleared pre-interview test
    // when the requisition has one.
    if (normalizedStage === "interview") {
        await assertInterviewGate(prisma, tenantId ?? mcpCtx.getStore()?.user?.tenantId, Number(id));
    }
    const update = await prisma.application.updateMany({
        where: { id, tenantId: tenantId ?? null },
        data: { stage: normalizedStage },
    });

    if (!update.count) {
        throw new Error(`Application "${id}" not found`);
    }

    await logAction({
        employeeId: Number(updatedById) || null,
        type: "UPDATE",
        module: "Application",
        result: "SUCCESS",
        notes: `Application "${id}" stage updated to "${normalizedStage}".`,
    tenantId: typeof tenantId !== "undefined" ? tenantId : null,
  });
    return { success: true, id, stage: normalizedStage, count: update.count };
};

/**
 * Update status (open/closed/hired/rejected)
 */
export const updateApplicationStatus = async ({ id, tenantId, status, updatedById, reasonCode, reasonNote }) => {
    // HR-REC-GUIDE B6: closing or rejecting goes through the reason code.
    if (["closed", "rejected"].includes(String(status).toLowerCase())) {
        const closed = await closeApplication({
            tenantId: tenantId ?? null, applicationId: Number(id), code: reasonCode, note: reasonNote, actorId: updatedById,
        });
        return { success: true, id, status: "closed", count: 1, reason: { code: closed.reasonCode, note: closed.reasonNote } };
    }
    const updateStatus = await prisma.application.updateMany({
        where: { id, tenantId: tenantId ?? null },
        data: { status },
    });

    if (!updateStatus.count) {
        throw new Error(`Application "${id}" not found`);
    }

    await logAction({
        employeeId: Number(updatedById) || null,
        type: "UPDATE",
        module: "Application",
        result: "SUCCESS",
        notes: `Application "${id}" status updated to "${status}".`,
    tenantId: typeof tenantId !== "undefined" ? tenantId : null,
  });
    return { success: true, id, status, count: updateStatus.count };
};

/**
 * List applications with filters
 */
export const listApplications = async ({
    tenantId,
    jobRequisitionId,
    candidateId,
    stage,
    status,
    page = 1,
    limit = 20,
}) => {
    const skip = (page - 1) * limit;

    const where = {
        tenantId: tenantId ?? null,
        ...(jobRequisitionId ? { jobRequisitionId } : {}),
        ...(candidateId ? { candidateId } : {}),
        ...(stage ? { stage } : {}),
        ...(status ? { status } : {}),
    };

    const [items, total] = await Promise.all([
        prisma.application.findMany({
            where,
            include: {
                candidate: true,
                jobRequisition: true,
            },
            orderBy: { appliedAt: "desc" },
            skip,
            take: limit,
        }),
        prisma.application.count({ where }),
    ]);

    // Resolve each application's requisition department (BusinessUnit) name so the
    // Create Offer form can auto-fill Department from the chosen candidate. There
    // is no JobRequisition→BusinessUnit relation, so batch-resolve by id.
    const departmentIds = [
        ...new Set(items.map((item) => item.jobRequisition?.departmentId).filter((id) => id != null)),
    ];
    if (departmentIds.length) {
        const units = await prisma.businessUnit.findMany({
            where: { id: { in: departmentIds } },
            select: { id: true, name: true },
        });
        const nameById = new Map(units.map((unit) => [unit.id, unit.name]));
        for (const item of items) {
            if (item.jobRequisition?.departmentId != null) {
                item.jobRequisition.departmentName = nameById.get(item.jobRequisition.departmentId) ?? null;
            }
        }
    }

    return { items, total, page, limit };
};
