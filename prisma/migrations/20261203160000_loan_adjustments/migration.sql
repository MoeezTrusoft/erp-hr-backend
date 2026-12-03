-- A change to a running loan is a request (HR_APPROVAL kind LOAN_ADJUSTMENT): pay it off early, pay an extra amount on top of
-- the instalment, skip one month's instalment, or lower the instalment. The employee asks for their own loan, or HR files for
-- them; HR verifies and Management decides. There is never interest. A payment is made through payroll (the amount joins that
-- month's deduction) or directly (HR records the money received, applied on the final approval).

CREATE TABLE loan_adjustments (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "loanId" integer NOT NULL,
  "employeeId" integer NOT NULL,
  "filedById" integer,
  type text NOT NULL,
  method text,
  "amountMinor" integer,
  month date,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX loan_adjustments_scope ON loan_adjustments ("tenantId", "loanId", month);

-- LOAN_ADJUSTMENT_SECURITY (the table above comes from the Prisma schema in the isolated test database)
ALTER TABLE loan_adjustments
  ADD CONSTRAINT loan_adjustment_loan_fk FOREIGN KEY ("loanId") REFERENCES loans(id),
  ADD CONSTRAINT loan_adjustment_employee_fk FOREIGN KEY ("employeeId") REFERENCES "Employee"(id),
  ADD CONSTRAINT loan_adjustment_filer_fk FOREIGN KEY ("filedById") REFERENCES "Employee"(id),
  ADD CONSTRAINT loan_adjustment_type CHECK (type IN ('EARLY_PAYOFF','EXTRA_PAYMENT','SKIP_INSTALMENT','CHANGE_INSTALMENT')),
  ADD CONSTRAINT loan_adjustment_status CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  ADD CONSTRAINT loan_adjustment_reason CHECK (char_length(reason) BETWEEN 3 AND 2000),
  ADD CONSTRAINT loan_adjustment_amount CHECK ("amountMinor" IS NULL OR "amountMinor" > 0),
  -- Each type has its own shape: a payment says how it is paid (a payroll payment names the month); a skip names the month;
  -- a change names the new instalment.
  ADD CONSTRAINT loan_adjustment_shape CHECK (
    (type = 'EARLY_PAYOFF' AND method IN ('PAYROLL','DIRECT') AND "amountMinor" IS NULL AND ((method = 'PAYROLL') = (month IS NOT NULL)))
    OR (type = 'EXTRA_PAYMENT' AND method IN ('PAYROLL','DIRECT') AND "amountMinor" IS NOT NULL AND ((method = 'PAYROLL') = (month IS NOT NULL)))
    OR (type = 'SKIP_INSTALMENT' AND method IS NULL AND "amountMinor" IS NULL AND month IS NOT NULL)
    OR (type = 'CHANGE_INSTALMENT' AND method IS NULL AND "amountMinor" IS NOT NULL AND month IS NULL));
-- One open request per loan, and one change per loan and payroll month, so payroll never sees two for the same month.
CREATE UNIQUE INDEX loan_adjustment_open ON loan_adjustments ("tenantId", "loanId") WHERE status = 'PENDING';
CREATE UNIQUE INDEX loan_adjustment_month ON loan_adjustments ("tenantId", "loanId", month) WHERE month IS NOT NULL AND status IN ('PENDING','APPROVED');
ALTER TABLE loan_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan_adjustments FORCE ROW LEVEL SECURITY;
CREATE POLICY loan_adjustments_tenant ON loan_adjustments USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
CREATE TRIGGER hr_approval_guard BEFORE INSERT OR UPDATE ON loan_adjustments FOR EACH ROW EXECUTE FUNCTION hr_approval_source_guard('LOAN_ADJUSTMENT','status','APPROVED','REJECTED','employeeId','loanId,type,method,amountMinor,month,reason');
