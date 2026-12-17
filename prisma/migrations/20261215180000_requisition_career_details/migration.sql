-- HR-REC-POST — the company website shows posted requisitions and takes
-- applications into the ERP. Additive only.

ALTER TABLE "JobRequisition" ADD COLUMN "careerDetails" JSONB;
ALTER TABLE "JobRequisition" ADD CONSTRAINT "JobRequisition_careerDetails_shape"
  CHECK ("careerDetails" IS NULL OR jsonb_typeof("careerDetails") = 'object');

ALTER TABLE "Application" ADD COLUMN "applicationDetails" JSONB;
ALTER TABLE "Application" ADD CONSTRAINT "Application_applicationDetails_shape"
  CHECK ("applicationDetails" IS NULL OR jsonb_typeof("applicationDetails") = 'object');
