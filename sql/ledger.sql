CREATE TABLE IF NOT EXISTS xp_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, guild_id text NOT NULL, user_id text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), source text NOT NULL, actor text, reason text NOT NULL,
  delta bigint NOT NULL, total bigint NOT NULL, undo_of bigint UNIQUE REFERENCES xp_ledger(id)
);
CREATE INDEX IF NOT EXISTS ledger_member ON xp_ledger(guild_id,user_id,id DESC);
CREATE OR REPLACE FUNCTION xx_record_xp() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE change bigint; result bigint;
BEGIN
  result := coalesce(NEW.total,0);
  change := result-coalesce(OLD.total,0);
  IF change <> 0 THEN
    INSERT INTO xp_ledger(guild_id,user_id,source,actor,reason,delta,total,undo_of)
    VALUES (coalesce(NEW.guild_id,OLD.guild_id),coalesce(NEW.user_id,OLD.user_id),
      coalesce(nullif(current_setting('xx.source',true),''),'storage'),
      nullif(current_setting('xx.actor',true),''),
      coalesce(nullif(current_setting('xx.reason',true),''),'XP total changed'),change,result,
      nullif(current_setting('xx.undo',true),'')::bigint);
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER xx_xp_after_write AFTER INSERT OR UPDATE OF total OR DELETE ON member_xp
FOR EACH ROW EXECUTE FUNCTION xx_record_xp();
CREATE OR REPLACE FUNCTION xx_ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'XP ledger is append-only'; END $$;
CREATE OR REPLACE TRIGGER xx_no_history_changes BEFORE UPDATE OR DELETE OR TRUNCATE ON xp_ledger
FOR EACH STATEMENT EXECUTE FUNCTION xx_ledger_immutable();
