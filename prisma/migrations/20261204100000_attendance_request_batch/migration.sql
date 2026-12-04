-- ATT-WFH-BATCH-01 — one request for several days. Additive only: a nullable column and an index; existing cases keep
-- NULL, which is exactly "not part of a multi-day request".

ALTER TABLE "attendance_anomalies"
  ADD COLUMN IF NOT EXISTS "requestBatchId" UUID;

CREATE INDEX IF NOT EXISTS "attendance_anomalies_request_batch_idx"
  ON "attendance_anomalies" ("tenantId", "requestBatchId");
