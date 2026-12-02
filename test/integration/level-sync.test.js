const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Collection, PermissionFlagsBits: P } = require("discord.js");
const { LevelSyncError, syncLevelRoles } = require("../../src/features/leveling/level-sync");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "level-sync-"));
process.env.CONFIG_PATH = path.join(dir, "config.json");
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { client, G, cumulative, levelOf } = require("../../index");

const rewards = { 5: "bronze", 25: "silver", 26: "gold" };
const mockGuild = (id = "42") => ({ id, name: "Orbit", channels: { cache: new Collection() },
  roles: { cache: new Map(Object.values(rewards).map((role) => [role, { id: role }])) } });
const member = (id, roles, bot = false) => ({ user: { id: String(id), bot }, roles });

test("17,000 members are scanned sequentially in at most 1,000 per page before a single write", async () => {
  const guild = mockGuild(), state = { levelRewards: { ...rewards }, xp: { 2: { total: cumulative(30) + 90, last: 10, note: "existing" } } };
  let calls = 0, writes = 0, active = 0;
  const sync = () => syncLevelRoles({ guild, cumulative, getState: () => state,
    listPage: async ({ limit, after }) => {
      assert.equal(limit, 1000);
      assert.equal(++active, 1);
      calls++;
      await new Promise(setImmediate);
      active--;
      const start = Number(after) + 1;
      return Array.from({ length: Math.max(0, Math.min(1000, 17001 - start)) }, (_, i) => {
        const n = start + i;
        return member(n, n <= 3 ? ["bronze", "silver"] : ["bronze"], n === 3);
      });
    },
    commit: (g, next) => { assert.equal(calls % 18, 0); writes++; g.xp = next; },
  });
  assert.deepEqual(await sync(), { scanned: 17000, matched: 16999, raised: 16998, rewardHistory: 16999 });
  assert.equal(calls, 18); // an empty terminator is required after the last full page
  assert.equal(writes, 1);
  assert.equal(levelOf(state.xp[1].total).level, 25);
  assert.deepEqual(state.xp[2], { total: cumulative(30) + 90, last: 10, note: "existing", syncedRewardLevel: 25 });
  assert.equal(state.xp[3], undefined);
  assert.equal((await sync()).raised, 0);
  assert.equal(writes, 1);
});

test("scan failure or a changed reward mapping aborts before writing; preview is read-only", async () => {
  const state = { levelRewards: { ...rewards }, xp: {} };
  const opts = { guild: mockGuild(), cumulative, getState: () => state, commit: () => assert.fail("unexpected write") };
  const page = Array.from({ length: 1000 }, (_, i) => member(i + 1, ["silver"]));
  await assert.rejects(syncLevelRoles({ ...opts, listPage: async ({ after }) => {
    if (after === "0") return page;
    throw new Error("REST unavailable");
  } }), /unavailable/);
  await assert.rejects(syncLevelRoles({ ...opts, listPage: async () => page }), LevelSyncError);
  await assert.rejects(syncLevelRoles({ ...opts, listPage: async () => {
    delete state.levelRewards[25];
    state.levelRewards[20] = "silver";
    return [member(1, ["silver"])];
  } }), /configuration changed/);
  const result = await syncLevelRoles({ ...opts, preview: true, listPage: async () => [member(1, ["silver"])] });
  assert.equal(result.raised, 1);
  assert.deepEqual(state.xp, {});
});

test("mapping requires unique roles per level", async () => {
  const state = { levelRewards: { ...rewards, 27: "gold" }, xp: {} };
  await assert.rejects(syncLevelRoles({ guild: mockGuild(), cumulative, getState: () => state,
    listPage: () => assert.fail("ambiguous mapping must be rejected before requests"),
    commit: () => assert.fail("unexpected write"),
  }), /both level 26 and level 27/);
});

test("XP gained during the REST scan is preserved, and everyone is never a reward role", async () => {
  const guild = mockGuild();
  const state = { levelRewards: { ...rewards }, xp: { 1: { total: 1, last: 1 } } };
  const opts = { guild, cumulative, getState: () => state, commit: (g, next) => { g.xp = next; } };
  const result = await syncLevelRoles({ ...opts, listPage: async () => {
    state.xp[1] = { total: cumulative(25) + 800, last: 500 };
    return [member(1, ["silver"])];
  } });
  assert.equal(result.raised, 0);
  assert.deepEqual(state.xp[1], { total: cumulative(25) + 800, last: 500, syncedRewardLevel: 25 });
  state.levelRewards[1] = guild.id;
  await assert.rejects(syncLevelRoles({ ...opts, listPage: async () => assert.fail("invalid mapping made an API request") }), /invalid/);
});

