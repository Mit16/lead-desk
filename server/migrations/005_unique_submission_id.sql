-- 005: deduplicate existing submission_id values before enforcing uniqueness.
-- Keep the lowest-id row of each duplicated non-null value; set
-- submission_id = NULL on the rest so the rows are kept (never delete
-- lead rows). Multiple NULLs are allowed in a SQLite unique index, so
-- leads with no submission_id are unaffected.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id
  );

CREATE UNIQUE INDEX leads_submission_id_idx ON leads(submission_id);