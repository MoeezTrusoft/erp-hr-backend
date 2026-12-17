-- HR-REC-KIOSK — pre-interview tests can be split into sections, each with an
-- answer quota ("answer any N") and a number that must be correct; or the whole
-- test sets how many questions must be correct to pass. Additive only.

ALTER TABLE pre_interview_tests ADD COLUMN sections JSONB;
ALTER TABLE pre_interview_tests ADD COLUMN "minCorrect" integer;
ALTER TABLE pre_interview_tests ADD CONSTRAINT pre_interview_test_min_correct
  CHECK ("minCorrect" IS NULL OR "minCorrect" >= 1);
ALTER TABLE pre_interview_tests ADD CONSTRAINT pre_interview_test_sections_shape
  CHECK (sections IS NULL OR jsonb_typeof(sections) = 'array');

ALTER TABLE pre_interview_test_questions ADD COLUMN "sectionKey" text;
ALTER TABLE pre_interview_test_questions ADD CONSTRAINT pre_interview_question_section_key
  CHECK ("sectionKey" IS NULL OR char_length("sectionKey") BETWEEN 1 AND 40);

ALTER TABLE pre_interview_test_attempts ADD COLUMN "correctCount" integer;
ALTER TABLE pre_interview_test_attempts ADD COLUMN "sectionResults" JSONB;
ALTER TABLE pre_interview_test_attempts ADD CONSTRAINT pre_interview_attempt_correct_count
  CHECK ("correctCount" IS NULL OR "correctCount" >= 0);
