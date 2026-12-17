-- HR-REC-KIOSK — a JD template can carry a pre-interview test (questions and
-- settings) that requisitions started from it copy. Additive only.

ALTER TABLE "JdTemplate" ADD COLUMN "kioskTest" JSONB;
