const { Client } = require("pg");

const safe = (v, label) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid stored "+label);
  return n;
};
const keyOf = (g,u) => g+":"+u;
function split(data) {
  const guilds={}, xp=new Map(), boosters=new Map();
  for(const [g,record] of Object.entries(data.guilds||{})){
    const {xp:rows,booster,boosterState,...rest}=record;
    guilds[g]=rest;
    if(booster || boosterState) boosters.set(g,JSON.stringify({booster,boosterState}));
    for(const [u,row] of Object.entries(rows||{})){
      if(!/^\d{1,20}$/.test(g)||!/^\d{1,20}$/.test(u)) throw new Error("Invalid XP record ID");
      xp.set(keyOf(g,u),JSON.stringify({...row,total:safe(row.total,"XP"),last:safe(row.last??0,"last award")}));
    }
  }
  return {base:{...data,guilds},xp,boosters};
}
const schema=`
CREATE TABLE IF NOT EXISTS xx_bot_state(id integer PRIMARY KEY CHECK(id=1),data json NOT NULL,revision bigint NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS xx_pre_rows_backup(id integer PRIMARY KEY,data json NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS member_xp(guild_id text NOT NULL,user_id text NOT NULL,total bigint NOT NULL CHECK(total BETWEEN 0 AND 9007199254740991),
 last_award_at bigint NOT NULL DEFAULT 0,synced_reward_level integer NOT NULL DEFAULT 0,reward_retry json,extra json NOT NULL DEFAULT '{}',
 updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,user_id));
ALTER TABLE member_xp ADD COLUMN IF NOT EXISTS present boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS xp_rank_order ON member_xp(guild_id,total DESC,user_id);
CREATE TABLE IF NOT EXISTS booster_state(guild_id text PRIMARY KEY,data json NOT NULL);
`;
async function openPostgres(connectionString,seed,{onLost}={}){
  const c=new Client({connectionString,connectionTimeoutMillis:5000,statement_timeout:30000});
  let closing=false,lost=false,tail=Promise.resolve();
  c.on("error",()=>{if(!closing && !lost){lost=true;onLost?.()}});
  c.on("end",()=>{if(!closing && !lost){lost=true;onLost?.()}});
  const run=fn=>{const job=tail.then(fn);tail=job.catch(()=>{});return job};
  const tx=async fn=>{await c.query("BEGIN");try{const v=await fn();await c.query("COMMIT");return v}catch(e){await c.query("ROLLBACK").catch(()=>{});throw e}};
  let previous={xp:new Map(),boosters:new Map()};
  async function persist(parts){
    const changed=[];
    for(const [key,val] of parts.xp){
      if(previous.xp.get(key)===val) continue;
      const [g,u]=key.split(":"),{total,last,syncedRewardLevel=0,rewardRetry,...extra}=JSON.parse(val);
      changed.push({g,u,total,last,floor:safe(syncedRewardLevel,"reward level"),retry:rewardRetry,present:!extra.leftAt,extra});
    }
    if(changed.length) await c.query(`INSERT INTO member_xp(guild_id,user_id,total,last_award_at,synced_reward_level,reward_retry,present,extra)
      SELECT g,u,total,last,floor,retry,present,extra FROM json_to_recordset($1::json) AS t(g text,u text,total bigint,last bigint,floor int,retry json,present boolean,extra json)
      ON CONFLICT(guild_id,user_id) DO UPDATE SET total=excluded.total,last_award_at=excluded.last_award_at,
      synced_reward_level=excluded.synced_reward_level,reward_retry=excluded.reward_retry,present=excluded.present,extra=excluded.extra,updated_at=now()`,[JSON.stringify(changed)]);
    const removed=[...previous.xp.keys()].filter(k=>!parts.xp.has(k)).map(k=>k.split(":"));
    if(removed.length) await c.query("DELETE FROM member_xp WHERE (guild_id,user_id) IN (SELECT r->>0,r->>1 FROM json_array_elements($1) r)",[JSON.stringify(removed)]);
    for(const [g,v] of parts.boosters) if(previous.boosters.get(g)!==v)
      await c.query("INSERT INTO booster_state VALUES($1,$2) ON CONFLICT(guild_id) DO UPDATE SET data=excluded.data",[g,v]);
    for(const g of previous.boosters.keys()) if(!parts.boosters.has(g)) await c.query("DELETE FROM booster_state WHERE guild_id=$1",[g]);
    await c.query("UPDATE xx_bot_state SET data=$1,revision=revision+1 WHERE id=1",[JSON.stringify(parts.base)]);
  }
  try{
    await c.connect();
    if(!(await c.query("SELECT pg_try_advisory_lock(761029476210::bigint) AS ok")).rows[0].ok)
      throw Object.assign(new Error("Another bot instance holds the database lease"),{code:"INSTANCE_ACTIVE"});
    const data=await tx(async()=>{
      await c.query(schema);
      let row=(await c.query("SELECT data FROM xx_bot_state WHERE id=1")).rows[0];
      if(!row){row={data:seed()};await c.query("INSERT INTO xx_bot_state(id,data) VALUES(1,$1)",[JSON.stringify(row.data)])}
      const backup=await c.query("INSERT INTO xx_pre_rows_backup(id,data) SELECT id,data FROM xx_bot_state WHERE id=1 ON CONFLICT DO NOTHING");
      if(backup.rowCount){const parts=split(row.data);await persist(parts);row.data=parts.base}
      for(const r of (await c.query("SELECT * FROM member_xp")).rows){
        const g=(row.data.guilds[r.guild_id]??={}); (g.xp??={})[r.user_id]={...r.extra,total:safe(r.total,"XP"),last:safe(r.last_award_at,"award timestamp"),
          ...(r.synced_reward_level?{syncedRewardLevel:r.synced_reward_level}:{}),...(r.reward_retry?{rewardRetry:r.reward_retry}:{})};
      }
      for(const r of (await c.query("SELECT * FROM booster_state")).rows) Object.assign(row.data.guilds[r.guild_id],r.data);
      return row.data;
    });
    previous=split(data);
    return {data,
      write:state=>run(async()=>{const parts=split(state);await tx(()=>persist(parts));previous=parts}),
      rank:(g,u)=>run(async()=>Number((await c.query(`SELECT pos FROM (SELECT user_id,row_number() OVER (ORDER BY total DESC,user_id) pos
        FROM member_xp WHERE guild_id=$1 AND present AND total>0) ranked WHERE user_id=$2`,[g,u])).rows[0]?.pos||0)),
      page:(g,offset)=>run(async()=>{
        const total=Number((await c.query("SELECT count(*) n FROM member_xp WHERE guild_id=$1 AND present AND total>0",[g])).rows[0].n);
        const start=Math.min(Math.max(0,offset),Math.max(0,Math.floor((total-1)/10)*10));
        const {rows}=await c.query("SELECT user_id,total FROM member_xp WHERE guild_id=$1 AND present AND total>0 ORDER BY total DESC,user_id LIMIT 10 OFFSET $2",[g,start]);
        return {total,rows:rows.map(r=>[r.user_id,{total:Number(r.total)}])};
      }),
      award:(g,u,amount,cooldown)=>run(async()=>{
        safe(amount,"award");safe(cooldown,"cooldown");
        const {rows:[r]}=await c.query(`INSERT INTO member_xp(guild_id,user_id,total,last_award_at)
          VALUES($1,$2,$3,floor(extract(epoch from clock_timestamp())*1000)::bigint)
          ON CONFLICT(guild_id,user_id) DO UPDATE SET total=least(9007199254740991,member_xp.total+excluded.total),
          last_award_at=excluded.last_award_at,updated_at=now() WHERE excluded.last_award_at-member_xp.last_award_at >= $4
          RETURNING total,last_award_at`,[g,u,amount,cooldown]);
        if(!r)return null;
        const key=keyOf(g,u),xp={...JSON.parse(previous.xp.get(key)||"{}"),total:safe(r.total,"XP"),last:safe(r.last_award_at,"timestamp")};
        previous.xp.set(key,JSON.stringify(xp)); return xp;
      }),
      close:async()=>{closing=true;await tail;await c.end()}
    };
  }catch(e){closing=true;await c.end().catch(()=>{});throw e}
}
module.exports={openPostgres};
