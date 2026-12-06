ALTER TABLE user_pipeline DROP CONSTRAINT IF EXISTS user_pipeline_status_check;
ALTER TABLE user_pipeline ADD CONSTRAINT user_pipeline_status_check
  CHECK (status IN ('SAVED', 'APPLIED', 'INTERVIEWING', 'OFFER', 'REJECTED', 'ARCHIVED'));
