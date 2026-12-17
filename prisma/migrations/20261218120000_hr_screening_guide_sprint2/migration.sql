-- HR-REC-GUIDE Sprint 2: Form F3 (CV screening checklist) and Form F4 (HR phone screen).
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "cvScreen" JSONB;
ALTER TABLE "Application" ADD COLUMN IF NOT EXISTS "phoneScreen" JSONB;
