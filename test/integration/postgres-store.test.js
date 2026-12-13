const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { openPostgres } = require("../../src/storage/postgres-store");
test(
  "migration, exclusive lease, concurrent cooldown awards, backup and restart",
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const base = process.env.TEST_DATABASE_URL,
      admin = new Client({ connectionString: base });
    await admin.connect();
    const schema = "bot_test_" + process.pid;
    await admin.query("CREATE SCHEMA " + schema);
    const url = new URL(base);
    url.searchParams.set("options", "-c search_path=" + schema);
    let db;
    t.after(async () => {
      await db?.close();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    });
    const seed = {
      guilds: {
        1: {
          xp: { 2: { total: "20", last: 0, note: "kept" } },
          booster: { dm: true },
          boosterState: {
            target: "9",
            pending: { 2: 123 },
            notifications: { 2: "active" },
            audit: [{ id: "3", status: "checking" }],
          },
        },
      },
      afk: {},
      extra: "a\u0000b",
    };
    db = await openPostgres(url.href, () => seed);
    await assert.rejects(
      openPostgres(url.href, () => assert.fail()),
      { code: "INSTANCE_ACTIVE" },
    );
    assert.equal(db.data.guilds["1"].xp["2"].total, 20);
    const awards = await Promise.all(
      Array.from({ length: 100 }, () => db.award("1", "2", 15, 60000)),
    );
    assert.equal(awards.filter(Boolean).length, 1);
    // Independent session sees the committed award even without any blob flush.
    assert.equal(
      (await admin.query("SELECT total FROM " + schema + ".member_xp")).rows[0]
        .total,
      "35",
    );
    await db.close();
    db = null;
    db = await openPostgres(url.href, () => assert.fail());
    assert.equal(db.data.guilds["1"].xp["2"].total, 35);
    assert.equal(db.data.guilds["1"].xp["2"].note, "kept");
    assert.deepEqual(
      db.data.guilds["1"].boosterState,
      seed.guilds["1"].boosterState,
    );
    assert.equal((await db.history("1", "2"))[0].source, "chat");
    await assert.rejects(
      admin.query("DELETE FROM " + schema + ".xp_ledger"),
      /append-only/,
    );
    assert.equal(db.data.extra, seed.extra);
    await db.close();
    db = null;
    // Normalized rows can survive outside the base JSON.
    await admin.query(`INSERT INTO ${schema}.booster_state VALUES ('61','{"booster":{"dm":true}}')`);
    await admin.query(`INSERT INTO ${schema}.booster_member VALUES ('62','9','{"since":123}')`);
    await admin.query(`INSERT INTO ${schema}.booster_kick_audit VALUES ('63',0,'{"id":"9"}')`);
    const { spawnSync } = require("node:child_process");
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `(async()=>{const db=await require("./src/storage/postgres-store").openPostgres(process.env.TEST_CRASH_URL,()=>({}));
    await db.award("1","3",17,60000);process.kill(process.pid,"SIGKILL")})()`,
      ],
      {
        cwd: require("node:path").resolve(__dirname, "../.."),
        env: { ...process.env, TEST_CRASH_URL: url.href },
      },
    );
    assert.equal(child.signal, "SIGKILL");
    db = await openPostgres(url.href, () => assert.fail());
    assert.equal(db.data.guilds["61"].booster.dm,true);
    assert.equal(db.data.guilds["62"].boosterState.pending["9"],123);
    assert.deepEqual(db.data.guilds["63"].boosterState.audit,[{id:"9"}]);
    assert.equal(db.data.guilds["1"].xp["3"].total, 17);
    await admin.query(
      "INSERT INTO " +
        schema +
        ".member_xp(guild_id,user_id,total,present) SELECT '5', i::text,i,i!=10000 FROM generate_series(1,10000) i",
    );
    const start = performance.now();
    assert.equal(await db.rank("5", "9998"), 2);
    const ms = performance.now() - start;
    t.diagnostic("SQL rank, 10k rows: " + ms.toFixed(2) + " ms");
    assert.ok(ms < 200);
    assert.equal((await db.page("5", 0)).rows[0][0], "9999");
    assert.equal(
      (await admin.query("SELECT data FROM " + schema + ".xx_pre_rows_backup"))
        .rows[0].data.guilds["1"].xp["2"].total,
      "20",
    );
    await db.close();
    db = null;
    await admin.query("SET search_path TO " + schema);
    await admin.query(
      require("node:fs").readFileSync(
        require("node:path").join(__dirname, "../../sql/rollback.sql"),
        "utf8",
      ),
    );
    assert.deepEqual(
      (await admin.query("SELECT data FROM xx_bot_state")).rows[0].data,
      seed,
    );
  },
);

