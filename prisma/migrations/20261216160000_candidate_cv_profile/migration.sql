-- HR-REC-CANDB — central candidate database: what the AI read from each
-- candidate's CV, kept on the candidate so HR can search and filter by it.
-- Additive and nullable; parsedResume keeps the full profile JSON.

ALTER TABLE "Candidate" ADD COLUMN "headline" TEXT;
ALTER TABLE "Candidate" ADD COLUMN "experienceYears" DOUBLE PRECISION;
ALTER TABLE "Candidate" ADD COLUMN "highestEducation" TEXT;
-- Lower-cased skills, qualifications, job titles and companies, for search.
ALTER TABLE "Candidate" ADD COLUMN "searchText" TEXT;
-- NONE (no CV) | PENDING | PARSED | FAILED
ALTER TABLE "Candidate" ADD COLUMN "cvParseStatus" TEXT;
ALTER TABLE "Candidate" ADD COLUMN "cvParseError" TEXT;
ALTER TABLE "Candidate" ADD COLUMN "cvParsedAt" TIMESTAMP(3);
-- sha256 of the CV text last parsed: an unchanged CV is not sent to the AI again.
ALTER TABLE "Candidate" ADD COLUMN "cvTextHash" TEXT;

ALTER TABLE "Candidate" ADD CONSTRAINT "Candidate_cvParseStatus_check"
  CHECK ("cvParseStatus" IS NULL OR "cvParseStatus" IN ('NONE', 'PENDING', 'PARSED', 'FAILED'));
ALTER TABLE "Candidate" ADD CONSTRAINT "Candidate_experienceYears_check"
  CHECK ("experienceYears" IS NULL OR ("experienceYears" >= 0 AND "experienceYears" <= 70));

CREATE INDEX "Candidate_tenantId_cvParseStatus_idx" ON "Candidate"("tenantId", "cvParseStatus");
CREATE INDEX "Candidate_tenantId_createdAt_idx" ON "Candidate"("tenantId", "createdAt");
