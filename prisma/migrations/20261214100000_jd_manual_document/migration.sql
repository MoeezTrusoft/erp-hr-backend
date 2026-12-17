-- HR-REC-JD — a job description HR adds manually in the company JD template
-- (overview, responsibilities, technical skills, qualifications, …). Requisitions
-- with an uploaded JD document keep it null. Additive only.

ALTER TABLE "JobRequisition" ADD COLUMN "jdDocument" jsonb;
