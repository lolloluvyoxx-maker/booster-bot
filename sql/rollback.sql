-- Stop ALL replicas. Save a fresh ,db export first.
-- This explicitly restores the pre-migration point; subsequent changes are lost.
BEGIN;
SELECT pg_advisory_xact_lock(761029476210::bigint);
UPDATE xx_bot_state SET data=(SELECT data FROM xx_pre_rows_backup WHERE id=1),revision=revision+1
WHERE id=1 AND EXISTS(SELECT 1 FROM xx_pre_rows_backup WHERE id=1);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM xx_pre_rows_backup WHERE id=1) THEN RAISE EXCEPTION 'Missing backup'; END IF; END $$;
DROP TABLE booster_state, member_xp, xx_pre_rows_backup;
COMMIT;
