-- 003 used `WHERE content IS NOT NULL` by mistake, so nothing was copied.
-- Backfill notes created before this fix. Do not touch rows that already have content.
UPDATE notes SET content = body WHERE content IS NULL;