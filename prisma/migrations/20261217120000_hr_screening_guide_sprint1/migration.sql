-- HR-REC-GUIDE Sprint 1 (B1-B6): the HR Screening and Interview Guide v1.1.
-- F1 role scorecard on the requisition; F2 answers, consent and AI opt-out,
-- knockout flags and the F12 reason code on the application.
ALTER TABLE "JobRequisition" ADD COLUMN IF NOT EXISTS "roleScorecard" JSONB;

ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "consent" JSONB;
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "aiOptOut" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "screeningFlags" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "closeReasonCode" TEXT;
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "closeReasonNote" TEXT;
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "closedById" INTEGER;