test("a slow Discord reward does not stop PostgreSQL chat awards for other members", {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const admin = new Client({connectionString:process.env.TEST_DATABASE_URL});
  await admin.connect();
  const schema = "bot_chat_" + process.pid;
  await admin.query("CREATE SCHEMA " + schema);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set("options", "-c search_path=" + schema);
  let store;
  t.after(async () => { await store?.close(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); });
  const g = {xp:{"2":{total:99,last:0}},levelRewards:{1:"100"},levelMessage:"{user} reached {level}"};
  store = await openPostgres(url.href, () => ({guilds:{"1":g},afk:{}}));
  const state = store.data.guilds["1"];
  const jobs = new Map();
  const serialize = (key,fn) => {
    const work=(jobs.get(key)||Promise.resolve()).catch(()=>{}).then(fn);
    jobs.set(key,work);
    return work.finally(()=>{if(jobs.get(key)===work)jobs.delete(key);});
  };
  let started,release; const hit=new Promise(r=>started=r), gate=new Promise(r=>release=r);
  const levels=require("../../src/features/leveling/levelling");
  const award=require("../../src/features/leveling/chat-xp")({
    withXpGuild:(id,fn)=>serialize("g:"+id,fn),
    withRewardMember:(id,uid,fn)=>serialize("r:"+id+":"+uid,fn),
    ...levels, getPostgres:()=>store, queueDb:fn=>fn(),save:()=>{},getDb:()=>({}),
    fileEntry:()=>{},flushFile:()=>true,
    applyRewards:async()=>{started();await gate;return {added:[],failed:false};},
    levelAnnouncement:()=>"",
  });
  const message=id=>({guild:{id:"1",channels:{cache:new Map()}},author:{id,bot:false},
    content:"a distinct ordinary message",channel:{id:"4",send:async()=>{}},member:{roles:{cache:new Map()}}});
  const first=award(message("2"),state);
  await hit;
  const awards=Promise.all(Array.from({length:100},(_,i)=>award(message(String(i+10)),state)));
  try {
    let timer;
    await Promise.race([awards, new Promise(resolve=>{timer=setTimeout(resolve,5000);})]);
    clearTimeout(timer);
    const result=await admin.query("SELECT count(*)::int AS n FROM "+schema+".member_xp WHERE guild_id='1' AND user_id<>'2' AND total BETWEEN 15 AND 25");
    assert.equal(result.rows[0].n,100);
  } finally {release();await first;await awards;}
  await store.close();store=null;
  store=await openPostgres(url.href,()=>assert.fail());
  assert.ok(store.data.guilds["1"].xp["2"].total>99);
  assert.equal(Object.keys(store.data.guilds["1"].xp).length,101);
});

