// src/services/jdTemplate.service.js
//
// HR-REC-JD — saved job description templates. Each holds the company JD
// template's fields (see jdDocument.js); HR creates them manually or from an
// uploaded document (parsed with DAM's OCR), and starts requisitions from them.

import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { mcpCtx } from "../mcp/context.js";
import { scopedData, scopedWhere } from "../lib/tenancy.js";
import { jdDocumentProblem, normaliseJdDocument } from "./jdDocument.js";
import { DEFAULT_WEIGHTS, normaliseWeights } from "./jdMatching.service.js";
import { cleanTestContent } from "./preInterviewTest.service.js";
import { Prisma } from "@prisma/client";

// The template's pre-interview test, checked like a draft test; null removes it.
const cleanKioskTest = (test) => (test ? cleanTestContent(test) : Prisma.DbNull);

// The weights a template carries; an unreadable stored value falls back to the default.
const weightsOf = (row) => {
  try {
    return row?.scoreWeights ? normaliseWeights(row.scoreWeights) : { ...DEFAULT_WEIGHTS };
  } catch {
    return { ...DEFAULT_WEIGHTS };
  }
};

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

const currentUserId = () => {
  const id = mcpCtx.getStore()?.user?.userId;
  return id != null && Number.isInteger(Number(id)) ? Number(id) : null;
};

function cleanName(name) {
  const value = String(name ?? "").trim().replace(/\s+/g, " ");
  if (value.length < 2) throw fail("Give the template a name (at least 2 characters)", 400);
  if (value.length > 120) throw fail("Keep the template name under 120 characters", 400);
  return value;
}

const cleanDescription = (value) => {
  const s = String(value ?? "").trim();
  if (s.length > 500) throw fail("Keep the description under 500 characters", 400);
  return s || null;
};

function cleanDocument(document) {
  const doc = normaliseJdDocument(document || {});
  const problem = jdDocumentProblem(doc);
  if (problem) throw fail(problem, 400);
  return doc;
}

async function findTemplate(tenantId, id) {
  const row = await prisma.jdTemplate.findFirst({ where: scopedWhere(tenantId, { id: Number(id) }) });
  if (!row) throw fail("Template not found", 404);
  return row;
}

async function assertNameFree(tenantId, name, exceptId) {
  const clash = await prisma.jdTemplate.findFirst({
    where: scopedWhere(tenantId, {
      name: { equals: name, mode: "insensitive" },
      ...(exceptId ? { NOT: { id: Number(exceptId) } } : {}),
    }),
    select: { id: true },
  });
  if (clash) throw fail(`A template named "${name}" already exists`, 409);
}

/** The list row: enough to scan the table without opening each template. */
function summary(row) {
  const doc = normaliseJdDocument(row.document || {});
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    overview: doc.overview ? doc.overview.slice(0, 220) : null,
    skills: doc.technicalSkills.map((r) => r.skill),
    minYears: doc.qualifications.minYears,
    maxYears: doc.qualifications.maxYears,
    educationLevel: doc.qualifications.educationLevel,
    employmentType: doc.details.employmentType,
    experienceLevel: doc.details.experienceLevel,
    location: doc.details.location,
    sourceFileName: row.sourceFileName,
    weights: weightsOf(row),
    testQuestionCount: Array.isArray(row.kioskTest?.questions) ? row.kioskTest.questions.length : 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const full = (row) => ({
  ...summary(row),
  document: normaliseJdDocument(row.document || {}),
  kioskTest: row.kioskTest ?? null,
  sourceMediaId: row.sourceMediaId,
  createdById: row.createdById,
  updatedById: row.updatedById,
});

export async function listTemplates({ tenantId, search }) {
  const term = String(search ?? "").trim();
  const rows = await prisma.jdTemplate.findMany({
    where: scopedWhere(
      tenantId,
      term
        ? {
            OR: [
              { name: { contains: term, mode: "insensitive" } },
              { description: { contains: term, mode: "insensitive" } },
            ],
          }
        : {},
    ),
    orderBy: { updatedAt: "desc" },
    take: 500,
  });
  return { items: rows.map(summary), total: rows.length };
}

export async function getTemplate({ tenantId, id }) {
  return full(await findTemplate(tenantId, id));
}

export async function createTemplate({ tenantId, name, description, document, source, weights, kioskTest }) {
  if (!tenantId) throw fail("Your company could not be identified", 400);
  const cleanedName = cleanName(name);
  await assertNameFree(tenantId, cleanedName);
  const row = await prisma.jdTemplate.create({
    data: scopedData(tenantId, {
      name: cleanedName,
      description: cleanDescription(description),
      document: cleanDocument(document),
      scoreWeights: normaliseWeights(weights ?? DEFAULT_WEIGHTS),
      kioskTest: cleanKioskTest(kioskTest),
      sourceMediaId: source?.mediaId != null ? Number(source.mediaId) : null,
      sourceFileName: source?.fileName ? String(source.fileName).slice(0, 255) : null,
      createdById: currentUserId(),
      updatedById: currentUserId(),
    }),
  });
  logger.info({ templateId: row.id }, "jd: template created");
  return full(row);
}

export async function updateTemplate({ tenantId, id, name, description, document, source, weights, kioskTest }) {
  const existing = await findTemplate(tenantId, id);
  const data = { updatedById: currentUserId() };
  if (name !== undefined) {
    data.name = cleanName(name);
    if (data.name.toLowerCase() !== existing.name.toLowerCase()) await assertNameFree(tenantId, data.name, existing.id);
  }
  if (description !== undefined) data.description = cleanDescription(description);
  if (document !== undefined) data.document = cleanDocument(document);
  if (weights !== undefined) data.scoreWeights = normaliseWeights(weights ?? DEFAULT_WEIGHTS);
  if (kioskTest !== undefined) data.kioskTest = cleanKioskTest(kioskTest);
  if (source !== undefined) {
    data.sourceMediaId = source?.mediaId != null ? Number(source.mediaId) : null;
    data.sourceFileName = source?.fileName ? String(source.fileName).slice(0, 255) : null;
  }
  const row = await prisma.jdTemplate.update({ where: { id: existing.id }, data });
  return full(row);
}

export async function deleteTemplate({ tenantId, id }) {
  const existing = await findTemplate(tenantId, id);
  await prisma.jdTemplate.delete({ where: { id: existing.id } });
  logger.info({ templateId: existing.id }, "jd: template deleted");
  return { id: existing.id, deleted: true };
}
