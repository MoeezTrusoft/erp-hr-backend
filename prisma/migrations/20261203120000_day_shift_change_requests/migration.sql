-- A different shift (or a day off) for one employee on one day is a request (HR_APPROVAL kind DAY_SHIFT_CHANGE): the employee
-- asks, or HR or the line manager files for them; the line manager, HR and Management approve; the final approval writes that
-- day's shift and queues the day for re-evaluation.

CREATE TABLE day_shift_change_requests (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "employeeId" integer NOT NULL,
  "filedById" integer,
  date date NOT NULL,
  working boolean NOT NULL DEFAULT true,
  "fromTime" text,
  "toTime" text,
  "templateId" integer,
  "reasonCategory" text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX day_shift_change_requests_scope ON day_shift_change_requests ("tenantId", "employeeId", date);

-- DAY_SHIFT_CHANGE_SECURITY (the table above comes from the Prisma schema in the isolated test database)
ALTER TABLE day_shift_change_requests
  ADD CONSTRAINT day_shift_change_employee_fk FOREIGN KEY ("employeeId") REFERENCES "Employee"(id),
  ADD CONSTRAINT day_shift_change_filer_fk FOREIGN KEY ("filedById") REFERENCES "Employee"(id),
  ADD CONSTRAINT day_shift_change_status CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  ADD CONSTRAINT day_shift_change_category CHECK ("reasonCategory" IN ('BUSINESS_NEED','PERSONAL','OTHER')),
  ADD CONSTRAINT day_shift_change_reason CHECK (char_length(reason) BETWEEN 3 AND 2000),
  ADD CONSTRAINT day_shift_change_times CHECK (
    (working AND "fromTime" IS NOT NULL AND "toTime" IS NOT NULL AND "fromTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "toTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "fromTime" <> "toTime")
    OR (NOT working AND "fromTime" IS NULL AND "toTime" IS NULL AND "templateId" IS NULL));
-- One open request per employee and day.
CREATE UNIQUE INDEX day_shift_change_open ON day_shift_change_requests ("tenantId", "employeeId", date) WHERE status = 'PENDING';
ALTER TABLE day_shift_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE day_shift_change_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY day_shift_change_requests_tenant ON day_shift_change_requests USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
CREATE TRIGGER hr_approval_guard BEFORE INSERT OR UPDATE ON day_shift_change_requests FOR EACH ROW EXECUTE FUNCTION hr_approval_source_guard('DAY_SHIFT_CHANGE','status','APPROVED','REJECTED','employeeId','date,working,fromTime,toTime,templateId,reasonCategory,reason');
