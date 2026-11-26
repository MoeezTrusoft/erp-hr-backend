-- SDLC P8-R24: a developer who joins a project gets one developer onboarding
-- checklist per (tenant, employee, project). Additive only: existing checklists
-- keep projectRef NULL, and NULLs never conflict in a unique index, so the
-- dashboard, portal and add-new-hire flows are unchanged. Table grants and the
-- tenant_isolation RLS policy on onboarding_checklists cover the new column.
ALTER TABLE "onboarding_checklists" ADD COLUMN "projectRef" VARCHAR(100);
CREATE UNIQUE INDEX "onboarding_checklists_tenantId_employeeId_projectRef_key"
  ON "onboarding_checklists"("tenantId", "employeeId", "projectRef");
