-- HR-REC-JD — detailed JD on a requisition and CV-vs-JD match scores on applications.
-- HR attaches the JD document (a DAM asset); AI extracts education / experience / skills
-- criteria that HR reviews (jdCriteriaStatus EXTRACTED → CONFIRMED) and weights per
-- requisition. Each application's CV is scored against them (matchScore 0-100 plus a
-- per-section breakdown) and candidates are ranked by score. Additive only.

ALTER TABLE "JobRequisition"
  ADD COLUMN "jdMediaId" integer,
  ADD COLUMN "jdFileName" text,
  ADD COLUMN "jdText" text,
  ADD COLUMN "jdCriteria" jsonb,
  ADD COLUMN "jdCriteriaStatus" text,
  ADD COLUMN "jdCriteriaUpdatedAt" timestamp(3),
  ADD COLUMN "scoreWeights" jsonb,
  ADD CONSTRAINT job_requisition_jd_criteria_status CHECK ("jdCriteriaStatus" IS NULL OR "jdCriteriaStatus" IN ('EXTRACTED','CONFIRMED'));

ALTER TABLE "Application"
  ADD COLUMN "source" text,
  ADD COLUMN "matchStatus" text,
  ADD COLUMN "matchScore" integer,
  ADD COLUMN "matchBreakdown" jsonb,
  ADD COLUMN "matchError" text,
  ADD COLUMN "scoredAt" timestamp(3),
  ADD CONSTRAINT application_match_status CHECK ("matchStatus" IS NULL OR "matchStatus" IN ('PENDING','SCORED','FAILED')),
  ADD CONSTRAINT application_match_score_range CHECK ("matchScore" IS NULL OR "matchScore" BETWEEN 0 AND 100);

CREATE INDEX "Application_jobRequisitionId_matchScore_idx" ON "Application"("jobRequisitionId", "matchScore");
