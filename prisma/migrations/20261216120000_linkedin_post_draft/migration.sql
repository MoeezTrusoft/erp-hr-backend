-- HR-REC-POST — the LinkedIn post HR prepares for a requisition (caption from
-- the JD, optional DAM image), and what a recorded post went out with. Additive.

ALTER TABLE "JobRequisition" ADD COLUMN "linkedInPost" JSONB;
ALTER TABLE "JobRequisition" ADD CONSTRAINT "JobRequisition_linkedInPost_shape"
  CHECK ("linkedInPost" IS NULL OR jsonb_typeof("linkedInPost") = 'object');

ALTER TABLE "JobPosting" ADD COLUMN "caption" TEXT;
ALTER TABLE "JobPosting" ADD COLUMN "imageMediaId" INTEGER;
