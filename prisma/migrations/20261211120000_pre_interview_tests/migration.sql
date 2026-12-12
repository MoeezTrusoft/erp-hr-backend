-- HR-REC-KIOSK — pre-interview tests. HR builds a test per job requisition; a candidate takes it on the on-site kiosk
-- (one-time access code) or remotely (one-time link). Multiple-choice answers are scored automatically, written answers
-- by HR. While a requisition has a PUBLISHED test, its applications cannot move to interview until an attempt PASSED or
-- HR recorded an override. Additive only: four new tables, nothing existing changes.

CREATE TABLE pre_interview_tests (
  id SERIAL PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "jobRequisitionId" integer NOT NULL,
  title text NOT NULL,
  instructions text,
  "durationMinutes" integer NOT NULL DEFAULT 30,
  "passMarkPct" integer NOT NULL DEFAULT 60,
  status text NOT NULL DEFAULT 'DRAFT',
  "createdById" integer,
  "publishedAt" timestamp(3),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pre_interview_test_requisition_fk FOREIGN KEY ("jobRequisitionId") REFERENCES "JobRequisition"(id),
  CONSTRAINT pre_interview_test_status CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  CONSTRAINT pre_interview_test_duration CHECK ("durationMinutes" BETWEEN 5 AND 240),
  CONSTRAINT pre_interview_test_pass_mark CHECK ("passMarkPct" BETWEEN 1 AND 100),
  CONSTRAINT pre_interview_test_title CHECK (char_length(title) BETWEEN 3 AND 200)
);
CREATE INDEX pre_interview_tests_tenant_requisition ON pre_interview_tests ("tenantId", "jobRequisitionId");
-- One live test per requisition: that is the test the gate and the kiosk use.
CREATE UNIQUE INDEX pre_interview_tests_one_published ON pre_interview_tests ("tenantId", "jobRequisitionId") WHERE status = 'PUBLISHED';

CREATE TABLE pre_interview_test_questions (
  id SERIAL PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "testId" integer NOT NULL REFERENCES pre_interview_tests(id) ON DELETE CASCADE,
  position integer NOT NULL,
  kind text NOT NULL,
  prompt text NOT NULL,
  options jsonb,
  "correctOptionId" text,
  points integer NOT NULL DEFAULT 1,
  CONSTRAINT pre_interview_question_kind CHECK (kind IN ('MCQ','WRITTEN')),
  CONSTRAINT pre_interview_question_points CHECK (points BETWEEN 1 AND 100),
  CONSTRAINT pre_interview_question_prompt CHECK (char_length(prompt) BETWEEN 3 AND 4000),
  CONSTRAINT pre_interview_question_shape CHECK (
    (kind = 'WRITTEN' AND options IS NULL AND "correctOptionId" IS NULL)
    OR (kind = 'MCQ' AND options IS NOT NULL))
);
CREATE INDEX pre_interview_test_questions_test ON pre_interview_test_questions ("tenantId", "testId");

CREATE TABLE pre_interview_test_attempts (
  id SERIAL PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "testId" integer NOT NULL REFERENCES pre_interview_tests(id),
  "applicationId" integer NOT NULL REFERENCES "Application"(id),
  channel text NOT NULL,
  "credentialHash" text NOT NULL,
  "expiresAt" timestamp(3) NOT NULL,
  status text NOT NULL DEFAULT 'ISSUED',
  "startedAt" timestamp(3),
  "deadlineAt" timestamp(3),
  "submittedAt" timestamp(3),
  "autoScore" integer,
  "autoMax" integer,
  "writtenScore" integer,
  "writtenMax" integer,
  "scorePct" integer,
  "reviewedById" integer,
  "reviewedAt" timestamp(3),
  "reviewNotes" text,
  "overrideById" integer,
  "overrideAt" timestamp(3),
  "overrideReason" text,
  "issuedById" integer,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pre_interview_attempt_channel CHECK (channel IN ('KIOSK','REMOTE')),
  CONSTRAINT pre_interview_attempt_status CHECK (status IN ('ISSUED','IN_PROGRESS','AWAITING_REVIEW','PASSED','FAILED','EXPIRED','REVOKED')),
  CONSTRAINT pre_interview_attempt_score CHECK ("scorePct" IS NULL OR "scorePct" BETWEEN 0 AND 100),
  CONSTRAINT pre_interview_attempt_override CHECK (("overrideAt" IS NULL) = ("overrideReason" IS NULL))
);
-- The credential is looked up before the tenant is known (the candidate only has the code), so it is unique fleet-wide.
CREATE UNIQUE INDEX "pre_interview_test_attempts_credentialHash_key" ON pre_interview_test_attempts ("credentialHash");
CREATE INDEX "pre_interview_test_attempts_tenantId_applicationId_idx" ON pre_interview_test_attempts ("tenantId", "applicationId");
CREATE INDEX "pre_interview_test_attempts_tenantId_status_idx" ON pre_interview_test_attempts ("tenantId", status);
-- At most one usable code or link per application at a time; HR revokes it before issuing another.
CREATE UNIQUE INDEX pre_interview_attempts_one_live ON pre_interview_test_attempts ("tenantId", "applicationId") WHERE status IN ('ISSUED','IN_PROGRESS');

CREATE TABLE pre_interview_test_answers (
  id SERIAL PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "attemptId" integer NOT NULL REFERENCES pre_interview_test_attempts(id) ON DELETE CASCADE,
  "questionId" integer NOT NULL REFERENCES pre_interview_test_questions(id),
  "selectedOptionId" text,
  text text,
  "awardedPoints" integer,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pre_interview_answer_text CHECK (text IS NULL OR char_length(text) <= 20000),
  CONSTRAINT pre_interview_answer_points CHECK ("awardedPoints" IS NULL OR "awardedPoints" >= 0)
);
CREATE UNIQUE INDEX "pre_interview_test_answers_attemptId_questionId_key" ON pre_interview_test_answers ("attemptId", "questionId");
CREATE INDEX "pre_interview_test_answers_tenantId_attemptId_idx" ON pre_interview_test_answers ("tenantId", "attemptId");

ALTER TABLE pre_interview_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE pre_interview_tests FORCE ROW LEVEL SECURITY;
CREATE POLICY pre_interview_tests_tenant ON pre_interview_tests USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
ALTER TABLE pre_interview_test_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pre_interview_test_questions FORCE ROW LEVEL SECURITY;
CREATE POLICY pre_interview_test_questions_tenant ON pre_interview_test_questions USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
ALTER TABLE pre_interview_test_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pre_interview_test_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY pre_interview_test_attempts_tenant ON pre_interview_test_attempts USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
ALTER TABLE pre_interview_test_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE pre_interview_test_answers FORCE ROW LEVEL SECURITY;
CREATE POLICY pre_interview_test_answers_tenant ON pre_interview_test_answers USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
