-- HR-REC-KIOSK — a position says whether its requisitions use a pre-interview
-- (kiosk) test: REQUIRED, OPTIONAL or NOT_REQUIRED. Additive only.

ALTER TABLE "Position" ADD COLUMN "kioskTestPolicy" TEXT NOT NULL DEFAULT 'OPTIONAL';
ALTER TABLE "Position" ADD CONSTRAINT "Position_kioskTestPolicy_check"
  CHECK ("kioskTestPolicy" IN ('REQUIRED', 'OPTIONAL', 'NOT_REQUIRED'));
