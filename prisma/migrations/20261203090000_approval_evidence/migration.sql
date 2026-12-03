-- APPROVAL-EVIDENCE-01: photos and videos on approval requests. The bytes live in the DAM (bound to the request);
-- this table is the time-stamped, append-only record of who added what, when and at which step.

CREATE TABLE hr_approval_evidence (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "approvalRef" uuid NOT NULL,
  round integer NOT NULL,
  stage text NOT NULL,
  level integer,
  status text NOT NULL DEFAULT 'UPLOADING',
  kind text NOT NULL,
  "mimeType" text NOT NULL,
  "sizeBytes" bigint NOT NULL,
  sha256 text,
  "fileName" text NOT NULL,
  caption text,
  "durationSec" integer,
  "capturedAt" timestamp(3),
  "uploadSessionId" text,
  "mediaId" integer,
  "scanStatus" text,
  "uploadedByCode" text NOT NULL,
  "uploadedByRole" text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "uploadedAt" timestamp(3),
  "removedAt" timestamp(3),
  "removedByCode" text,
  "removeReason" text
);
CREATE INDEX "hr_approval_evidence_tenantId_approvalRef_idx" ON hr_approval_evidence ("tenantId", "approvalRef");

-- APPROVAL_EVIDENCE_SECURITY (the table above comes from the Prisma schema in the isolated test database)
ALTER TABLE hr_approval_evidence
  ADD CONSTRAINT hr_approval_evidence_request_fk FOREIGN KEY ("tenantId", "approvalRef") REFERENCES "HrApprovalRequest"("tenantId", id),
  ADD CONSTRAINT hr_approval_evidence_status CHECK (status IN ('UPLOADING','READY','REMOVED','FAILED')),
  ADD CONSTRAINT hr_approval_evidence_role CHECK ("uploadedByRole" IN ('EMPLOYEE','LINE_MANAGER','HR')),
  ADD CONSTRAINT hr_approval_evidence_kind_size CHECK (
    (kind = 'IMAGE' AND "sizeBytes" BETWEEN 1 AND 10485760 AND "durationSec" IS NULL) OR
    (kind = 'VIDEO' AND "sizeBytes" BETWEEN 1 AND 209715200 AND "durationSec" BETWEEN 1 AND 120)),
  ADD CONSTRAINT hr_approval_evidence_text CHECK (char_length("fileName") BETWEEN 1 AND 255 AND (caption IS NULL OR char_length(caption) <= 500)
    AND ("removeReason" IS NULL OR char_length("removeReason") <= 500));
ALTER TABLE hr_approval_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_approval_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY hr_approval_evidence_tenant ON hr_approval_evidence USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
-- Append-only: rows are never deleted, and who added what to which request never changes.
CREATE OR REPLACE FUNCTION hr_approval_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'HR-4204: Evidence is kept; remove it instead of deleting'; END IF;
  IF NEW."tenantId" <> OLD."tenantId" OR NEW."approvalRef" <> OLD."approvalRef" OR NEW."uploadedByCode" <> OLD."uploadedByCode"
     OR NEW."uploadedByRole" <> OLD."uploadedByRole" OR NEW.kind <> OLD.kind OR NEW."createdAt" <> OLD."createdAt"
     OR (OLD."mediaId" IS NOT NULL AND NEW."mediaId" IS DISTINCT FROM OLD."mediaId")
     OR (OLD.status = 'REMOVED' AND NEW.status <> 'REMOVED') THEN
    RAISE EXCEPTION 'HR-4204: Evidence history is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_approval_evidence_guard BEFORE UPDATE OR DELETE ON hr_approval_evidence FOR EACH ROW EXECUTE FUNCTION hr_approval_evidence_guard();
