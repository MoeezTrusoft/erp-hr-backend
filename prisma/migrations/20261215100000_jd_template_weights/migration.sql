-- HR-REC-JD — HR sets the score weights (skills / experience / education) on a
-- JD template; requisitions started from it take them. Additive only.

ALTER TABLE "JdTemplate" ADD COLUMN "scoreWeights" JSONB;