test("configured announcements commit with XP, survive restart, and acknowledge one at a time", {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const base=process.env.TEST_DATABASE_URL, admin=new Client({connectionString:base});
  await admin.connect();
  const schema="bot_level_outbox_"+process.pid;
  await admin.query("CREATE SCHEMA "+schema);
  const url=new URL(base); url.searchParams.set("options","-c search_path="+schema);
  let db;
  t.after(async()=>{await db?.close();await admin.query("DROP SCHEMA "+schema+" CASCADE");await admin.end();});
  db=await openPostgres(url.href,()=>({guilds:{},afk:{}}));
  const entry=(id)=>({id,channelId:"42",userId:"92",content:"reached level "+id});
  await assert.rejects(db.award("91","92",500,60000,[entry("1"),entry("1")]),{code:"23505"});
  assert.equal(await db.rank("91","92"),0);
  const expected=[1,2,3].map(n=>entry(String(n)));
  await db.award("91","92",500,60000,expected,0);
  assert.equal(await db.award("91","92",500,60000,[entry("unexpected")],500),null);
  assert.equal((await db.history("91","92"))[0].source,"chat");
  assert.equal((await db.history("91","92"))[0].actor,"92");
  const now=Date.now();
  await db.deferLevelAnnouncement("91","1",now+300000);
  await db.close();db=null;
  db=await openPostgres(url.href,()=>assert.fail());
  assert.equal(db.data.guilds["91"].xp["92"].total,500);
  assert.deepEqual(await db.pendingLevelAnnouncements("91",now),expected.slice(1));
  assert.equal((await db.award("91","92",10,60000,[],500,"reaction")).total,510);
  assert.equal((await db.award("91","92",5,60000,[],510,"voice")).total,515);
  assert.equal(await db.award("91","92",10,60000,[],515,"reaction"),null);
  assert.deepEqual((await db.history("91","92")).slice(0,3).map(row=>row.source),["voice","reaction","chat"]);
  await db.close();db=null;
  db=await openPostgres(url.href,()=>assert.fail());
  assert.equal(db.data.guilds["91"].xp["92"].total,515);
  assert.ok(db.data.guilds["91"].xp["92"].activityLast.voice>0);
  assert.equal(await db.award("91","92",10,60000,[],515,"reaction"),null);
  await db.acknowledgeLevelAnnouncement("91","2");
  assert.deepEqual(await db.pendingLevelAnnouncements("91",now+360000),[expected[0],expected[2]]);

  await assert.rejects(db.award("91","94",270,60000,[entry("1")],0,"chat",2),{code:"23505"});
  assert.equal((await admin.query(`SELECT total FROM ${schema}.member_xp WHERE guild_id='91' AND user_id='94'`)).rowCount,0);
  assert.equal((await db.award("91","94",270,60000,[],0,"chat",2)).syncedRewardLevel,2);
  assert.equal((await db.history("91","94"))[0].reason,"existing reward role and eligible chat");
  await db.close();db=null;
  db=await openPostgres(url.href,()=>assert.fail());
  assert.equal(db.data.guilds["91"].xp["94"].total,270);
  assert.equal(db.data.guilds["91"].xp["94"].syncedRewardLevel,2);

  // A real row lock stalls the XP writer. Delivery still uses its own connections.
  await admin.query("BEGIN");
  let pendingAward;
  try {
    await admin.query("SELECT 1 FROM "+schema+".member_xp WHERE guild_id='91' AND user_id='92' FOR UPDATE");
    pendingAward=db.award("91","92",1,0);
    let timer;
    try {
      const ready=await Promise.race([
        db.pendingLevelAnnouncements("91",now),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("outbox blocked by XP writer")),2000);}),
      ]);
      assert.deepEqual(ready,[expected[2]]);
      await db.acknowledgeLevelAnnouncement("91","3");
    } finally {clearTimeout(timer);}
  } finally {
    await admin.query("ROLLBACK");
    await pendingAward;
  }
});

