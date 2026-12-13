const { Client, Pool, types } = require("pg");

const safe = (v, label) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error("Invalid stored " + label);
  return n;
};
const keyOf = (g, u) => g + ":" + u;
function split(data) {
  const guilds = {},
    xp = new Map(),
    boosters = new Map(),
    boostMembers = new Map(),
    audits = new Map();
  for (const [g, record] of Object.entries(data.guilds || {})) {
    const { xp: rows, booster, boosterState, pendingLevelAnnouncements, ...rest } = record;
    guilds[g] = rest;
    if (booster || boosterState) {
      const {
        pending = {},
        notifications = {},
        audit = [],
        ...rest
      } = boosterState || {};
      boosters.set(
        g,
        JSON.stringify({
          booster,
          ...(boosterState ? { boosterState: rest } : {}),
        }),
      );
      for (const u of new Set([
        ...Object.keys(pending),
        ...Object.keys(notifications),
      ]))
        boostMembers.set(
          keyOf(g, u),
          JSON.stringify({ since: pending[u], notification: notifications[u] }),
        );
      for (const [i, item] of audit.entries())
        audits.set(keyOf(g, i), JSON.stringify(item));
    }
    for (const [u, row] of Object.entries(rows || {})) {
      if (!/^\d{1,20}$/.test(g) || !/^\d{1,20}$/.test(u))
        throw new Error("Invalid XP record ID");
      xp.set(
        keyOf(g, u),
        JSON.stringify({
          ...row,
          total: safe(row.total, "XP"),
          last: safe(row.last ?? 0, "last award"),
        }),
      );
    }
  }
  return { base: { ...data, guilds }, xp, boosters, boostMembers, audits };
}
const schema = `
CREATE TABLE IF NOT EXISTS xx_bot_state(id integer PRIMARY KEY CHECK(id=1),data json NOT NULL,revision bigint NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS xx_pre_rows_backup(id integer PRIMARY KEY,data json NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS member_xp(guild_id text NOT NULL,user_id text NOT NULL,total bigint NOT NULL CHECK(total BETWEEN 0 AND 9007199254740991),
 last_award_at bigint NOT NULL DEFAULT 0,synced_reward_level integer NOT NULL DEFAULT 0,reward_retry json,extra json NOT NULL DEFAULT '{}',
 updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,user_id));
ALTER TABLE member_xp ADD COLUMN IF NOT EXISTS present boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS xp_rank_order ON member_xp(guild_id,total DESC,user_id);
CREATE TABLE IF NOT EXISTS booster_member(guild_id text NOT NULL,user_id text NOT NULL,data json NOT NULL,PRIMARY KEY(guild_id,user_id));
CREATE TABLE IF NOT EXISTS booster_kick_audit(guild_id text NOT NULL,ordinal int NOT NULL,data json NOT NULL,PRIMARY KEY(guild_id,ordinal));
CREATE TABLE IF NOT EXISTS level_announcement_outbox(
 ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 guild_id text NOT NULL, id text NOT NULL UNIQUE, payload json NOT NULL
);
ALTER TABLE level_announcement_outbox ADD COLUMN IF NOT EXISTS retry_at bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS level_outbox_guild_order ON level_announcement_outbox(guild_id,ordinal);
CREATE TABLE IF NOT EXISTS booster_state(guild_id text PRIMARY KEY,data json NOT NULL);
`;
async function openPostgres(connectionString, seed, { onLost } = {}) {
  const c = new Client({
    connectionString,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30000,
  });
  // Delivery is independent of the XP writer and its advisory lock.
  const outbox = new Pool({connectionString,max:2,connectionTimeoutMillis:5000,statement_timeout:30000});
  outbox.on("error", e => console.error("[level outbox connection]",e.code||e.name));
  let closing = false,
    lost = false,
    tail = Promise.resolve();
  c.on("error", () => {
    if (!closing && !lost) {
      lost = true;
      onLost?.();
    }
  });
  c.on("end", () => {
    if (!closing && !lost) {
      lost = true;
      onLost?.();
    }
  });
  const run = (fn) => {
    const job = tail.then(fn);
    tail = job.catch(() => {});
    return job;
  };
  const tx = async (fn) => {
    await c.query("BEGIN");
    try {
      const v = await fn();
      await c.query("COMMIT");
      return v;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    }
  };
  const label = ({
    source = "storage",
    actor = "",
    reason = source,
    undo = "",
  } = {}) =>
    c.query(
      "SELECT set_config('xx.source',$1,true),set_config('xx.actor',$2,true),set_config('xx.reason',$3,true),set_config('xx.undo',$4,true)",
      [source, actor, reason, undo],
    );
  let previous = {
    xp: new Map(),
    boosters: new Map(),
    boostMembers: new Map(),
    audits: new Map(),
  };
  let baseJSON;
  async function persist(parts) {
    const changed = [];
    for (const [key, val] of parts.xp) {
      if (previous.xp.get(key) === val) continue;
      const [g, u] = key.split(":"),
        {
          total,
          last,
          syncedRewardLevel = 0,
          rewardRetry,
          ...extra
        } = JSON.parse(val);
      changed.push({
        g,
        u,
        total,
        last,
        floor: safe(syncedRewardLevel, "reward level"),
        retry: rewardRetry,
        present: !extra.leftAt,
        extra,
      });
    }
    if (changed.length)
      await c.query(
        `INSERT INTO member_xp(guild_id,user_id,total,last_award_at,synced_reward_level,reward_retry,present,extra)
      SELECT g,u,total,last,floor,retry,present,extra FROM json_to_recordset($1::json) AS t(g text,u text,total bigint,last bigint,floor int,retry json,present boolean,extra json)
      ON CONFLICT(guild_id,user_id) DO UPDATE SET total=excluded.total,last_award_at=excluded.last_award_at,
      synced_reward_level=excluded.synced_reward_level,reward_retry=excluded.reward_retry,present=excluded.present,extra=excluded.extra,updated_at=now()`,
        [JSON.stringify(changed)],
      );
    const removed = [...previous.xp.keys()]
      .filter((k) => !parts.xp.has(k))
      .map((k) => k.split(":"));
    if (removed.length)
      await c.query(
        "DELETE FROM member_xp WHERE (guild_id,user_id) IN (SELECT r->>0,r->>1 FROM json_array_elements($1) r)",
        [JSON.stringify(removed)],
      );
    for (const [table, field, prop] of [
      ["booster_member", "user_id", "boostMembers"],
      ["booster_kick_audit", "ordinal", "audits"],
    ]) {
      const changes = [];
      for (const [key, value] of parts[prop])
        if (previous[prop].get(key) !== value) {
          const [g, u] = key.split(":");
          changes.push({ g, u, data: JSON.parse(value) });
        }
      if (changes.length)
        await c.query(
          `INSERT INTO ${table}(guild_id,${field},data)
        SELECT g,u,data FROM json_to_recordset($1::json) AS t(g text,u ${prop === "audits" ? "int" : "text"},data json)
        ON CONFLICT(guild_id,${field}) DO UPDATE SET data=excluded.data`,
          [JSON.stringify(changes)],
        );
    }
    const expired = [...previous.boostMembers.keys()]
      .filter((k) => !parts.boostMembers.has(k))
      .map((k) => k.split(":"));
    if (expired.length)
      await c.query(
        "DELETE FROM booster_member WHERE (guild_id,user_id) IN (SELECT r->>0,r->>1 FROM json_array_elements($1) r)",
        [JSON.stringify(expired)],
      );
    for (const [g, v] of parts.boosters)
      if (previous.boosters.get(g) !== v)
        await c.query(
          "INSERT INTO booster_state VALUES($1,$2) ON CONFLICT(guild_id) DO UPDATE SET data=excluded.data",
          [g, v],
        );
    for (const g of previous.boosters.keys())
      if (!parts.boosters.has(g))
        await c.query("DELETE FROM booster_state WHERE guild_id=$1", [g]);
    const json=JSON.stringify(parts.base);
    if (json!==baseJSON) await c.query(
      "UPDATE xx_bot_state SET data=$1,revision=revision+1 WHERE id=1",
      [json],
    );
    return json;
  }
  const insertLevelAnnouncements = (g, entries) => c.query(
    "INSERT INTO level_announcement_outbox(guild_id,id,payload) SELECT $1, value->>'id', value FROM json_array_elements($2::json) WITH ORDINALITY AS items(value, position) ORDER BY position",
    [g,JSON.stringify(entries)],
  );
  try {
    await c.connect();
    if (
      !(
        await c.query("SELECT pg_try_advisory_lock(761029476210::bigint) AS ok")
      ).rows[0].ok
    )
      throw Object.assign(
        new Error("Another bot instance holds the database lease"),
        { code: "INSTANCE_ACTIVE" },
      );
    const data = await tx(async () => {
      await c.query(schema);
      await c.query(
        require("node:fs").readFileSync(
          require("node:path").join(__dirname, "../../sql/ledger.sql"),
          "utf8",
        ),
      );
      await label({ source: "migration" });
      let row = (await c.query("SELECT data FROM xx_bot_state WHERE id=1"))
        .rows[0];
      if (!row) {
        row = { data: seed() };
        await c.query("INSERT INTO xx_bot_state(id,data) VALUES(1,$1)", [
          JSON.stringify(row.data),
        ]);
      }
      const backup = await c.query(
        "INSERT INTO xx_pre_rows_backup(id,data) SELECT id,data FROM xx_bot_state WHERE id=1 ON CONFLICT DO NOTHING",
      );
      if (backup.rowCount) {
        const parts = split(row.data);
        for (const [g,state] of Object.entries(row.data.guilds || {})) {
          if (state.pendingLevelAnnouncements?.length) await insertLevelAnnouncements(g,state.pendingLevelAnnouncements);
        }
        await persist(parts);
        row.data = parts.base;
      }
      for (const r of (await c.query("SELECT * FROM member_xp")).rows) {
        const g = (row.data.guilds[r.guild_id] ??= {});
        (g.xp ??= {})[r.user_id] = {
          ...r.extra,
          total: safe(r.total, "XP"),
          last: safe(r.last_award_at, "award timestamp"),
          ...(r.synced_reward_level
            ? { syncedRewardLevel: r.synced_reward_level }
            : {}),
          ...(r.reward_retry ? { rewardRetry: r.reward_retry } : {}),
        };
      }
      for (const r of (await c.query("SELECT * FROM booster_state")).rows)
        Object.assign((row.data.guilds[r.guild_id] ??= {}), r.data);
      for (const r of (await c.query("SELECT * FROM booster_member")).rows) {
        const st = ((row.data.guilds[r.guild_id] ??= {}).boosterState ??= {});
        if (r.data.since != null) (st.pending ??= {})[r.user_id] = r.data.since;
        if (r.data.notification != null)
          (st.notifications ??= {})[r.user_id] = r.data.notification;
      }
      for (const r of (
        await c.query(
          "SELECT * FROM booster_kick_audit ORDER BY guild_id,ordinal",
        )
      ).rows) {
        const st = ((row.data.guilds[r.guild_id] ??= {}).boosterState ??= {});
        (st.audit ??= []).push(r.data);
      }
      return row.data;
    });
    previous = split(data);
    baseJSON = JSON.stringify(previous.base);
    return {
      data,
      write: (state, meta) =>
        run(async () => {
          const parts = split(state);
          baseJSON = await tx(async () => {
            await label(meta);
            return persist(parts);
          });
          previous = parts;
        }),
      history: (g, u) =>
        run(
          async () =>
            (
              await c.query(
                "SELECT * FROM xp_ledger WHERE guild_id=$1 AND user_id=$2 ORDER BY id DESC LIMIT 10",
                [g, u],
              )
            ).rows,
        ),
      lastManual: (g, u) =>
        run(
          async () =>
            (
              await c.query(
                `SELECT l.* FROM xp_ledger l WHERE l.guild_id=$1 AND l.user_id=$2 AND l.source IN ('setlevel','addxp','resetxp')
        AND NOT EXISTS(SELECT 1 FROM xp_ledger x WHERE x.undo_of=l.id) ORDER BY l.id DESC LIMIT 1`,
                [g, u],
              )
            ).rows[0],
        ),
      // Capture bot-owned SQL rows in one consistent database snapshot. This
      // complements the logical JSON export with fields not hydrated into memory.
      exportSnapshot: () => run(() => tx(async () => {
        await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const tables = {};
        // Preserve JSON and timestamp columns as text: parsing JSON numbers or
        // timestamps into JS values can lose integer or microsecond precision.
        const snapshotTypes = { getTypeParser: (oid, format) =>
          format === "text" && [114, 3802, 1114, 1184].includes(oid) ? value => value : types.getTypeParser(oid, format) };
        for (const [table, order] of [
          ["xx_bot_state", "id"], ["xx_pre_rows_backup", "id"],
          ["member_xp", "guild_id,user_id"], ["xp_ledger", "id"],
          ["booster_state", "guild_id"], ["booster_member", "guild_id,user_id"],
          ["booster_kick_audit", "guild_id,ordinal"], ["level_announcement_outbox", "ordinal"],
        ]) tables[table] = (await c.query({ text: `SELECT * FROM ${table} ORDER BY ${order}`, types: snapshotTypes })).rows;
        const sequences = {};
        for (const [table, column] of [["xp_ledger", "id"], ["level_announcement_outbox", "ordinal"]]) {
          const { rows: [sequence] } = await c.query(
            `SELECT quote_ident(n.nspname) || '.' || quote_ident(s.relname) AS name
             FROM pg_class s JOIN pg_namespace n ON n.oid=s.relnamespace
             WHERE s.oid=pg_get_serial_sequence($1,$2)::regclass`, [table, column]);
          if (!sequence?.name) throw new Error("Missing database sequence");
          sequences[table] = (await c.query(`SELECT last_value::text AS last_value, is_called FROM ${sequence.name}`)).rows[0];
        }
        return { tables, sequences };
      })),
      exportLedger: () =>
        run(
          async () =>
            (await c.query("SELECT * FROM xp_ledger ORDER BY id")).rows,
        ),
      rank: (g, u) =>
        run(async () =>
          Number(
            (
              await c.query(
                `SELECT pos FROM (SELECT user_id,row_number() OVER (ORDER BY total DESC,user_id) pos
        FROM member_xp WHERE guild_id=$1 AND present AND total>0) ranked WHERE user_id=$2`,
                [g, u],
              )
            ).rows[0]?.pos || 0,
          ),
        ),
      page: (g, offset) =>
        run(async () => {
          const total = Number(
            (
              await c.query(
                "SELECT count(*) n FROM member_xp WHERE guild_id=$1 AND present AND total>0",
                [g],
              )
            ).rows[0].n,
          );
          const start = Math.min(
            Math.max(0, offset),
            Math.max(0, Math.floor((total - 1) / 10) * 10),
          );
          const { rows } = await c.query(
            "SELECT user_id,total FROM member_xp WHERE guild_id=$1 AND present AND total>0 ORDER BY total DESC,user_id LIMIT 10 OFFSET $2",
            [g, start],
          );
          return {
            total,
            rows: rows.map((r) => [r.user_id, { total: Number(r.total) }]),
          };
        }),
      pendingLevelAnnouncements: async (g, now = Date.now()) => (await outbox.query(
        "SELECT payload FROM level_announcement_outbox WHERE guild_id=$1 AND retry_at<=$2 ORDER BY ordinal LIMIT 100",[g,now],
      )).rows.map(r=>r.payload),
      exportLevelAnnouncements: () => run(async () => (await c.query(
        "SELECT guild_id,payload FROM level_announcement_outbox ORDER BY ordinal",
      )).rows),
      deferLevelAnnouncement: (g,id,retryAt) => outbox.query(
        "UPDATE level_announcement_outbox SET retry_at=$3 WHERE guild_id=$1 AND id=$2",[g,id,retryAt],
      ),
      acknowledgeLevelAnnouncement: (g,id) => outbox.query(
        "DELETE FROM level_announcement_outbox WHERE guild_id=$1 AND id=$2",[g,id],
      ),
      award: (g, u, amount, cooldown, announcements = [], expected, source = "chat", adopted = 0) =>
        run(async () => {
          if (!["chat","reaction","voice"].includes(source)) throw new Error("Invalid XP source");
          safe(amount, "award");
          safe(cooldown, "cooldown");
          safe(adopted, "recovered level");
          const key=keyOf(g,u);
          const before=JSON.parse(previous.xp.get(key)||"{}");
          if (expected!=null && (before.total??0)!==expected) throw new Error("XP snapshot changed");
          // Award, ledger trigger and outbox inserts share the implicit
          // transaction of this statement. The enqueue depends on RETURNING,
          // so a cooldown rejection never inserts an announcement.
          const {rows:[r]} = await c.query(
            `WITH stamp AS MATERIALIZED (
              SELECT floor(extract(epoch from clock_timestamp())*1000)::bigint AS at,
                     set_config('xx.source',$6,true),
                     set_config('xx.actor',$2,true),
                     set_config('xx.reason',CASE WHEN $7::integer>0 THEN 'existing reward role and eligible ' ELSE 'eligible ' END || $6,true)
            ), award AS (
              INSERT INTO member_xp(guild_id,user_id,total,last_award_at,synced_reward_level,extra)
              SELECT $1,$2,$3,CASE WHEN $6='chat' THEN at ELSE 0 END,$7,
                     CASE WHEN $6='chat' THEN '{}'::json
                          ELSE json_build_object('activityLast',json_build_object($6,at)) END
              FROM stamp
              WHERE true
              ON CONFLICT(guild_id,user_id) DO UPDATE SET
                total=least(9007199254740991,member_xp.total+excluded.total),
                last_award_at=CASE WHEN $6='chat' THEN excluded.last_award_at ELSE member_xp.last_award_at END,
                extra=CASE WHEN $6='chat' THEN member_xp.extra ELSE
                  jsonb_set(member_xp.extra::jsonb,'{activityLast}',
                    coalesce(member_xp.extra::jsonb->'activityLast','{}'::jsonb) ||
                    (excluded.extra::jsonb->'activityLast'))::json END,
                synced_reward_level=greatest(member_xp.synced_reward_level,excluded.synced_reward_level),
                updated_at=now()
              WHERE (SELECT at FROM stamp) -
                CASE WHEN $6='chat' THEN member_xp.last_award_at
                ELSE coalesce((member_xp.extra->'activityLast'->>$6)::bigint,0) END >= $4
              RETURNING total,last_award_at,synced_reward_level,extra
            ), enqueue AS (
              INSERT INTO level_announcement_outbox(guild_id,id,payload)
              SELECT $1, item->>'id', item FROM award
              CROSS JOIN json_array_elements($5::json) WITH ORDINALITY AS entries(item, ordinal)
              ORDER BY ordinal
            ) SELECT total,last_award_at,synced_reward_level,extra FROM award`,
            [g,u,amount,cooldown,JSON.stringify(announcements),source,adopted],
          );
          if (!r) return null;
          const xp = {
              ...before,
              ...r.extra,
              ...(r.synced_reward_level ? {syncedRewardLevel:r.synced_reward_level} : {}),
              total: safe(r.total, "XP"),
              last: safe(r.last_award_at, "timestamp"),
            };
          previous.xp.set(key, JSON.stringify(xp));
          return xp;
        }),
      close: async () => {
        closing = true;
        await tail;
        await Promise.all([outbox.end(),c.end()]);
      },
    };
  } catch (e) {
    closing = true;
    await Promise.allSettled([outbox.end(),c.end()]);
    throw e;
  }
}
module.exports = { openPostgres };
