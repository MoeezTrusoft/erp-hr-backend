-- HR-REC-JD — saved job description templates (the company JD template) HR
-- creates, views, edits and deletes, and reuses when creating requisitions.
-- Additive only.

CREATE TABLE "JdTemplate" (
  "id" SERIAL NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "document" JSONB NOT NULL,
  "sourceMediaId" INTEGER,
  "sourceFileName" TEXT,
  "createdById" INTEGER,
  "updatedById" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "tenantId" UUID,
  CONSTRAINT "JdTemplate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "JdTemplate_tenantId_name_key" ON "JdTemplate"("tenantId", "name");
CREATE INDEX "JdTemplate_tenantId_idx" ON "JdTemplate"("tenantId");