test('full PostgreSQL snapshot preserves bot tables, ledger, retry metadata and sequence state', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const schema = 'bot_backup_' + process.pid; await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set('options', '-c search_path=' + schema);
  let store;
  t.after(async () => { await store?.close(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end(); });
  const event = { id: 'pending-1', channelId: '42', userId: '2', content: 'level up' };
  store = await openPostgres(url.href, () => ({ guilds: { 1: { xp: { 2: { total: 100, last: 0, custom: 'kept' } }, booster: { dm: true }, boosterState: { pending: { 2: 123 }, notifications: { 2: 'active' }, audit: [{ id: '2' }] }, pendingLevelAnnouncements: [event] } }, afk: {}, extra: { keep: true } }));
  await store.deferLevelAnnouncement('1', event.id, 987654321);
  await admin.query(`UPDATE ${schema}.member_xp SET reward_retry='false'::json WHERE guild_id='1' AND user_id='2'`);
  await admin.query(`INSERT INTO ${schema}.booster_state VALUES ('8', '{"precise":9007199254740993}')`);
  await admin.query(`INSERT INTO ${schema}.xp_ledger(guild_id,user_id,at,source,reason,delta,total)
    VALUES ('1','2','2026-01-02 03:04:05.123456+00','test','precision',1,101)`);
  await admin.query('CREATE TABLE ' + schema + '.unrelated (value text)');
  await admin.query("INSERT INTO " + schema + ".unrelated VALUES ('leave me alone')");
  const before = await admin.query('SELECT revision FROM ' + schema + '.xx_bot_state WHERE id=1');
  const snapshot = await store.exportSnapshot();
  assert.deepEqual(Object.keys(snapshot.tables).sort(), ['booster_kick_audit','booster_member','booster_state','level_announcement_outbox','member_xp','xp_ledger','xx_bot_state','xx_pre_rows_backup'].sort());
  assert.equal(snapshot.tables.xx_bot_state.length, 1);
  assert.equal(snapshot.tables.xx_pre_rows_backup.length, 1);
  assert.equal(snapshot.tables.member_xp[0].total, '100');
  const logical = require('../../src/storage/postgres-store').snapshotState({ version: 1, jsonColumns: 'text', ...snapshot });
  assert.equal(Object.hasOwn(logical.guilds['1'].xp['2'], 'rewardRetry'), false);
  assert.equal(JSON.parse(snapshot.tables.booster_state.find(row => row.guild_id === '1').data).booster.dm, true);
  assert.equal(JSON.parse(snapshot.tables.booster_member[0].data).since, 123);
  assert.equal(JSON.parse(snapshot.tables.booster_kick_audit[0].data).id, '2');
  assert.ok(snapshot.tables.xp_ledger.length);
  assert.match(snapshot.tables.xp_ledger.at(-1).at, /\.123456/);
  assert.match(snapshot.tables.booster_state.find(row => row.guild_id === '8').data, /9007199254740993/);
  assert.equal(snapshot.tables.level_announcement_outbox[0].retry_at, '987654321');
  assert.deepEqual(JSON.parse(snapshot.tables.level_announcement_outbox[0].payload), event);
  assert.equal(typeof snapshot.sequences.xp_ledger.last_value, 'string');
  assert.equal(snapshot.sequences.level_announcement_outbox.is_called, true);
  assert.deepEqual(await admin.query('SELECT revision FROM ' + schema + '.xx_bot_state WHERE id=1'), before);
  assert.equal((await admin.query('SELECT value FROM ' + schema + '.unrelated')).rows[0].value, 'leave me alone');
});

test('restore snapshot replaces bot tables atomically and rolls back invalid input', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  const schema = 'bot_restore_' + process.pid;
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set('options', '-c search_path=' + schema);
  let store;
  t.after(async () => { await store?.close(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end(); });
  const seed = { guilds: { '1': { xp: { '2': { total: 100, last: 8, custom: 'retained' } },
    booster: { dm: true }, boosterState: { pending: { '2': 456 }, audit: [{ id: '2' }] },
    pendingLevelAnnouncements: [{ id: 'restore-1', channelId: '3', content: 'level up' }] } }, afk: { x: { reason: 'away' } } };
  store = await openPostgres(url.href, () => seed);
  await store.deferLevelAnnouncement('1', 'restore-1', 987654321);
  await admin.query(`INSERT INTO ${schema}.booster_state VALUES ('8', '{"precise":9007199254740993}')`);
  await admin.query(`INSERT INTO ${schema}.xp_ledger(guild_id,user_id,at,source,reason,delta,total)
    VALUES ('1','2','2026-01-02 03:04:05.123456+00','test','precision',1,101)`);
  const original = { version: 1, jsonColumns: 'text', ...await store.exportSnapshot() };
  await admin.query('CREATE TABLE ' + schema + '.unrelated (value text)');
  await admin.query(`INSERT INTO ${schema}.unrelated VALUES ('untouched')`);
  assert.equal(await store.hasUnmanagedTables(), true);
  await store.award('1', '2', 10, 0);
  const before = await store.exportSnapshot();
  const invalid = structuredClone(original); invalid.sequences.xp_ledger.last_value = '0';
  await assert.rejects(store.restoreSnapshot(invalid), /Inconsistent PostgreSQL sequence/);
  assert.deepEqual(await store.exportSnapshot(), before);
  await assert.rejects(admin.query('DELETE FROM ' + schema + '.xp_ledger'), /append-only/);
  await store.restoreSnapshot(original);
  const restored = await store.exportSnapshot();
  assert.deepEqual(restored.tables, original.tables);
  assert.equal((await admin.query('SELECT value FROM ' + schema + '.unrelated')).rows[0].value, 'untouched');
  await admin.query(`DROP TABLE ${schema}.unrelated`);
  assert.equal(await store.hasUnmanagedTables(), false);
  await store.close(); store = null;
  store = await openPostgres(url.href, () => assert.fail());
  assert.equal(store.data.guilds['1'].xp['2'].total, 100);
  assert.equal(store.data.guilds['1'].xp['2'].custom, 'retained');
  assert.equal(store.data.guilds['1'].boosterState.pending['2'], 456);
  assert.deepEqual(store.data.afk, seed.afk);
  assert.deepEqual(await store.pendingLevelAnnouncements('1', 987654321), seed.guilds['1'].pendingLevelAnnouncements);
  await store.award('1', '2', 5, 0);
  const history = await store.history('1', '2');
  assert.equal(history[0].total, '105');
  assert.ok(BigInt(history[0].id) > BigInt(original.tables.xp_ledger.at(-1).id));
});