test("prefix dispatch requires Manage Server, saves XP, and awards the next tier without backfilling old roles", async (t) => {
  const guild = mockGuild("43"), cfg = G(guild.id);
  cfg.levelRewards = { ...rewards };
  cfg.prefix = ",";
  cfg.leveling = true;
  const user = { id: "900", username: "Nina" };
  const assigned = [], announced = [], feedback = [];
  let manager = false, requests = 0;
  const msg = {
    guild, author: user, mentions: { users: new Collection() }, attachments: new Collection(),
    client: { rest: { get: async (route, options) => {
      assert.equal(route, "/guilds/43/members");
      assert.equal(options.query.get("limit"), "1000");
      requests++;
      return [member(user.id, ["silver"])];
    } } },
    channel: { id: "50", send: async (p) => announced.push(p) },
    member: { permissions: { has: (p) => p === P.ManageGuild && manager }, roles: {
      cache: new Map([["silver", true]]), add: async (id) => assigned.push(id),
    } },
    reply: async (p) => { feedback.push(p); return { edit: async () => {}, delete: async () => {} }; },
  };
  const dispatch = client.listeners("messageCreate")[0];
  await dispatch({ ...msg, content: ",levelling sync" });
  assert.equal(requests, 0);
  manager = true;
  await dispatch({ ...msg, content: ",levelling sync preview" });
  assert.equal(cfg.xp[user.id], undefined);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("write failed"), { code: "EIO" }); });
  await dispatch({ ...msg, content: ",levelling sync" });
  assert.equal(cfg.xp[user.id], undefined);
  assert.equal(fs.existsSync(process.env.CONFIG_PATH), false);
  fs.renameSync = rename;
  await dispatch({ ...msg, content: ",levelling sync" });
  assert.equal(cfg.xp[user.id].total, cumulative(25));
  assert.equal(JSON.parse(fs.readFileSync(process.env.CONFIG_PATH)).guilds[guild.id].xp[user.id].total, cumulative(25));
  assert.ok(feedback.at(-1).files[0].attachment.length);
  assert.deepEqual(assigned, []);
  cfg.xp[user.id].total = cumulative(26) - 1;
  await dispatch({ ...msg, content: "hello" });
  assert.equal(levelOf(cfg.xp[user.id].total).level, 26);
  assert.deepEqual(assigned, ["gold"]);
  assert.equal(announced.length, 1);
  assert.match(announced[0].content, /^<@900> reached level \*\*26\*\*/);
  assert.match(announced[0].content, /you earned <@&gold>/);
  assert.deepEqual(announced[0].allowedMentions, { parse: [] });
  assert.equal(announced[0].embeds, undefined);

  // A Discord failure must be retried even if no other level is reached.
  const userXp = cfg.xp[user.id];
  userXp.last = 0;
  userXp.total = cumulative(26) - 1;
  const add = msg.member.roles.add;
  msg.member.roles.add = async () => { throw Object.assign(new Error("missing permissions"), { code: 50013 }); };
  await dispatch({ ...msg, content: "another message" });
  assert.equal(userXp.rewardRetry, true);
  assert.doesNotMatch(announced.at(-1).content, /earned/);
  msg.member.roles.add = add;
  userXp.last = 0;
  await dispatch({ ...msg, content: "next message" });
  assert.equal(userXp.rewardRetry, undefined);
  assert.match(announced.at(-1).content, /you earned <@&gold>/);
});

test("levelreward map registers an existing Discord role without querying or editing members", async () => {
  const { cmds } = require("../../index");
  const guild = mockGuild("44");
  const roleId = "100000000000000001";
  guild.roles.cache.set(roleId, { id: roleId, name: "Level 25" });
  guild.members = { fetch: async () => assert.fail("mapping should not access members") };
  const cmd = cmds.get("levelreward");
  const m = { guild, author: { username: "Moderator" }, content: ",levelreward map", reply: async () => ({}) };
  await cmd.fn(m, ["map", "25", `<@&${roleId}>`], ",");
  await cmd.fn(m, ["map", "1", `<@&${roleId}>`], ",");
  assert.deepEqual(G(guild.id).levelRewards, { 25: roleId });
});

test("sync accepts safely numeric legacy XP and fails on an undersized roster",async()=>{
  const guild=mockGuild();guild.memberCount=2;
  const state={levelRewards:rewards,xp:{1:{total:"500000"}}};
  const options={guild,cumulative,getState:()=>state,listPage:async()=>[member(1,["bronze"])],commit:(_,next)=>{state.xp=next}};
  await assert.rejects(syncLevelRoles(options),/incomplete/i);
  guild.memberCount=1;await syncLevelRoles(options);assert.equal(Number(state.xp[1].total),500000);
});
