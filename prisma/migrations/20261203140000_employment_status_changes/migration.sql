-- Marking an employee resigned, terminated, left (stopped attending) or suspended is a request (HR_APPROVAL kind
-- EMPLOYMENT_STATUS_CHANGE): HR files it with a date, which is the HR verification; Management decides. The final approval
-- ends the employment period (exits) or records the suspension days, so attendance and payroll follow.

CREATE TABLE employment_status_changes (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "employeeId" integer NOT NULL,
  "filedById" integer NOT NULL,
  "newStatus" text NOT NULL,
  "effectiveDate" date NOT NULL,
  "endDate" date,
  paid boolean,
  "reasonCategory" text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX employment_status_changes_scope ON employment_status_changes ("tenantId", "employeeId", "effectiveDate");

-- EMPLOYMENT_STATUS_SECURITY (the table above comes from the Prisma schema in the isolated test database)
ALTER TABLE employment_status_changes
  ADD CONSTRAINT employment_status_employee_fk FOREIGN KEY ("employeeId") REFERENCES "Employee"(id),
  ADD CONSTRAINT employment_status_filer_fk FOREIGN KEY ("filedById") REFERENCES "Employee"(id),
  ADD CONSTRAINT employment_status_new CHECK ("newStatus" IN ('RESIGNED','TERMINATED','LEFT','SUSPENDED')),
  ADD CONSTRAINT employment_status_state CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  ADD CONSTRAINT employment_status_category CHECK ("reasonCategory" IN ('RESIGNATION','MISCONDUCT','PERFORMANCE','ABSENCE','INVESTIGATION','OTHER')),
  ADD CONSTRAINT employment_status_reason CHECK (char_length(reason) BETWEEN 3 AND 2000),
  -- A suspension has an end date on or after its start and says whether it is paid; an exit has neither.
  ADD CONSTRAINT employment_status_shape CHECK (
    ("newStatus" = 'SUSPENDED' AND "endDate" IS NOT NULL AND "endDate" >= "effectiveDate" AND paid IS NOT NULL)
    OR ("newStatus" <> 'SUSPENDED' AND "endDate" IS NULL AND paid IS NULL));
-- One open request per employee.
CREATE UNIQUE INDEX employment_status_open ON employment_status_changes ("tenantId", "employeeId") WHERE status = 'PENDING';
ALTER TABLE employment_status_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE employment_status_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY employment_status_changes_tenant ON employment_status_changes USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
CREATE TRIGGER hr_approval_guard BEFORE INSERT OR UPDATE ON employment_status_changes FOR EACH ROW EXECUTE FUNCTION hr_approval_source_guard('EMPLOYMENT_STATUS_CHANGE','status','APPROVED','REJECTED','employeeId','newStatus,effectiveDate,endDate,paid,reasonCategory,reason');