test('restore logical backup retains available state, XP history and queued announcements', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const schema = 'bot_restore_logical_' + process.pid; await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set('options', '-c search_path=' + schema);
  let store;
  t.after(async () => { await store?.close(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end(); });
  store = await openPostgres(url.href, () => ({ guilds: {}, afk: {} }));
  const input = { guilds: { '1': { prefix: ',', xp: { '2': { total: 88, last: 7, extra: 'kept' } },
    booster: { dm: true }, boosterState: { pending: { '2': 123 }, audit: [{ id: '2' }] },
    pendingLevelAnnouncements: [{ id: 'pending-1', retryAt: 12345, content: 'level up' }] } },
    afk: { '1-2': { reason: 'away' } }, extra: { important: true },
    xpLedger: [{ id: 'legacy-uuid', source: 'file', delta: 1 },
      { id: '5', guild_id: '1', user_id: '2', at: '2026-01-01T00:00:00.000Z', source: 'chat', actor: null, reason: 'test', delta: '88', total: '88', undo_of: null }] };
  await store.restoreLogical(input);
  await store.close(); store = null;
  store = await openPostgres(url.href, () => assert.fail());
  assert.equal(store.data.guilds['1'].xp['2'].total, 88);
  assert.equal(store.data.guilds['1'].xp['2'].extra, 'kept');
  assert.deepEqual(store.data.xpLedger, input.xpLedger.slice(0, 1));
  assert.equal((await store.history('1', '2'))[0].id, '5');
  assert.deepEqual(await store.pendingLevelAnnouncements('1', 12345), input.guilds['1'].pendingLevelAnnouncements);
  assert.equal(store.data.guilds['1'].boosterState.pending['2'], 123);
  assert.deepEqual(store.data.afk, input.afk);
  assert.deepEqual(store.data.extra, input.extra);
  const before = await store.exportSnapshot();
  const invalid = structuredClone(input);
  invalid.guilds['1'].pendingLevelAnnouncements.push(invalid.guilds['1'].pendingLevelAnnouncements[0]);
  await assert.rejects(store.restoreLogical(invalid), { code: '23505' });
  assert.deepEqual(await store.exportSnapshot(), before);
  await assert.rejects(admin.query('DELETE FROM ' + schema + '.xp_ledger'), /append-only/);
  assert.equal((await store.award('1', '2', 1, 0)).total, 89);
  assert.equal((await store.history('1', '2'))[0].id, '6');
});

test('restored XP is visible to rank and leaderboard in the same server', {
  skip: !process.env.TEST_DATABASE_URL, timeout: 30000,
}, async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawn } = require('node:child_process');
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  const schema = 'bot_restore_rank_' + process.pid;
  await admin.query('CREATE SCHEMA ' + schema);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-restore-rank-'));
  const seed = path.join(dir, 'seed.json');
  fs.writeFileSync(seed, JSON.stringify({ guilds: { '100000000000000011': {
    xp: { '100000000000000019': { total: 200, last: 7 } }
  } }, afk: {} }));
  t.after(async () => {
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const root = path.resolve(__dirname, '../..');
  const proc = spawn(process.execPath, ['--require', path.join(root, 'test/fixtures/restore-rank-preload.fixture'), 'index.js'], {
    cwd: root, env: { ...process.env, DATABASE_URL: url.href, CONFIG_PATH: seed,
      BOT_OWNER_ID: '100000000000000019', PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', chunk => { output += chunk; });
  proc.stderr.on('data', chunk => { output += chunk; });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 20000);
  try {
    const result = await new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', (code, signal) => resolve({ code, signal }));
    });
    assert.equal(result.signal, null, output);
    assert.equal(result.code, 0, output);
    assert.match(output, /RESTORED_RANK_AND_LEADERBOARD_OK/);
  } finally { clearTimeout(timer); if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); }
});
