-- HR-REC-GUIDE Sprint 2 (B10-B13): test rules, test day record and approval,
-- scorecard rules, questions per interview round.
ALTER TABLE "pre_interview_tests" ADD COLUMN IF NOT EXISTS "borderlinePct" INTEGER;
ALTER TABLE "pre_interview_tests" ADD COLUMN IF NOT EXISTS "approval" JSONB;
ALTER TABLE "pre_interview_test_attempts" ADD COLUMN IF NOT EXISTS "dayRecord" JSONB;
ALTER TABLE "interview_scorecards" ADD COLUMN IF NOT EXISTS "guide" JSONB;
ALTER TABLE "interview_rounds" ADD COLUMN IF NOT EXISTS "questions" JSONB;
