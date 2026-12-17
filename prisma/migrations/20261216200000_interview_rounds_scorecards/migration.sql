-- HR-REC-ROUNDS — multiple interview rounds, scorecard templates, locked
-- scorecards with an amendment log, and the hiring manager's decision prompt.
--
-- The scorecard lock (amendmentLog / lastAmendedAt) and the templates tables are
-- ported from feature/recruitment-workflow-hardening (Phase 3.4 / Phase 7 §5.5)
-- with the same shape, so the two branches converge rather than diverge.

-- ── Phase 3.4: scorecard lock + amendment log (ported) ─────────────────────
ALTER TABLE "interview_scorecards" ADD COLUMN IF NOT EXISTS "amendmentLog" JSONB;
ALTER TABLE "interview_scorecards" ADD COLUMN IF NOT EXISTS "lastAmendedAt" TIMESTAMP(3);

-- ── Phase 7 §5.5: scorecard templates + links (ported) ─────────────────────
CREATE TABLE IF NOT EXISTS "scorecard_templates" (
    "id"          SERIAL PRIMARY KEY,
    "tenantId"    UUID,
    "name"        TEXT NOT NULL,
    "description" TEXT,
    "criteria"    JSONB NOT NULL,
    "isActive"    BOOLEAN NOT NULL DEFAULT true,
    "createdById" INTEGER,
    "created_at"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"  TIMESTAMP(3) NOT NULL
);

CREATE TABLE IF NOT EXISTS "scorecard_template_links" (
    "id"          SERIAL PRIMARY KEY,
    "tenantId"    UUID,
    "templateId"  INTEGER NOT NULL,
    "scopeType"   TEXT NOT NULL,
    "scopeId"     INTEGER,
    "scopeKey"    TEXT,
    "isActive"    BOOLEAN NOT NULL DEFAULT true,
    "createdById" INTEGER,
    "created_at"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "scorecard_template_links_templateId_fkey" FOREIGN KEY ("templateId")
        REFERENCES "scorecard_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "scorecard_template_links_scoptype_check" CHECK ("scopeType" IN ('REQUISITION', 'STAGE', 'JOB_FAMILY')),
    CONSTRAINT "scorecard_template_links_scope_addressing_check" CHECK (
        ("scopeType" IN ('REQUISITION', 'JOB_FAMILY') AND "scopeId" IS NOT NULL AND "scopeKey" IS NULL)
        OR ("scopeType" = 'STAGE' AND "scopeKey" IS NOT NULL AND "scopeId" IS NULL))
);

CREATE INDEX IF NOT EXISTS "scorecard_templates_tenantId_idx" ON "scorecard_templates" ("tenantId");
CREATE INDEX IF NOT EXISTS "scorecard_templates_tenantId_isActive_idx" ON "scorecard_templates" ("tenantId", "isActive");
CREATE INDEX IF NOT EXISTS "scorecard_template_links_tenantId_idx" ON "scorecard_template_links" ("tenantId");
CREATE INDEX IF NOT EXISTS "scorecard_template_links_scopeType_scopeId_idx" ON "scorecard_template_links" ("scopeType", "scopeId");
CREATE INDEX IF NOT EXISTS "scorecard_template_links_scopeType_scopeKey_idx" ON "scorecard_template_links" ("scopeType", "scopeKey");
CREATE UNIQUE INDEX IF NOT EXISTS "scorecard_template_links_templateId_scopeType_scopeId_scope_key"
    ON "scorecard_template_links" ("templateId", "scopeType", "scopeId", "scopeKey");

-- ── HR-REC-ROUNDS: the requisition's ordered interview plan ────────────────
CREATE TABLE "interview_rounds" (
    "id"               SERIAL PRIMARY KEY,
    "tenantId"         UUID,
    "jobRequisitionId" INTEGER NOT NULL REFERENCES "JobRequisition"("id") ON DELETE CASCADE,
    "position"         INTEGER NOT NULL,
    "name"             TEXT NOT NULL,
    "interviewType"    "InterviewType" NOT NULL DEFAULT 'PANEL',
    "durationMinutes"  INTEGER NOT NULL DEFAULT 60 CHECK ("durationMinutes" BETWEEN 15 AND 480),
    "interviewerIds"   INTEGER[] NOT NULL DEFAULT '{}',
    "templateId"       INTEGER REFERENCES "scorecard_templates"("id") ON DELETE SET NULL,
    "deciderId"        INTEGER,
    "isActive"         BOOLEAN NOT NULL DEFAULT true,
    "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"        TIMESTAMP(3) NOT NULL
);
CREATE INDEX "interview_rounds_tenantId_idx" ON "interview_rounds" ("tenantId");
CREATE INDEX "interview_rounds_jobRequisitionId_position_idx" ON "interview_rounds" ("jobRequisitionId", "position");

-- Which round an interview / invitation belongs to, and the decision prompt.
ALTER TABLE "interviews" ADD COLUMN "roundId" INTEGER REFERENCES "interview_rounds"("id") ON DELETE SET NULL;
ALTER TABLE "interviews" ADD COLUMN "decisionPromptedAt" TIMESTAMP(3);
ALTER TABLE "interviews" ADD COLUMN "decidedById" INTEGER;
ALTER TABLE "interviews" ADD COLUMN "decidedAt" TIMESTAMP(3);
CREATE INDEX "interviews_roundId_idx" ON "interviews" ("roundId");
ALTER TABLE "interview_invites" ADD COLUMN "roundId" INTEGER REFERENCES "interview_rounds"("id") ON DELETE SET NULL;

-- ── RLS ──────────────────────────────────────────────────────────────────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['scorecard_templates', 'scorecard_template_links', 'interview_rounds'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on')
      WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on')$p$, t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO hr_app', t);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I TO hr_app', t || '_id_seq');
    END IF;
  END LOOP;
END $$;
