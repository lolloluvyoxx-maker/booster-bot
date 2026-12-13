const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const adminDir=fs.mkdtempSync(path.join(os.tmpdir(),"booster-admin-"));
process.env.CONFIG_PATH=path.join(adminDir,"config.json");
process.on("exit",()=>fs.rmSync(adminDir,{recursive:true,force:true}));
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { AuditLogEvent: AL, ChannelType, Collection, GuildBanManager, PermissionFlagsBits: P, Routes } = require("discord.js");
const { client, cmds, G, cumulative, levelOf, runPingOnJoin } = require("../../index");
const { parseModStats, parseXpRows } = require("../../src/shared/leaderboard-import");

const ALEX = "100000000000000001", NINA = "100000000000000002", OTHER = "100000000000000003";
const ROLE = "100000000000000004", CHAN = "100000000000000005";
client.user = { id: "100000000000000099" };
let seq = 0;
function fixture(content = "") {
  const members = new Collection();
  const guild = {
    id: String(100_000 + ++seq), name: "Orbit", memberCount: 2, ownerId: OTHER,
    members: {
      cache: members, me: {},
      fetch: async (id) => typeof id === "string" ? members.get(id) : members,
      search: async () => new Collection(),
    },
    channels: { cache: new Collection() }, roles: { cache: new Collection() },
  };
  for (const [id, name] of [[ALEX, "Alex"], [NINA, "Nina"]]) {
    members.set(id, {
      id, guild, displayName: name, user: { id, username: name, displayAvatarURL: () => null },
      roles: { highest: { position: 1 }, cache: new Collection() },
      permissions: { has: () => true },
    });
  }
  const replies = [];
  const author = members.get(ALEX).user;
  const fakeClient = { user: client.user, users: { fetch: async (id) => members.get(id)?.user } };
  const msg = {
    content, guild, client: fakeClient, member: members.get(ALEX), author,
    mentions: { users: new Collection() }, embeds: [], attachments: new Collection(),
    channel: { id: CHAN, name: "general", sendTyping: async () => {}, messages: {} },
    reply: async (payload) => { replies.push(payload); return { delete: async () => {} }; },
    fetchReference: async () => { throw new Error("no source"); },
  };
  const source = (data) => {
    msg.reference = { messageId: "123" };
    msg.fetchReference = async () => ({ author: { id: OTHER, username: "OtherBot", bot: true },
      url: "https://discord.com/channels/1/2/3", embeds: [], attachments: new Collection(), ...data });
  };
  const run = (name, ...args) => {
    msg.content = "," + [name, ...args].join(" ");
    return cmds.get(name).fn(msg, args, ",");
  };
  return { members, guild, msg, replies, source, run, cfg: G(guild.id) };
}

test("mod parser handles ranks, inline/field counts, thousands, zero, and summaries", () => {
  const rows = parseModStats([
    "Moderator stats", `#1 <@${ALEX}> — 1,234 actions`, "3 bans · 2 kicks",
    "Nina: 0 actions", "3. Cora — 14 cases | warn 3", "Total cases: 1,258",
  ]);
  assert.deepEqual(rows, [
    { name: "@id_" + ALEX, n: 1234, types: { ban: 3, kick: 2, imported: 1229 } },
    { name: "Nina", n: 0, types: {} },
    { name: "Cora", n: 14, types: { warn: 3, imported: 11 } },
  ]);
});

test("modread overwrites idempotently, rejects conflicts, and leaves local actions intact", async () => {
  const f = fixture();
  f.cfg.cases.push({ modId: ALEX, type: "warn" });
  f.source({ content: `<@${ALEX}> — 10 actions\nNina: 2 actions` });
  await f.run("modread");
  await f.run("modstats", "read");
  assert.deepEqual(Object.values(f.cfg.modImport).map((r) => r.n), [10, 2]);
  assert.equal(f.cfg.cases.length, 1);
  const first = await f.run("modstats");
  assert.ok(first);
  assert.equal(f.replies.at(-1).files[0].name, "modstats.png");
  f.source({ content: `<@${ALEX}> — 999 actions\nAlex: 3 actions\nNina: 0 actions` });
  await f.run("modread");
  assert.equal(f.cfg.modImport[ALEX].n, 10);
  assert.equal(f.cfg.modImport[NINA].n, 0);
  await f.run("modread", "set", ALEX, "4abc");
  assert.equal(f.cfg.modImport[ALEX].n, 10);

  // Bad explicit input must never fall back to whatever bot message is newest.
  f.msg.channel.messages.fetch = async () => assert.fail("invalid link should not trigger fetch");
  await f.run("modread", "https://discord.com/channels/9999/9999/9999");
  assert.equal(f.cfg.modImport[ALEX].n, 10);
});

test("modread reads a rendered modstats screenshot using the installed OCR model", { timeout: 20_000 }, async (t) => {
  const source = fixture();
  source.cfg.modImport[ALEX] = { n: 31, types: { ban: 10, kick: 21 } };
  source.cfg.modImport[NINA] = { n: 8, types: { warn: 8 } };
  await source.run("modstats");
  const png = source.replies.at(-1).files[0].attachment;
  t.mock.method(global, "fetch", async (url) => {
    assert.equal(new URL(url).hostname, "cdn.discordapp.com");
    return new Response(png, { headers: { "content-type": "image/png" } });
  });
  const target = fixture();
  target.source({ attachments: new Collection([["file", {
    name: "modstats.png", url: "https://cdn.discordapp.com/attachments/1/2/modstats.png",
  }]]) });
  await target.run("modread");
  assert.equal(target.cfg.modImport[ALEX]?.n, 31);
  assert.equal(target.cfg.modImport[NINA]?.n, 8);
  assert.equal(target.cfg.modImport[ALEX]?.types.kick, 21);
});

test("live moderator stats count a human kick once and classify timeout dates at the event", async () => {
  const f = fixture();
  const audit = client.listeners("guildAuditLogEntryCreate")[0];
  const input = { action: AL.MemberKick, executorId: ALEX, executor: { bot: false }, id: "kick-1" };
  await audit(input, f.guild);
  await audit(input, f.guild);
  await audit({ ...input, id: "kick-bot", executor: { bot: true } }, f.guild);
  await audit({ ...input, id: "timeout-1", action: AL.MemberUpdate, createdTimestamp: Date.parse("2024-01-01"),
    changes: [{ key: "communication_disabled_until", new: "2024-01-02" }] }, f.guild);
  await audit({ ...input, id: "timeout-2", action: AL.MemberUpdate,
    changes: [{ key: "communication_disabled_until", old: "2024-01-02" }] }, f.guild);
  assert.deepEqual(f.cfg.modLive[ALEX].types, { kick: 1, timeout: 1, untimeout: 1 });
  assert.equal(f.cfg.modLive[ALEX].n, 3);
});

test("XP preview never writes, apply rejects conflicts and exports actual level roles", async () => {
  const f = fixture();
  const nina = f.members.get(NINA);
  nina.roles.cache.set(ROLE, { id: ROLE, name: "Gold" });
  f.cfg.levelRewards[3] = ROLE;
  f.source({ content: `<@${ALEX}> | level 2 | progress 30\nNina | total XP 700\n<@${NINA}> | total XP 1,000` });
  await f.run("lbread");
  assert.deepEqual(f.cfg.xp, {});
  await f.run("lbread", "apply");
  assert.equal(f.cfg.xp[ALEX].total, cumulative(2) + 30);
  assert.equal(f.cfg.xp[NINA], undefined);
  await f.run("lbread", "roles");
  assert.equal(f.cfg.xp[NINA], undefined);
  await f.run("lbread", "roles", "apply");
  assert.equal(f.cfg.xp[NINA].total, cumulative(3));
  f.source({ content: "Nina | level 2" });
  await f.run("lbread", "apply");
  assert.equal(f.cfg.xp[NINA].total, cumulative(3));
  f.source({content:`<@${ALEX}> | total XP 1`});
  await f.run("lbread","apply");
  assert.equal(f.cfg.xp[ALEX].total,cumulative(2)+30);
  let csv; f.msg.author.send=async p=>{csv=p.files[0].attachment.toString()};
  await f.run("lbread", "export");
  assert.equal(f.replies.at(-1).files,undefined);
  assert.ok(csv.includes(`"${NINA}","Nina","${cumulative(3)}","3","Gold","3"`));
  assert.ok(csv.includes(`"${ALEX}","Alex","${cumulative(2) + 30}","2","",""`));
  assert.equal(parseXpRows(["Name | level 2 | XP 10 | progress 20"]).invalid.length, 1);
  let total = 0;
  for (let n = 0; n <= 1000; n++) {
    assert.equal(cumulative(n), total);
    assert.deepEqual(levelOf(total), { level: n, into: 0 });
    total += 5 * n * n + 50 * n + 100;
  }
});

test("join welcome pings only the member and falls back to text when an attachment is rejected", async () => {
  const f = fixture();
  const mem = f.members.get(NINA);
  const channel = { id: CHAN, isSendable: () => true, permissionsFor: () => ({ has: () => true }) };
  const sends = [];
  channel.send = async (payload) => {
    sends.push(payload);
    if (payload.files) throw Object.assign(new Error("Missing permissions"), { code: 50013 });
  };
  f.guild.channels.cache.set(CHAN, channel);
  const result = await runPingOnJoin(mem, { channelIds: [CHAN, "removed", CHAN], card: true,
    ghost: false, message: "hello {username}, @everyone" });
  assert.deepEqual(result.sent, [CHAN]);
  assert.deepEqual(result.failed, ["removed"]);
  assert.deepEqual(result.plain, [CHAN]);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].content, `<@${NINA}> hello Nina, @everyone`);
  assert.deepEqual(sends[1].allowedMentions, { parse: [], users: [NINA] });
});

test("ghost join sends and deletes the welcome without posting a second message", async () => {
  const f = fixture();
  const calls = [];
  f.guild.channels.cache.set(CHAN, {
    isSendable: () => true,
    send: async (payload) => {
      calls.push(payload);
      return { delete: async () => calls.push("delete") };
    },
  });
  f.cfg.pingOnJoin = { enabled: true, channelIds: [CHAN], card: false, ghost: true, message: "Welcome {user}" };
  await client.listeners("guildMemberAdd")[0](f.members.get(NINA));
  assert.deepEqual(calls, [
    { content: `Welcome <@${NINA}>`, allowedMentions: { parse: [], users: [NINA] } },
    "delete",
  ]);
});

test("ghost join deletes the delivered welcome with or without the card", async () => {
  const f = fixture();
  const other = "100000000000000006";
  const deleted = [];
  for (const id of [CHAN, other]) {
    f.guild.channels.cache.set(id, {
      isSendable: () => true,
      permissionsFor: () => ({ has: () => true }),
      send: async (payload) => {
        if (id === other && payload.files) throw Object.assign(new Error("Attachment rejected"), { code: 40005 });
        return { delete: async () => { deleted.push([id, payload]); } };
      },
    });
  }

  const result = await runPingOnJoin(f.members.get(NINA), {
    channelIds: [CHAN, other], card: true, ghost: true, message: "Welcome {user}",
  });

  assert.deepEqual(new Set(result.sent), new Set([CHAN, other]));
  assert.deepEqual(result.plain, [other]);
  assert.deepEqual(result.ghostLeft, []);
  assert.equal(deleted.length, 2);
  for (const [id, payload] of deleted) {
    assert.equal(payload.content, `Welcome <@${NINA}>`);
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [NINA] });
    assert.equal(payload.files?.[0].name, id === CHAN ? "welcome.png" : undefined);
  }
});

test("ghost join reports a welcome left behind when Discord refuses deletion", async () => {
  const f = fixture();
  let sends = 0;
  f.guild.channels.cache.set(CHAN, {
    isSendable: () => true,
    send: async () => {
      sends++;
      return { delete: async () => { throw Object.assign(new Error("Missing permissions"), { code: 50013 }); } };
    },
  });
  const result = await runPingOnJoin(f.members.get(NINA), {
    channelIds: [CHAN], card: false, ghost: true, message: "Welcome {user}",
  });
  assert.deepEqual(result.sent, [CHAN]);
  assert.deepEqual(result.ghostLeft, [CHAN]);
  assert.deepEqual(result.failed, []);
  assert.equal(sends, 1);
});

test("live join welcome does not wait for an existing member's level roles", async () => {
  const f = fixture();
  const mem = f.members.get(NINA);
  const sends = [];
  f.guild.channels.cache.set(CHAN, { isSendable: () => true, send: async (payload) => sends.push(payload) });
  f.cfg.pingOnJoin = { enabled: true, channelIds: [CHAN], card: false, ghost: false, message: "Welcome {user}" };
  f.cfg.levelRewards = { 1: ROLE };
  f.cfg.xp[NINA] = { total: 100, leftAt: 1 };
  let release, started;
  const gate = new Promise((resolve) => { release = resolve; });
  const roleStarted = new Promise((resolve) => { started = resolve; });
  mem.roles.add = async () => { started(); await gate; };
  const join = client.listeners("guildMemberAdd")[0](mem);
  try {
    await roleStarted;
    assert.deepEqual(sends.map((payload) => payload.content), [`Welcome <@${NINA}>`]);
  } finally {
    release();
    await join;
  }
  assert.equal(sends.length, 1);
});

test("live join welcome is still sent when XP storage fails", async (t) => {
  const f = fixture();
  const sends = [];
  f.guild.channels.cache.set(CHAN, { isSendable: () => true, send: async (payload) => sends.push(payload) });
  f.cfg.pingOnJoin = { enabled: true, channelIds: [CHAN], card: false, ghost: false, message: "Welcome {user}" };
  f.cfg.xp[NINA] = { total: 100, leftAt: 1 };
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("Storage unavailable"), { code: "EIO" }); });
  await assert.rejects(client.listeners("guildMemberAdd")[0](f.members.get(NINA)), /Storage write failed/);
  assert.deepEqual(sends.map((payload) => payload.content), [`Welcome <@${NINA}>`]);
});

test("join welcome fetches an uncached channel without blocking a cached one", async () => {
  const f = fixture();
  const sends = [];
  const channel = (id) => ({
    id, isSendable: () => true, send: async (payload) => sends.push([id, payload.content]),
  });
  f.guild.channels.cache.set(CHAN, channel(CHAN));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetched = [];
  f.guild.channels.fetch = async (id) => {
    fetched.push(id);
    if (id !== OTHER) throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
    await gate;
    return channel(id);
  };
  const welcome = runPingOnJoin(f.members.get(NINA), {
    channelIds: [OTHER, ROLE, CHAN, OTHER], card: false, ghost: false, message: "Welcome {user}",
  });
  try {
    await new Promise(setImmediate);
    assert.deepEqual(sends, [[CHAN, `Welcome <@${NINA}>`]]);
  } finally {
    release();
  }
  const result = await welcome;
  assert.deepEqual(fetched, [OTHER, ROLE]);
  assert.deepEqual(result.sent, [CHAN, OTHER]);
  assert.deepEqual(result.failed, [ROLE]);
  assert.deepEqual(sends, [[CHAN, `Welcome <@${NINA}>`], [OTHER, `Welcome <@${NINA}>`]]);
});

test("pingonjoin config resolves uncached IDs and still checks permissions", async () => {
  const f = fixture();
  let allow = false;
  f.guild.channels.fetch = async (id) => ({
    id, isSendable: () => true, permissionsFor: () => ({ has: () => allow }),
  });
  await f.run("pingonjoin", "channel", CHAN);
  assert.deepEqual(f.cfg.pingOnJoin.channelIds, []);
  allow = true;
  await f.run("pingonjoin", "channel", CHAN);
  assert.deepEqual(f.cfg.pingOnJoin.channelIds, [CHAN]);
  await f.run("pingonjoin", "on");
  assert.equal(f.cfg.pingOnJoin.enabled, true);
});

test("long welcome templates keep the member mention after Discord's text limit is applied", async () => {
  const f = fixture();
  const sends = [];
  f.guild.name = "x".repeat(100);
  f.guild.channels.cache.set(CHAN, { isSendable: () => true, send: async (payload) => sends.push(payload) });
  await runPingOnJoin(f.members.get(NINA), {
    channelIds: [CHAN], card: false, ghost: false, message: "{server}".repeat(21) + " {user}",
  });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].content.length, 2000);
  assert.ok(sends[0].content.startsWith(`<@${NINA}> `));
});

test("ban requests deletion of the target's messages in the same Discord request", async (t) => {
  const f = fixture();
  const target = f.members.get(NINA);
  f.msg.member.roles.highest.position = 2;
  target.bannable = true;
  f.guild.members.fetch = async ({ user }) => f.members.get(user);
  t.mock.method(client.users, "fetch", async (id) => f.members.get(id)?.user);
  const put = t.mock.method(client.rest, "put", async () => {});
  const bans = new GuildBanManager({ ...f.guild, client });
  f.guild.members.ban = bans.create.bind(bans);

  await f.run("ban", NINA, "spam");

  assert.equal(put.mock.callCount(), 1);
  assert.deepEqual(put.mock.calls[0].arguments, [
    Routes.guildBan(f.guild.id, NINA),
    { body: { delete_message_seconds: 604800 }, reason: "Alex: spam" },
  ]);
  assert.equal(f.cfg.cases[0]?.userId, NINA);
});

test("case tools keep unrelated cases, and deleting a case leaves its sequence intact", async (t) => {
  const f = fixture();
  t.mock.method(client.users, "fetch", async (id) => f.members.get(id).user);
  f.cfg.cases = [
    { id: 1, userId: ALEX, modId: NINA, type: "warn", reason: "one", at: Date.now() },
    { id: 2, userId: ALEX, modId: NINA, type: "ban", reason: "two", at: Date.now() },
    { id: 3, userId: NINA, modId: ALEX, type: "warn", reason: "three", at: Date.now() },
  ];
  f.cfg.caseSeq = 3;
  await f.run("case", "#2");
  assert.equal(f.replies.at(-1).files[0].name, "card.png");
  await f.run("clearwarns", ALEX);
  assert.deepEqual(f.cfg.cases.map((c) => c.id), [2, 3]);
  await f.run("delwarn", "#2");
  assert.deepEqual(f.cfg.cases.map((c) => c.id), [3]);
  assert.equal(f.cfg.caseSeq, 3);
});

test("Safety applies media rules to unknown prefix text but permits valid commands", async () => {
  const f = fixture();
  f.cfg.antiminor.enabled = true;
  f.cfg.antiminor.mediaChannels = [CHAN];
  f.msg.member.permissions = { has: (p) => p !== P.ManageMessages };
  let deleted = 0;
  f.msg.delete = async () => { deleted++; };
  const dispatch = client.listeners("messageCreate")[0];
  await dispatch({ ...f.msg, content: ",not-a-real-command" });
  await dispatch({ ...f.msg, content: ",prefix" });
  assert.equal(deleted, 1);
  assert.match(f.replies.at(-1).content, /server's prefix/);
});

test("Booster rejects an unmanageable role and Utility handles a thread outside a category", async () => {
  const f = fixture();
  f.guild.roles.cache.set(ROLE, { id: ROLE, name: "Too high", editable: false });
  await f.run("booster", "role", ROLE);
  assert.equal(f.cfg.booster.roleId, null);
  f.msg.channel.isThread = () => true;
  f.msg.channel.parent = { type: ChannelType.GuildText, parent: null };
  await f.run("synccategory");
  assert.match(f.replies.at(-1).content, /isn't in a category/);
});

test("XP OCR makes a review file that can be applied only after switching to text", { timeout: 20_000 }, async (t) => {
  const src = fixture();
  src.cfg.xp[ALEX] = { total: cumulative(3) + 9, last: 0 };
  src.cfg.xp[NINA] = { total: cumulative(2) + 30, last: 0 };
  await src.run("leaderboard");
  const card = src.replies.at(-1).files[0].attachment;
  let checked;
  t.mock.method(global, "fetch", async (url) => new Response(String(url).endsWith(".png") ? card : checked));
  const dst = fixture();
  dst.msg.attachments.set("image", { name: "leaderboard.png", url: "https://cdn.discordapp.com/attachments/1/2/leaderboard.png" });
  await dst.run("lbread", "apply");
  assert.deepEqual(dst.cfg.xp, {});
  await dst.run("lbread");
  const file = dst.replies.at(-1).files[0];
  assert.equal(file.name, "leaderboard-review.txt");
  checked = file.attachment;
  assert.match(checked.toString(), new RegExp(`<@${NINA}> \\| total XP ${cumulative(2) + 30}`));
  assert.deepEqual(dst.cfg.xp, {});
  dst.msg.attachments.clear();
  dst.msg.attachments.set("text", { name: "checked.txt", url: "https://cdn.discordapp.com/attachments/1/2/checked.txt" });
  await dst.run("lbread", "apply");
  assert.equal(dst.cfg.xp[ALEX].total, cumulative(3) + 9);
  assert.equal(dst.cfg.xp[NINA].total, cumulative(2) + 30);
});

test("a Booster update repairs missing access in a perks-only setup without repeating notifications", async () => {
  const f = fixture();
  const booster = f.members.get(NINA);
  const acts = [];
  f.cfg.booster = { ...f.cfg.booster, enabled: true, dm: true, perksGuildId: CHAN, accessBinding:CHAN+":"+ROLE, perksRoleId: ROLE };
  booster.premiumSince = new Date(Date.now()-3600000);
  booster.client = client;
  booster.send = async () => acts.push("dm");
  client.guilds.cache.set(CHAN, { id:CHAN,roles:{cache:new Map([[ROLE,{editable:true,permissions:{has:()=>false}}]])}, members: { fetch: async (id) => ({
    id, roles: { cache: new Collection(), add: async (role) => acts.push(role) },
  }) } });
  try {
    await client.listeners("guildMemberAvailable")[0](booster);
    assert.deepEqual(acts, [ROLE]);
  } finally { client.guilds.cache.delete(CHAN); }
});

test("configured bot owner can use protected and hidden commands without server permissions", async (t) => {
  const f = fixture();
  const dispatch = client.listeners("messageCreate")[0];
  const prior = process.env.BOT_OWNER_ID;
  process.env.BOT_OWNER_ID = ALEX;
  t.after(() => { if (prior === undefined) delete process.env.BOT_OWNER_ID; else process.env.BOT_OWNER_ID = prior; });
  f.msg.member.permissions = { has: () => false };
  f.cfg.antiminor.enabled = true;
  f.cfg.antiminor.mediaChannels = [CHAN];
  f.msg.delete = async () => assert.fail("owner command must not be deleted by Safety");
  await dispatch({ ...f.msg, content: ",levelling on" });
  assert.equal(f.cfg.leveling, true);
  await dispatch({ ...f.msg, content: ",booster enable" });
  assert.equal(f.cfg.booster.enabled, true);
  f.msg.author = f.members.get(NINA).user;
  f.msg.member = f.members.get(NINA);
  f.msg.member.permissions = { has: () => false };
  f.cfg.antiminor.enabled = false;
  await dispatch({ ...f.msg, content: ",levelling off" });
  assert.equal(f.cfg.leveling, true);
  await dispatch({ ...f.msg, content: ",booster disable" });
  assert.equal(f.cfg.booster.enabled, true);
});

test("Booster removes perks when a booster leaves and reports the result as a compact card", async () => {
  const f = fixture();
  const booster = f.members.get(NINA), sent = [], removals = [];
  const dedicatedPerks = "100000000000000006";
  booster.premiumSince = new Date();
  f.cfg.booster = { ...f.cfg.booster, enabled: true, perksGuildId: dedicatedPerks, accessBinding:dedicatedPerks+":"+ROLE, perksRoleId: ROLE, logChannel: CHAN };
  f.guild.channels.cache.set(CHAN, { send: async (payload) => sent.push(payload) });
  client.guilds.cache.set(dedicatedPerks, { id:dedicatedPerks,roles:{cache:new Map([[ROLE,{editable:true,permissions:{has:()=>false}}]])}, name: "Perks", members: { fetch: async ({ user, force }) => {
    assert.equal(user, NINA);
    assert.equal(force, true);
    return { roles: { cache: new Collection([[ROLE, {}]]), remove: async (role) => removals.push(role) } };
  } } });
  try {
    await client.listeners("guildMemberRemove")[0](booster);
    assert.deepEqual(removals, [ROLE]);
    assert.equal(sent[0].files[0].name, "booster.png");
    assert.match(sent[0].files[0].description, /access removed/);
  } finally { client.guilds.cache.delete(dedicatedPerks); }
});

test("sweeps check fresh membership and kick only ineligible perk members", async (t) => {
  const f = fixture(), perk = fixture(), grants = [], revokes = [], kicks = [], logs = [];
  const absent = "100000000000000010", changed = "100000000000000011", exempt = "100000000000000012";
  const boost = "2026-11-01T00:00:00.000Z";
  const makeRow = (id, roles, premium_since = null) => ({ user: { id }, roles, premium_since });
  const mainRows = [makeRow(ALEX, [], boost), makeRow(NINA, []), makeRow(changed, []), makeRow(exempt, [OTHER])];
  const perkRows = [makeRow(ALEX, []), makeRow(NINA, [ROLE]), makeRow(absent, []), makeRow(changed, [ROLE]), makeRow(exempt, [ROLE])];
  const staff = "100000000000000013", bot = "100000000000000014";
  perkRows.push(makeRow(staff, []), { ...makeRow(bot, []), user: { id: bot, bot: true } });
  perk.guild.members.me = { permissions: { has: (permission) => permission === P.KickMembers } };
  let readError = false;
  const calls = [];
  const byGuild = new Map([[f.guild.id, mainRows], [perk.guild.id, perkRows]]);
  const service = { guilds: client.guilds, rest: { get: async (route, { query }) => {
    const id = route.split("/")[2];
    const after = query.get("after");
    assert.equal(query.get("limit"), "1000");
    calls.push([id, after]);
    if (readError && id === f.guild.id && after !== "0") throw new Error("incomplete scan");
    return byGuild.get(id).filter((row) => BigInt(row.user.id) > BigInt(after)).slice(0, 2);
  } } };
  const buildRoles = (row) => ({
    cache: new Map(row.roles.map((id) => [id, true])),
    add: async (id) => { grants.push(row.user.id); row.roles.push(id); },
    remove: async (id) => { revokes.push(row.user.id); row.roles.splice(row.roles.indexOf(id), 1); },
  });
  for (const { guild } of [f, perk]) {
    guild.client = service;
    const rows = byGuild.get(guild.id);
    guild.members.fetch = async ({ user, force, cache }) => {
      assert.equal(force, true);
      assert.equal(cache, false);
      const row = rows.find(({ user: u }) => u.id === user);
      if (!row) throw Object.assign(new Error("unknown member"), { code: 10007 });
      if (guild === f.guild && user === absent) assert.fail("departed member unexpectedly found");
      return { premiumSince: user === changed || row.premium_since, roles: buildRoles(row), user: row.user,
        permissions: { has: (permission) => user === staff && permission === P.Administrator },
        kickable: guild === perk.guild, kick: async () => { kicks.push(user); rows.splice(rows.indexOf(row), 1); } };
    };
    client.guilds.cache.set(guild.id, guild);
  }
  t.after(() => { client.guilds.cache.delete(f.guild.id); client.guilds.cache.delete(perk.guild.id); });
  perk.guild.roles.cache.set(ROLE, { id: ROLE, editable: true,permissions:{has:()=>false} });
  Object.assign(f.cfg.booster, { enabled: true, perksGuildId: perk.guild.id, accessBinding:perk.guild.id+":"+ROLE, perksRoleId: ROLE, exemptRoles: [OTHER] });
  const { runAutoBoosters } = require("../../index");

  f.msg.client = service;
  f.cfg.booster.logChannel=CHAN; f.guild.channels.cache.set(CHAN,{isSendable:()=>true,permissionsFor:()=>({has:()=>true}),send:async(p)=>logs.push(p)});
  f.guild.memberCount = mainRows.length;
  perk.guild.memberCount = perkRows.length;
  f.guild.roles.fetch=async()=>f.guild.roles.cache;
  perk.guild.roles.fetch = async () => perk.guild.roles.cache;
  await f.run("booster", "autosweep", "on");
  assert.equal(f.cfg.booster.autoKick, true);
  readError = true; await runAutoBoosters();
  assert.deepEqual(kicks, []); assert.deepEqual(grants, []);
  readError = false;
  await f.run("booster","sweep");
  assert.deepEqual(kicks, []); assert.deepEqual(grants, []);
  assert.match(f.replies.at(-1).content,/Dry run: 2/);
  await runAutoBoosters(); assert.deepEqual(grants,[ALEX]); assert.deepEqual(kicks,[]);
  assert.deepEqual(Object.keys(f.cfg.boosterState.pending),[NINA,absent]);
  for (const id of [NINA,absent]) f.cfg.boosterState.pending[id] -= 25*3600000;
  await f.run("booster","sweep","confirm"); assert.deepEqual(kicks,[]); // breaker: 2/7
  // Extend roster with protected bots so the candidates are below the percentage cap.
  for (let i=20;i<40;i++) perkRows.push({...makeRow("1000000000000000"+i,[]),user:{id:"1000000000000000"+i,bot:true}});
  perk.guild.memberCount = perkRows.length;
  await f.run("booster","sweep","confirm"); assert.deepEqual(kicks,[NINA,absent]);
  assert.equal(f.cfg.boosterState.audit.filter(e=>e.status==="kicked").length,2);
  assert.deepEqual(logs.filter(p=>p.content?.includes(" was kicked ")).map(p=>p.content.match(/<@(\d+)>/)[1]), [NINA,absent]);
  await f.run("booster","autosweep","off");
  assert.equal(f.cfg.booster.autoKick,false);
});

test("chat earns XP with the existing cooldown and preserves numeric-string XP from disk", async (t) => {
  const f = fixture();
  const dispatch = client.listeners("messageCreate")[0];
  const chat = (content, extra = {}) => dispatch({ ...f.msg, content, ...extra });
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  await chat("ordinary chat");
  assert.equal(f.cfg.xp[ALEX], undefined);
  f.cfg.leveling = true;
  f.cfg.xp[ALEX] = { total: "300", last: now + 1000 };
  await chat(", hello");
  assert.deepEqual(f.cfg.xp[ALEX], { total: 315, last: now });
  clock.mock.mockImplementation(() => now + 59_999);
  await chat("another message");
  assert.equal(f.cfg.xp[ALEX].total, 315);
  await f.run("levelling", "status");
  assert.match(f.replies.at(-1).content, /Next XP in \*\*1s/);
  clock.mock.mockImplementation(() => now + 60_000);
  await chat(",prefix");
  await chat("system", { system: true });
  assert.equal(f.cfg.xp[ALEX].total, 315);
  await chat("another message");
  assert.equal(f.cfg.xp[ALEX].total, 330);
  await f.run("levelling", "cooldown", "5");
  clock.mock.mockImplementation(() => now + 65_000);
  await chat("new message");
  assert.equal(f.cfg.xp[ALEX].total, 345);
});

test("rank renders a member card and falls back to accurate text without attachments", async () => {
  const f = fixture();
  f.cfg.xp[ALEX] = { total: String(cumulative(4) + 255), last: 0 };
  f.cfg.xp[NINA] = { total: cumulative(19) + 1625, last: 0 };
  f.cfg.xp[OTHER] = { total: cumulative(20), last: 0 }; // Former member.
  await f.run("rank");
  const img = f.replies.at(-1).files[0];
  assert.equal(img.name, "rank.png");
  assert.equal(img.attachment.readUInt32BE(16), 1920);
  assert.equal(img.attachment.readUInt32BE(20), 600);
  f.msg.reply = async (p) => {
    if (p.files) throw Object.assign(new Error("missing attach files"), { code: 50013 });
    f.replies.push(p);
  };
  await f.run("rank", "<@" + NINA + ">");
  assert.match(f.replies.at(-1).content, /Level \*\*19\*\* · 1625\/2855 XP · Rank #1/);
  // A partial member roster must not make a lower position look authoritative.
  f.guild.memberCount = 3;
  f.guild.members.fetch = async () => { throw new Error("member roster unavailable"); };
  await f.run("rank");
  assert.match(f.replies.at(-1).content, /255\/380 XP · Rank unavailable/);
});

test("xp command displays the same level and XP as rank for yourself and a mentioned member", async () => {
  const f = fixture();
  f.cfg.xp[ALEX] = { total: cumulative(4) + 255, last: 0 };
  f.cfg.xp[NINA] = { total: cumulative(19) + 1625, last: 0 };
  f.msg.reply = async p => {
    if (p.files) throw Object.assign(new Error("missing attach files"), { code: 50013 });
    f.replies.push(p);
  };
  const dispatch = client.listeners("messageCreate")[0];
  f.msg.content = ",xp";
  await dispatch(f.msg);
  assert.match(f.replies.at(-1).content, /Level \*\*4\*\* · 255\/380 XP/);
  f.msg.content = ",xp <@" + NINA + ">";
  await dispatch(f.msg);
  assert.match(f.replies.at(-1).content, /Level \*\*19\*\* · 1625\/2855 XP/);
});

test("manual XP reconciles a failed reward on the next XP gain without needing a level up", async () => {
  const f = fixture();
  const target = f.members.get(NINA);
  f.cfg.leveling = true;
  f.cfg.xp[NINA] = { total: "100", last: 0, syncedRewardLevel: 5 };
  f.cfg.levelRewards = { 1: ROLE };
  target.roles.add = async () => { throw Object.assign(new Error("permission missing"), { code: 50013 }); };
  await f.run("addxp", NINA, "15");
  assert.equal(f.cfg.xp[NINA].total, 115);
  assert.equal(f.cfg.xp[NINA].syncedRewardLevel, 1);
  assert.equal(f.cfg.xp[NINA].rewardRetry, "reconcile");
  target.roles.add = async (id) => { target.roles.cache.set(id, {}); };
  const announcements = [];
  const dispatch = client.listeners("messageCreate")[0];
  await dispatch({ ...f.msg, author: target.user, member: target, content: "hello",
    channel: { id: CHAN, send: async (payload) => announcements.push(payload) } });
  assert.equal(levelOf(f.cfg.xp[NINA].total).level, 1);
  assert.ok(target.roles.cache.has(ROLE));
  assert.equal(f.cfg.xp[NINA].rewardRetry, undefined);
  assert.match(announcements[0].content, /you earned/);
});

test("warn sends only a PNG in DM and the mod log is plain text", async () => {
  const f = fixture();
  const dms = [], logs = [];
  let delivered;
  const delivery = new Promise(resolve => { delivered = resolve; });
  f.members.get(NINA).user.send = async payload => { dms.push(payload); delivered(); };
  f.msg.member.roles.highest.position = 10;
  f.cfg.modlog = CHAN;
  f.guild.channels.cache.set(CHAN, { send: async payload => { logs.push(payload); } });
  await f.run("warn", NINA, "Please follow the channel rules");
  await delivery;
  assert.equal(dms.length, 1);
  assert.equal(dms[0].content, undefined);
  assert.equal(dms[0].embeds, undefined);
  assert.equal(dms[0].files[0].name, "warning.png");
  assert.match(logs[0].content, /Please follow the channel rules/);
  assert.equal(logs[0].embeds, undefined);
});

test("confirmed and preview sweeps reject an incomplete nonempty roster", async () => {
  const { listBoostMembers } = require("../../src/features/booster/booster-sync");
  let calls = 0;
  const guild = { id: "123", memberCount: 2, client: { rest: { get: async () =>
    calls++ ? [] : [{user:{id:ALEX},roles:[],premium_since:null}] } } };
  await assert.rejects(listBoostMembers(guild), /incomplete/i);
});

test("100 concurrent chat handlers produce one award inside cooldown", async ()=>{
  const f=fixture();f.cfg.leveling=true;
  const chat=client.listeners("messageCreate")[0];
  await Promise.all(Array.from({length:100},()=>chat({...f.msg,content:"same member writing"})));
  const xp=f.cfg.xp[ALEX];assert.ok(xp.total>=15 && xp.total<=25);
  assert.equal(JSON.parse(fs.readFileSync(process.env.CONFIG_PATH)).guilds[f.guild.id].xp[ALEX].total,xp.total);
});

test("periodic reward retry succeeds without chat and replace preserves unrelated roles",async()=>{
  const f=fixture(), member=f.members.get(NINA);
  Object.assign(f.cfg,{levelRewards:{1:ROLE,2:CHAN},rewardMode:"replace",xp:{[NINA]:{total:cumulative(2),rewardRetry:"reconcile"}}});
  const roles=member.roles.cache; roles.set(ROLE,{});roles.set(OTHER,{});
  member.roles.add=async id=>roles.set(id,{});member.roles.remove=async id=>roles.delete(id);
  await require("../../index").reconcileRewards(f.guild);
  assert.equal(f.cfg.xp[NINA].rewardRetry,undefined);
  assert.deepEqual([...roles.keys()].sort(),[OTHER,CHAN].sort());
});

test("perks binding requires destination authority; late booster join restores approved access",async t=>{
  const f=fixture(),perk=fixture(), b=f.cfg.booster;
  perk.guild.id="100000000000000098";perk.guild.ownerId=NINA;
  const pg=perk.guild;client.guilds.cache.set(pg.id,pg);client.guilds.cache.set(f.guild.id,f.guild);
  t.after(()=>{client.guilds.cache.delete(pg.id);client.guilds.cache.delete(f.guild.id)});
  f.msg.client=client; pg.members.fetch=async()=>({permissions:{has:()=>false}});
  await f.run("booster","perks",pg.id);assert.equal(b.perksGuildId,null);
  pg.ownerId=ALEX;await f.run("booster","perks",pg.id);assert.equal(b.perksGuildId,pg.id);
  pg.roles.cache.set(ROLE,{id:ROLE,name:"perk",editable:true,managed:true,permissions:{has:()=>false}});
  await f.run("booster","access",ROLE);assert.equal(b.perksRoleId,null);
  pg.roles.cache.get(ROLE).managed=false;await f.run("booster","access",ROLE);
  assert.equal(b.accessBinding,pg.id+":"+ROLE);b.enabled=true;
  f.guild.members.fetch=async()=>({premiumSince:new Date()});
  const grants=[];await client.listeners("guildMemberAdd")[0]({id:NINA,guild:pg,roles:{cache:new Map(),add:async r=>grants.push(r)}});
  assert.deepEqual(grants,[ROLE]);
});

test("XP policy rejects invalid ranges and duplicate/excluded messages; role and channel weights apply",async()=>{
  const {policy,configure,assess}=require("../../src/features/leveling/levelling");
  const f=fixture();f.msg.content=" hello ";f.msg.member.roles.cache.set(ROLE,{});
  let cfg=policy({});assert.equal(configure(cfg,["range","20","10"]),null);
  cfg=configure(cfg,["range","10","10"]);cfg=configure(cfg,["multiplier","role",ROLE,"2"]);
  cfg=configure(cfg,["multiplier","channel",CHAN,"3"]);
  const award=assess(f.msg,cfg,0);assert.equal(award.amount,60);award.accepted();
  assert.equal(assess({...f.msg,content:"HELLO"},cfg,60000),null);
  cfg=configure(cfg,["exclude","channel",CHAN,"on"]);assert.equal(assess(f.msg,cfg,999999),null);
});

test("manual undo compensates only its delta and preserves chat and the original audit row",async()=>{
  const f=fixture(); f.cfg.leveling=true;
  await f.run("addxp",NINA,"100");
  await client.listeners("messageCreate")[0]({...f.msg,author:f.members.get(NINA).user,member:f.members.get(NINA),content:"hello world"});
  const before=f.cfg.xp[NINA].total;
  await f.run("levelling","undo",NINA);
  assert.equal(f.cfg.xp[NINA].total,before-100);
  await f.run("levelling","undo",NINA);assert.equal(f.cfg.xp[NINA].total,before-100);
  await f.run("levelling","history",NINA);assert.match(f.replies.at(-1).content,/undo.*-100/);assert.match(f.replies.at(-1).content,/addxp.*100/);
});

test("manual and scheduled sweep share the source lock",async()=>{
  const f=fixture();let scans=0,release;
  const gate=new Promise(r=>release=r),rows=[{user:{id:ALEX},roles:[],premium_since:null}];
  f.guild.memberCount=1; f.guild.client={rest:{get:async(_,o)=>{scans++;await gate;return o.query.get("after")==="0"?rows:[]}},guilds:client.guilds};
  const first=f.run("booster","sweep");await new Promise(setImmediate);
  await f.run("booster","sweep","confirm");
  assert.equal(scans,1);release();await first;assert.equal(scans,2);
});

test("invalid manual amounts and privileged reward roles never change XP or mappings",async()=>{
  const f=fixture();await f.run("addxp",NINA,"100garbage");await f.run("setlevel",NINA,"5.5");
  assert.equal(f.cfg.xp[NINA],undefined);
  f.guild.roles.cache.set(ROLE,{id:ROLE,permissions:{has:p=>p===P.Administrator}});
  await f.run("levelreward","map","3",ROLE);assert.deepEqual(f.cfg.levelRewards,{});
});

test("replace keeps the old mapped role when Discord refuses the replacement",async()=>{
  const f=fixture(),member=f.members.get(NINA);
  Object.assign(f.cfg,{levelRewards:{1:ROLE,2:CHAN},rewardMode:"replace",xp:{[NINA]:{total:cumulative(2)}}});
  member.roles.cache.set(ROLE,{}); member.roles.add=async()=>{throw Object.assign(Error("permission"),{code:50013})};
  member.roles.remove=async id=>member.roles.cache.delete(id);
  await require("../../index").reconcileRewards(f.guild);
  assert.ok(member.roles.cache.has(ROLE));assert.ok(f.cfg.xp[NINA].rewardRetry);
});

test("fresh boost thanks go to the member once, with the actual guild name and a separate staff card", async () => {
  const f = fixture(), member = f.members.get(NINA), dm = [], log = [];
  Object.assign(f.cfg.booster, { enabled: true, boostMsg: "Thanks {user} for boosting **{guild}** ({server}).", logChannel: CHAN });
  member.premiumSince = new Date();
  member.send = async p => dm.push(p);
  f.guild.channels.cache.set(CHAN, {send: async p => log.push(p)});
  const update = client.listeners("guildMemberUpdate")[0];
  await update({premiumSince:null},member);
  await update({premiumSince:null},member);
  assert.equal(dm.length,1);
  assert.equal(dm[0].content,`Thanks <@${NINA}> for boosting **Orbit** (Orbit).`);
  assert.equal(log.length,1);
  assert.equal(log[0].content,undefined);
  assert.equal(log[0].files[0].name,"booster.png");
});

test("level status shows the last accrual, next threshold and channel exclusion", async () => {
  const f=fixture(), last=Date.now()-120000;
  Object.assign(f.cfg,{leveling:true,xp:{[ALEX]:{total:105,last}},xpPolicy:{channels:[CHAN]}});
  await f.run("levelling","status");
  const status=f.replies.at(-1).content;
  assert.match(status,/150 XP to level 2/);
  assert.match(status,new RegExp("Last XP: <t:"+Math.floor(last/1000)+":R>"));
  assert.match(status,/This channel is excluded/);
});

test("perks role is granted on join even while a level reward is waiting on Discord", async t => {
  const main = fixture(), perk = fixture(), member = perk.members.get(NINA);
  const access = "100000000000000055";
  perk.guild.roles.cache.set(access, { editable: true, permissions: { has: () => false } });
  Object.assign(main.cfg.booster, { enabled: true, perksGuildId: perk.guild.id, perksRoleId: access, accessBinding: perk.guild.id + ":" + access });
  main.guild.members.fetch = async ({ user, force }) => {
    assert.equal(user, NINA);
    assert.equal(force, true);
    return { premiumSince: new Date() };
  };
  client.guilds.cache.set(main.guild.id, main.guild);
  t.after(() => client.guilds.cache.delete(main.guild.id));
  perk.cfg.levelRewards = { 1: ROLE };
  perk.cfg.xp[NINA] = { total: 100 };
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const grants = [];
  member.roles.add = async role => {
    if (role === ROLE) await slow;
    grants.push(role);
  };
  const join = client.listeners("guildMemberAdd")[0](member);
  try {
    await new Promise(setImmediate);
    assert.deepEqual(grants, [access]);
  } finally {
    release();
    await join;
  }
});

test("fresh boost seen on a cache miss sends thanks; longstanding boost discovery stays silent", async () => {
  const f = fixture(), seen = [];
  f.cfg.booster.enabled = true;
  const available = client.listeners("guildMemberAvailable")[0];
  for (const [id, time] of [[NINA, Date.now()], [ALEX, Date.now() - 3600000]]) {
    const member = f.members.get(id);
    member.premiumSince = new Date(time);
    member.send = async () => seen.push(id);
    await available(member);
  }
  assert.deepEqual(seen, [NINA]);
});

test("delayed level reward cannot block another member's XP", async () => {
  const f=fixture(), first=f.members.get(ALEX), second=f.members.get(NINA);
  f.cfg.leveling=true; f.cfg.levelRewards={1:ROLE}; f.cfg.xp[ALEX]={total:99,last:0};
  let release, started;
  const gate=new Promise(r=>release=r), hit=new Promise(r=>started=r);
  first.roles.add=async id=>{started();await gate;first.roles.cache.set(id,{});};
  const chat=client.listeners("messageCreate")[0];
  const pending=chat({...f.msg, content:"first member", member:first, author:first.user, channel:{...f.msg.channel,send:async()=>{}}});
  await hit;
  try {
    const other=chat({...f.msg, content:"other member", member:second, author:second.user});
    await new Promise(setImmediate);
    assert.ok(f.cfg.xp[NINA]?.total>=15,"second member earns XP while role call is pending");
    await other;
  } finally {release();await pending;}
});

test("delayed level announcement cannot block other members", async () => {
  const f=fixture(); f.cfg.leveling=true;f.cfg.xp[ALEX]={total:99,last:0};
  let release, started;
  const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  const chat=client.listeners("messageCreate")[0];
  const pending=chat({...f.msg,content:"first",channel:{...f.msg.channel,send:async()=>{started();await gate;}}});
  await hit;
  try {
    const other=chat({...f.msg,content:"second",member:f.members.get(NINA),author:f.members.get(NINA).user});
    await new Promise(setImmediate);
    assert.ok(f.cfg.xp[NINA]?.total>=15,"second member earns XP while announcement is pending");
    await other;
  } finally {release();await pending;}
});

test("delayed scheduled role lookup cannot block chat XP",async()=>{
  const f=fixture(); f.cfg.leveling=true; f.cfg.levelRewards={1:ROLE};f.cfg.xp[ALEX]={total:100,last:0};
  f.guild.members.cache.delete(ALEX);
  let release,started;
  const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  f.guild.members.fetch=async()=>{started();await gate;return null;};
  const pending=require("../../index").reconcileRewards(f.guild);
  await hit;
  try {
    const chat=client.listeners("messageCreate")[0];
    const other=chat({...f.msg,content:"second",member:f.members.get(NINA),author:f.members.get(NINA).user});
    await new Promise(setImmediate);
    assert.ok(f.cfg.xp[NINA]?.total>=15,"chat XP must not wait for reconciliation");
    await other;
  } finally {release();await pending;}
});

test("delayed manual member lookup cannot block chat XP",async()=>{
  const f=fixture();f.cfg.leveling=true;
  let release,started;
  const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  f.guild.members.fetch=async()=>{started();await gate;return null;};
  const manual=f.run("addxp", ALEX, "50");
  await hit;
  try {
    const chat=client.listeners("messageCreate")[0];
    const other=chat({...f.msg,content:"other",member:f.members.get(NINA),author:f.members.get(NINA).user});
    await new Promise(setImmediate);
    assert.ok(f.cfg.xp[NINA]?.total>=15,"chat XP must not wait for manual command");
    await other;
  } finally {release();await manual;}
});

test("same member continues gaining XP while a reward request waits", async t => {
  const f=fixture(), first=f.members.get(ALEX);
  f.cfg.leveling=true;f.cfg.levelRewards={1:ROLE};f.cfg.xp[ALEX]={total:99,last:0};
  let release,started;const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  first.roles.add=async id=>{started();await gate;first.roles.cache.set(id,{});};
  const now=Date.now(),clock=t.mock.method(Date,"now",()=>now);
  const chat=client.listeners("messageCreate")[0];
  const pending=chat({...f.msg,content:"first message",channel:{...f.msg.channel,send:async()=>{}}});
  await hit;
  try {
    const old=f.cfg.xp[ALEX].total;
    clock.mock.mockImplementation(()=>now+60000);
    const next=chat({...f.msg,content:"different message",channel:{...f.msg.channel,send:async()=>{}}});
    await new Promise(setImmediate);
    assert.ok(f.cfg.xp[ALEX].total>old);
    release();await Promise.all([pending,next]);
    assert.ok(first.roles.cache.has(ROLE));
  } finally {release();await pending;}
});

test("role retries and manual XP changes stay ordered for the same member", async () => {
  const f=fixture(), member=f.members.get(NINA); f.cfg.leveling=true;
  f.cfg.levelRewards={1:ROLE};f.cfg.xp[NINA]={total:100,last:0,rewardRetry:"reconcile"};
  let release,started;const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  member.roles.add=async id=>{started();await gate;member.roles.cache.set(id,{});};
  member.roles.remove=async id=>member.roles.cache.delete(id);
  const retry=require("../../index").reconcileRewards(f.guild);
  await hit;
  try {
    const manual=f.run("setlevel",NINA,"0");
    await new Promise(setImmediate);
    assert.equal(f.cfg.xp[NINA].total,100);
    release();await Promise.all([retry,manual]);
    assert.equal(f.cfg.xp[NINA].total,0);
    assert.equal(member.roles.cache.has(ROLE),false);
  } finally {release();await retry;}
});

test("import waits for Discord without blocking chat and preserves XP earned during its scan",async()=>{
  const f=fixture();f.cfg.leveling=true;
  f.source({content:`<@${NINA}> | total XP 1`});
  let release,started;const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  f.guild.members.fetch=async()=>{started();await gate;return f.members;};
  const importing=f.run("lbread","apply");
  await hit;
  try {
    const member=f.members.get(NINA),chat=client.listeners("messageCreate")[0];
    await chat({...f.msg,content:"new chat",author:member.user,member});
    const earned=f.cfg.xp[NINA].total;
    assert.ok(earned>=15);
    release();await importing;
    assert.equal(f.cfg.xp[NINA].total,earned);
  } finally {release();await importing;}
});

test("failed role delivery remains retryable if an import replaces the XP record during the request",async()=>{
  const f=fixture(), member=f.members.get(ALEX);
  f.cfg.leveling=true;f.cfg.levelRewards={1:ROLE};f.cfg.xp[ALEX]={total:99,last:0};
  let release,started;const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  member.roles.add=async()=>{started();await gate;throw Object.assign(Error("denied"),{code:50013});};
  const chat=client.listeners("messageCreate")[0];
  const pending=chat({...f.msg,content:"chat",channel:{...f.msg.channel,send:async()=>{}}});
  await hit;
  try {
    f.source({content:`<@${ALEX}> | total XP 500`});
    await f.run("lbread","apply");
    assert.equal(f.cfg.xp[ALEX].total,500);
    release();await pending;
    assert.ok(f.cfg.xp[ALEX].rewardRetry);
  } finally {release();await pending;}
});

test("a level-up remains announced when an import replaces its record while roles are queued",async()=>{
  const f=fixture(),member=f.members.get(ALEX),announcements=[];
  f.cfg.leveling=true;f.cfg.levelRewards={1:ROLE};f.cfg.xp[ALEX]={total:250,last:0,rewardRetry:"reconcile"};
  let release,started;const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
  member.roles.add=async id=>{started();await gate;member.roles.cache.set(id,{});};
  const retry=require("../../index").reconcileRewards(f.guild);
  await hit;
  try {
    const chat=client.listeners("messageCreate")[0];
    const award=chat({...f.msg,content:"new level",channel:{...f.msg.channel,send:async p=>announcements.push(p)}});
    await new Promise(setImmediate);
    assert.ok(f.cfg.xp[ALEX].total>=255);
    f.source({content:`<@${ALEX}> | total XP 500`});
    await f.run("lbread","apply");
    release();await Promise.all([retry,award]);
    assert.equal(f.cfg.xp[ALEX].total,500);
    assert.equal(announcements.length,1);
    assert.match(announcements[0].content,/level \*\*2\*\*/);
  } finally {release();await retry;}
});

test("only comma commands dispatch, even with an older custom prefix",async()=>{
  const f=fixture(), chat=client.listeners("messageCreate")[0], interact=client.listeners("interactionCreate")[0];
  f.cfg.prefix="/";
  for(const content of ["/levelling on","!levelling on",`<@${client.user.id}> levelling on`]) await chat({...f.msg,content});
  await interact({isChatInputCommand:()=>true,commandName:"levelling",
    reply:()=>assert.fail("slash reply"),deferReply:()=>assert.fail("slash dispatch")});
  assert.equal(f.cfg.leveling,false);
  await chat({...f.msg,content:",levelling on"});
  assert.equal(f.cfg.leveling,true);
  await chat({...f.msg,content:",prefix !"});
  assert.equal(f.cfg.prefix,",");
});

test("Claude export import previews, restores level floors, and never decreases existing XP",async t=>{
  const f=fixture();
  f.cfg.xp[NINA]={total:1000,last:0};
  f.msg.attachments.set("file",{name:"levels.json",url:"https://cdn.discordapp.com/attachments/1/2/levels.json"});
  t.mock.method(global,"fetch",async()=>new Response(JSON.stringify({players:[
    {id:ALEX,xp:1,level:2},{id:NINA,xp:10},{id:OTHER,xp:5000}
  ]})));
  await f.run("lbread","preview");
  assert.equal(f.cfg.xp[ALEX],undefined);
  await f.run("lbread","apply");
  assert.equal(f.cfg.xp[ALEX].total,cumulative(2));
  assert.equal(f.cfg.xp[NINA].total,1000);
  assert.equal(f.cfg.xp[OTHER],undefined);
});

test("first eligible activity recovers a held level once without false level-up announcements",async()=>{
  const f=fixture(), chat=client.listeners("messageCreate")[0];
  const levels=[];
  f.cfg.leveling=true;
  f.cfg.levelChannel=CHAN;
  f.cfg.xpPolicy={min:15,max:15,adoptRoles:true};
  f.cfg.levelRewards={2:ROLE};
  f.guild.roles.cache.set(ROLE,{});
  f.msg.member.roles.cache.set(ROLE,{});
  f.guild.channels.cache.set(CHAN,{isSendable:()=>true,send:async p=>levels.push(p.content)});
  await Promise.all(["first chat","same moment"].map(content=>chat({...f.msg,content})));
  assert.equal(f.cfg.xp[ALEX].total,cumulative(2)+15);
  assert.equal(f.cfg.xp[ALEX].syncedRewardLevel,2);
  assert.deepEqual(levels,[]);
  f.cfg.xp[ALEX].total=15; f.cfg.xp[ALEX].last=0;
  await chat({...f.msg,content:"existing records are not adopted"});
  assert.equal(f.cfg.xp[ALEX].total,30);
});

test("live XP applies the selected curve and level cap while a populated server keeps its curve", async () => {
  const f=fixture(), dest="100000000000000067", messages=[];
  await f.run("levelling","config","curve","linear");
  await f.run("levelling","config","maxlevel","1");
  await f.run("levelling","config","range","500","500");
  f.cfg.leveling=true;
  f.cfg.levelChannel=dest;
  f.cfg.levelMessage="{user.mention} reached {user.level} from {user.previous_level} ({user.xp}/{user.required_xp})";
  f.guild.channels.cache.set(dest,{isSendable:()=>true,send:async p=>messages.push(p.content)});
  const chat=client.listeners("messageCreate")[0];
  await chat({...f.msg,content:"a normal message"});
  assert.equal(f.cfg.xp[ALEX].total,175);
  assert.deepEqual(messages,[`<@${ALEX}> reached 1 from 0 (0/275)`]);
  await f.run("levelling","config","curve","constant");
  assert.equal(f.cfg.xpCurve.name,"linear");
  const original=fixture();
  original.cfg.xp[ALEX]={total:100,last:0};
  await original.run("levelling","config","arcane");
  assert.equal(original.cfg.xpCurve,undefined);
  assert.equal(original.cfg.xp[ALEX].total,100);
  assert.equal(original.cfg.xpPolicy.duplicate,0);
  f.cfg.xp[ALEX].last=0;
  await chat({...f.msg,content:"a second eligible message"});
  assert.equal(f.cfg.xp[ALEX].total,175);
  assert.equal(messages.length,1);
});

test("20 members each get every crossed level in the configured channel, with no fallback on failure", async t => {
  const {deliverLevelAnnouncements}=require("../../index");
  const f=fixture(), dest="100000000000000050", posted=[], fallback=[];
  f.cfg.leveling=true; f.cfg.levelChannel=dest; f.cfg.xpPolicy={min:500,max:500};
  let available=false;
  const now=Date.now(), clock=t.mock.method(Date,"now",()=>now);
  f.guild.channels.cache.set(dest,{isSendable:()=>true,send:async p=>{
    if(!available)throw Object.assign(Error("denied"),{code:50013});
    posted.push(p);
  }});
  const chat=client.listeners("messageCreate")[0];
  const authors=Array.from({length:20},(_,i)=>"2000000000000000"+String(i).padStart(2,"0"));
  await Promise.all(authors.map(id=>chat({...f.msg,author:{id,username:"test"},content:"ordinary chat",
    channel:{id:CHAN,send:async p=>fallback.push(p)}})));
  assert.ok(authors.every(id=>f.cfg.xp[id]?.total===500));
  assert.equal(posted.length,0);assert.equal(fallback.length,0);
  const saved=JSON.parse(fs.readFileSync(process.env.CONFIG_PATH,"utf8"));
  assert.equal(saved.guilds[f.guild.id].pendingLevelAnnouncements.length,60);
  available=true;
  clock.mock.mockImplementation(()=>now+16000);
  await deliverLevelAnnouncements(f.guild);
  await deliverLevelAnnouncements(f.guild);
  for(const id of authors) {
    const own=posted.filter(p=>p.content.startsWith("<@"+id+">"));
    assert.deepEqual(own.map(p=>Number(p.content.match(/\*\*(\d+)\*\*/)[1])),[1,2,3]);
    for (const announcement of own) assert.deepEqual(announcement.allowedMentions,{parse:[],users:[id]});
  }
  assert.equal(posted.length,60);
  assert.equal(new Set(posted.map(p=>p.nonce)).size,60);
});

test("level announcements allow only the levelled member's mention, including after retry", async t => {
  const {deliverLevelAnnouncements}=require("../../index");
  const f=fixture(), dest="100000000000000051", posted=[];
  f.cfg.leveling=true; f.cfg.levelChannel=dest; f.cfg.xpPolicy={min:100,max:100};
  f.cfg.levelMessage=`{user} reached level **{level}** <@${NINA}> @everyone`;
  let available=false;
  const now=Date.now(), clock=t.mock.method(Date,"now",()=>now);
  f.guild.channels.cache.set(dest,{isSendable:()=>true,send:async payload=>{
    if (!available) throw Object.assign(Error("denied"),{code:50013});
    posted.push(payload);
  }});
  await client.listeners("messageCreate")[0]({...f.msg,content:"ordinary chat"});
  const saved=JSON.parse(fs.readFileSync(process.env.CONFIG_PATH,"utf8"));
  assert.equal(saved.guilds[f.guild.id].pendingLevelAnnouncements[0].userId,ALEX);
  // Legacy entries have no reliable member ID; never infer one from a custom template.
  f.cfg.pendingLevelAnnouncements.push({id:"legacy",channelId:dest,content:`<@${NINA}> old`});
  available=true;
  clock.mock.mockImplementation(()=>now+16000);
  await deliverLevelAnnouncements(f.guild);
  assert.equal(posted.length,2);
  assert.match(posted[0].content,new RegExp(`^<@${ALEX}>`));
  assert.deepEqual(posted[0].allowedMentions,{parse:[],users:[ALEX]});
  assert.deepEqual(posted[1].allowedMentions,{parse:[]});
});

test("a large award preserves per-level delivery and announces only the highest replacement reward", async () => {
  const f = fixture(), dest = "100000000000000051", sent = [];
  const member = f.members.get(ALEX);
  Object.assign(f.cfg, { leveling:true, levelChannel:dest, rewardMode:"replace", levelRewards:{99:CHAN,100:ROLE},
    xpCurve:{name:"constant",percent:1}, xpPolicy:{mode:"perword",min:1000,max:1000} });
  f.guild.channels.cache.set(dest, {isSendable:()=>true,send:async payload=>sent.push(payload)});
  member.roles.add = async id => member.roles.cache.set(id, {});

  await client.listeners("messageCreate")[0]({...f.msg,content:"three qualifying words"});
  assert.equal(f.cfg.xp[ALEX].total, 1000);
  assert.deepEqual([...member.roles.cache.keys()], [ROLE]);
  assert.equal(sent.length, 100);
  assert.match(sent.at(-1).content, /level \*\*100\*\*/);
  assert.match(sent.at(-1).content, new RegExp(`<@&${ROLE}>`));
  assert.ok(sent.slice(0,-1).every(({content}) => !content.includes("<@&")));
  assert.deepEqual(sent.at(-1).allowedMentions, {parse:[],users:[ALEX]});
});

test("a failed role grant does not block a dedicated level-up or falsely claim the role was granted", async () => {
  const f = fixture(), dest = "100000000000000051", sent = [];
  const member = f.members.get(ALEX);
  Object.assign(f.cfg, {leveling:true,levelChannel:dest,levelMessage:null,levelRewards:{1:ROLE},xpPolicy:{min:100,max:100}});
  f.guild.channels.cache.set(dest,{isSendable:()=>true,send:async payload=>sent.push(payload)});
  member.roles.add = async () => { throw Object.assign(Error("denied"), {code:50013}); };

  await client.listeners("messageCreate")[0]({...f.msg,content:"ordinary chat"});
  assert.equal(f.cfg.xp[ALEX].total, 100);
  assert.equal(f.cfg.xp[ALEX].rewardRetry, true);
  assert.match(sent[0].content, new RegExp(`role reward unlocked: <@&${ROLE}>`));
  assert.equal(member.roles.cache.has(ROLE), false);
  member.roles.add = async id => member.roles.cache.set(id, {});
  await require("../../index").reconcileRewards(f.guild);
  assert.equal(member.roles.cache.has(ROLE), true);
  assert.equal(sent.length, 1);
});

test("a rejected individual announcement stays queued without holding up later members", async t => {
  const {deliverLevelAnnouncements}=require("../../index");
  const f=fixture(), dest="100000000000000051", sent=[];
  const now=Date.now(), clock=t.mock.method(Date,"now",()=>now);
  f.cfg.levelChannel=dest;
  f.cfg.pendingLevelAnnouncements=[
    {id:"first",channelId:dest,content:"first level up"},
    {id:"second",channelId:dest,content:"second level up"},
  ];
  let valid=false;
  f.guild.channels.cache.set(dest,{isSendable:()=>true,send:async p=>{
    if(p.nonce==="first" && !valid)throw Object.assign(Error("empty message"),{code:50006});
    sent.push(p.nonce);
  }});
  await deliverLevelAnnouncements(f.guild);
  assert.deepEqual(sent,["second"]);
  assert.deepEqual(f.cfg.pendingLevelAnnouncements.map(e=>e.id),["first"]);
  const saved=JSON.parse(fs.readFileSync(process.env.CONFIG_PATH,"utf8"));
  assert.ok(saved.guilds[f.guild.id].pendingLevelAnnouncements[0].retryAt>now);
  valid=true;
  clock.mock.mockImplementation(()=>now+360000);
  await deliverLevelAnnouncements(f.guild);
  assert.deepEqual(sent,["second","first"]);
});

test("channel protections preserve old denies, restore allows, and keep later manual edits",async()=>{
  const f=fixture(), states={ViewChannel:false,SendMessages:false,CreatePublicThreads:true,AddReactions:true};
  f.guild.roles.everyone={id:f.guild.id};
  let writes=0;
  const ch={id:CHAN,type:ChannelType.GuildText,permissionOverwrites:{
    cache:{get:()=>({
      allow:{has:flag=>Object.entries(states).some(([key,v])=>P[key]===flag && v===true)},
      deny:{has:flag=>Object.entries(states).some(([key,v])=>P[key]===flag && v===false)},
    })},
    edit:async(role,next)=>{assert.equal(role.id,f.guild.id);writes++;Object.assign(states,next);},
  }};
  f.guild.channels.cache.set(CHAN,ch);f.msg.channel=ch;
  await f.run("unlock");
  assert.equal(writes,0);
  await f.run("hide");await f.run("unhide");
  assert.equal(states.ViewChannel,false);
  await f.run("lockdown");
  assert.equal(writes,0);
  f.msg.author=f.members.get(NINA).user;
  await f.run("lockdown","confirm");
  assert.equal(writes,0);
  f.msg.author=f.members.get(ALEX).user;
  await f.run("lockdown","confirm");
  assert.equal(states.CreatePublicThreads,false);
  assert.equal(states.CreatePrivateThreads,false);
  assert.equal(JSON.parse(fs.readFileSync(process.env.CONFIG_PATH)).guilds[f.guild.id].channelLocks[CHAN].before.SendMessages,false);
  await f.run("unlock"); // not a manual lock
  assert.equal(states.CreatePublicThreads,false);
  states.SendMessagesInThreads=true;
  await f.run("lockdown","off");
  assert.equal(states.SendMessages,false);
  assert.equal(states.CreatePublicThreads,true);
  assert.equal(states.CreatePrivateThreads,null);
  assert.equal(states.SendMessagesInThreads,true);
  assert.equal(states.AddReactions,true);
  assert.deepEqual(f.cfg.channelLocks,{});
});

test("destructive commands reject prefix-only and ambiguous names, and timeout DMs follow success",async()=>{
  const f=fixture(),mem=f.members.get(NINA), events=[];
  mem.roles.highest.position=0;
  mem.user.send=async()=>events.push("dm");
  mem.timeout=async()=>{events.push("failed API");throw Error("Discord rejected");};
  f.guild.members.search=async()=>new Collection([[NINA,mem]]);
  await f.run("timeout","Ni","1m");
  await f.run("addxp","Ni","40");
  assert.deepEqual(events,[]);
  assert.equal(f.cfg.xp[NINA],undefined);
  await f.run("timeout","Nina","1m");
  assert.deepEqual(events,["failed API"]);
  assert.equal(f.cfg.cases.length,0);
  f.guild.members.search=async()=>new Collection([[NINA,mem],[OTHER,{displayName:"Nina",user:{username:"Different"}}]]);
  await f.run("timeout","Nina","1m");
  assert.deepEqual(events,["failed API"]);
  mem.timeout=async()=>{events.push("confirmed API");return mem;};
  await f.run("timeout",`<@${NINA}>`,"1m");
  assert.deepEqual(events,["failed API","confirmed API","dm"]);
  assert.equal(f.cfg.cases[0].userId,NINA);
});

test("ordinary members can see their own warnings but cannot read other members' warnings",async t=>{
  const f=fixture(),dispatch=client.listeners("messageCreate")[0];
  f.msg.member.permissions={has:()=>false};
  f.cfg.cases=[{id:1,type:"warn",userId:ALEX,modId:NINA,reason:"own warning",at:100},
    {id:2,type:"warn",userId:NINA,modId:ALEX,reason:"private warning",at:200}];
  t.mock.method(client.users,"fetch",async id=>f.members.get(id).user);
  await dispatch({...f.msg,content:",warnings"});
  assert.match(f.replies.at(-1).content,/own warning/);
  assert.doesNotMatch(f.replies.at(-1).content,/private warning/);
  const before=f.replies.length;
  await dispatch({...f.msg,content:`,warnings <@${NINA}>`});
  assert.equal(f.replies.length,before+1);
  assert.doesNotMatch(f.replies.at(-1).content??"",/private warning/);
});

test("profile images accept Discord image bytes and refuse arbitrary URLs and non-images",async t=>{
  const f=fixture(), downloads=[], updates=[];
  let image=false;
  t.mock.method(global,"fetch",async(url,options)=>{
    downloads.push(String(url));assert.equal(options.redirect,"error");
    return new Response(image?Buffer.from("89504e470d0a1a0a","hex"):"not an image");
  });
  t.mock.method(client.rest,"patch",async(_route,options)=>updates.push(options.body));
  await f.run("setbotpfp","http://127.0.0.1/private");
  await f.run("setbotbanner","https://cdn.discordapp.com.example.org/file.png");
  assert.deepEqual(downloads,[]);
  await f.run("setbotpfp","https://cdn.discordapp.com/image.png");
  assert.deepEqual(updates,[]);
  image=true;
  await f.run("setbotbanner","https://cdn.discordapp.com/image.png");
  assert.match(updates[0].banner,/^data:image\/png;base64,/);
  assert.equal(downloads.length,2);
});

test("bulk XP reset needs matching confirmation and a DM backup, then retries uncached role cleanup",async()=>{
  const {reconcileRewards}=require("../../index"), f=fixture(),mem=f.members.get(NINA);
  f.cfg.xp[NINA]={total:100,last:0};
  f.cfg.levelRewards={1:ROLE};
  f.guild.roles.cache.set(ROLE,{editable:true});
  mem.roles.cache.set(ROLE,{});
  f.members.delete(NINA);
  let canRemove=false, fetched=0;
  f.guild.members.fetch=async args=>{assert.equal(args.user,NINA);fetched++;return mem;};
  mem.roles.remove=async id=>{if(!canRemove)throw Error("no permission");mem.roles.cache.delete(id);};
  const preview=async()=>{
    await f.run("resetxp","all");
    return /confirm ([a-f0-9]{6})/.exec(f.replies.at(-1).content)[1];
  };
  const first=await preview();
  f.msg.author=mem.user;
  await f.run("resetxp","all","confirm",first);
  assert.equal(f.cfg.xp[NINA].total,100);
  f.msg.author=f.members.get(ALEX).user;
  f.msg.author.send=async()=>{throw Error("DM disabled");};
  await f.run("resetxp","all","confirm",first);
  assert.equal(f.cfg.xp[NINA].total,100);
  assert.equal(fetched,0);
  f.msg.author.send=async payload=>{
    assert.match(payload.files[0].attachment.toString(),new RegExp(NINA));
    assert.equal(f.cfg.xp[NINA].total,100);
  };
  const second=await preview();
  await f.run("resetxp","all","confirm",second);
  await reconcileRewards(f.guild);
  assert.equal(f.cfg.xp[NINA],undefined);
  assert.equal(JSON.parse(fs.readFileSync(process.env.CONFIG_PATH)).guilds[f.guild.id].pendingRewardCleanup[NINA],true);
  assert.equal(mem.roles.cache.has(ROLE),true);
  canRemove=true;
  await reconcileRewards(f.guild);
  assert.equal(mem.roles.cache.has(ROLE),false);
  assert.equal(f.cfg.pendingRewardCleanup[NINA],undefined);
  assert.ok(fetched>=2);
});

test("configured owner bypass leaves an audit entry and still cannot moderate the server owner",async t=>{
  const f=fixture(), dispatch=client.listeners("messageCreate")[0], notes=[];
  const prior=process.env.BOT_OWNER_ID;
  process.env.BOT_OWNER_ID=ALEX;
  t.after(()=>{if(prior===undefined)delete process.env.BOT_OWNER_ID;else process.env.BOT_OWNER_ID=prior;});
  t.mock.method(console,"info",(...args)=>notes.push(args));
  f.msg.member.permissions={has:()=>false};
  f.cfg.dmOnAction=false;
  await dispatch({...f.msg,content:`,warn <@${NINA}> test`});
  assert.deepEqual(notes, [["[owner bypass]","warn",f.guild.id,ALEX]]);
  assert.equal(f.cfg.cases[0].reason,"test (owner override)");
  f.guild.ownerId=NINA;
  await dispatch({...f.msg,content:`,warn <@${NINA}> should be rejected`});
  assert.equal(f.cfg.cases.length,1);
});

test("lock can retry a definite denial; deleted channels do not keep a lockdown active",async()=>{
  const f=fixture(), states={SendMessages:true};
  f.guild.roles.everyone={id:f.guild.id};
  const ch={id:CHAN,type:ChannelType.GuildText,permissionOverwrites:{
    cache:{get:()=>({allow:{has:flag=>flag===P.SendMessages && states.SendMessages===true},
      deny:{has:flag=>flag===P.SendMessages && states.SendMessages===false}})},
    edit:async(_,next)=>{if(!allowed)throw Object.assign(Error(),{code:50013});Object.assign(states,next);},
  }};
  let allowed=false,gone=false,network=false;
  f.msg.channel=ch;f.guild.channels.cache.set(CHAN,ch);
  f.guild.channels.fetch=async()=>{if(network || gone)throw Object.assign(Error(),{code:gone?10003:500});return ch;};
  await f.run("lock");
  assert.equal(f.cfg.channelLocks[CHAN],undefined);
  allowed=true;
  await f.run("lock");
  assert.equal(states.SendMessages,false);
  await f.run("unlock");
  assert.equal(states.SendMessages,true);
  await f.run("lockdown");await f.run("lockdown","confirm");
  network=true;
  await f.run("lockdown","off");
  assert.ok(f.cfg.channelLocks[CHAN]);
  network=false;gone=true;
  await f.run("lockdown","off");
  assert.equal(f.cfg.channelLocks[CHAN],undefined);
  assert.match(f.replies.at(-1).content,/1 deleted channels/);
});

test("lost lock replies retain the original permissions for a later retry and restore",async()=>{
  const f=fixture(), states={SendMessages:true};
  f.guild.roles.everyone={id:f.guild.id};
  let attempts=0;
  const ch={id:CHAN,type:ChannelType.GuildText,permissionOverwrites:{
    cache:{get:()=>({allow:{has:flag=>flag===P.SendMessages && states.SendMessages===true},
      deny:{has:flag=>flag===P.SendMessages && states.SendMessages===false}})},
    edit:async(_,next)=>{if(++attempts===1)throw Error("connection lost");Object.assign(states,next);},
  }};
  f.msg.channel=ch;f.guild.channels.cache.set(CHAN,ch);
  await f.run("lock");
  assert.equal(f.cfg.channelLocks[CHAN].before.SendMessages,true);
  await f.run("lock");
  assert.equal(states.SendMessages,false);
  await f.run("unlock");
  assert.equal(states.SendMessages,true);
});

test("anti-minor channels do not republish deleted or edited messages through snipe",async()=>{
  const f=fixture();
  f.cfg.antiminor={enabled:true,channels:[CHAN],mediaChannels:[]};
  const [edit]=client.listeners("messageUpdate"), [del]=client.listeners("messageDelete");
  const msg={...f.msg,content:"I'm 14",channel:f.msg.channel};
  del(msg);edit(msg,{...msg,content:"edited"});
  await f.run("snipe");
  assert.match(f.replies.at(-1).content,/nothing|no message/i);
  await f.run("editsnipe");
  assert.match(f.replies.at(-1).content,/nothing|no message/i);
});

test("large leveling configs are delivered as complete JSON attachments",async()=>{
  const f=fixture();
  f.cfg.xpPolicy={bonuses:Object.fromEntries(Array.from({length:100},(_,i)=>["user:"+String(100000+i),{factor:1.5,until:null}]))};
  f.msg.reply=async payload=>{assert.ok(payload.content.length<=2000);f.replies.push(payload);};
  await f.run("levelling","config");
  const file=f.replies.at(-1).files[0];
  assert.equal(file.name,"levelling-config.json");
  assert.equal(Object.keys(JSON.parse(file.attachment).bonuses).length,100);
});

test("manual XP rejects bot targets and a failed sweep never looks completed",async()=>{
  const f=fixture(), member=f.members.get(NINA);
  member.user.bot=true;
  await f.run("addxp",NINA,"100");await f.run("setlevel",NINA,"2");
  assert.equal(f.cfg.xp[NINA],undefined);
  f.members.set(client.user.id,{id:client.user.id,user:{...client.user,username:"Booster Bot"},roles:{cache:new Map(),highest:{position:0}}});
  await f.run("warn",client.user.id,"test");
  assert.equal(f.cfg.cases.length,0);
  f.guild.memberCount=f.members.size;
  f.guild.client=f.msg.client;
  // A complete main roster plus an unconfigured perks server cannot produce a sweep.
  f.guild.client.rest={get:async(_route,{query})=>query.get("after")==="0" ?
    [...f.members.values()].map(m=>({user:m.user,roles:[]})) : []};
  await f.run("booster","sweep");
  assert.match(f.replies.at(-1).content??"",/sweep unavailable/i);
});

test("avatar alias replies with an image embed and three format links for custom avatars", async (t) => {
  const f = fixture();
  const user = f.members.get(NINA).user;
  user.avatar = "example";
  user.displayAvatarURL = ({ extension, size }) => `https://cdn.discordapp.com/avatars/${NINA}/example.${extension}?size=${size}`;
  t.mock.method(client.users, "fetch", async (id) => f.members.get(id)?.user);
  const { createCanvas } = require("@napi-rs/canvas");
  const canvas = createCanvas(32, 32), context = canvas.getContext("2d");
  context.fillStyle = "#2a72cc"; context.fillRect(0, 0, 32, 32);
  t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(new URL(url).hostname, "cdn.discordapp.com");
    assert.equal(options.redirect, "error");
    return new Response(canvas.toBuffer("image/png"));
  });
  await f.run("av", NINA);
  const payload = f.replies[0];
  assert.deepEqual(payload.embeds, [{ color: 0x2a72cc, image: { url: user.displayAvatarURL({ extension: "png", size: 1024 }) } }]);
  assert.equal(payload.content, undefined);
  assert.equal(payload.allowedMentions.repliedUser, false);
  assert.deepEqual(payload.components[0].toJSON().components.map(({ label, url }) => [label, new URL(url).pathname.split(".").pop()]),
    [["PNG", "png"], ["JPG", "jpg"], ["WEBP", "webp"]]);

  f.msg.channel.permissionsFor = () => ({ has: () => false });
  f.msg.author.displayAvatarURL = () => "https://cdn.discordapp.com/embed/avatars/0.png";
  await f.run("avatar");
  const fallback = f.replies[1];
  assert.equal(fallback.embeds, undefined);
  assert.equal(fallback.content, "<https://cdn.discordapp.com/embed/avatars/0.png>");
  assert.deepEqual(fallback.components[0].toJSON().components.map(({ label })=>label), ["PNG"]);
});

test("avatar embed uses the dominant visible color and handles missing images", async (t) => {
  const f = fixture();
  const { createCanvas } = require("@napi-rs/canvas");
  const canvas = createCanvas(32, 32), context = canvas.getContext("2d");
  let kind = "image", requests = 0;
  f.msg.author.displayAvatarURL = ({ size }) => `https://cdn.discordapp.com/embed/avatars/42.png?size=${size}`;
  t.mock.method(global, "fetch", async () => {
    requests++;
    if (kind === "failure") throw new Error("unavailable");
    return new Response(canvas.toBuffer("image/png"));
  });
  // Transparent pixels must not darken the color.
  context.fillStyle = "#e02040"; context.fillRect(0, 0, 16, 32);
  context.fillStyle = "#1060d0"; context.fillRect(16, 0, 8, 32);
  await f.run("av");
  assert.equal(f.replies.at(-1).embeds[0].color, 0xe02040);
  const afterFirst = requests;
  await f.run("av");
  assert.equal(requests, afterFirst);

  // A changed avatar URL must get its own color, even for the same user.
  f.msg.author.displayAvatarURL = ({ size }) => `https://cdn.discordapp.com/embed/avatars/43.png?size=${size}`;
  context.clearRect(0, 0, 32, 32);
  context.fillStyle = "#107080"; context.fillRect(0, 0, 32, 32);
  await f.run("avatar");
  assert.equal(f.replies.at(-1).embeds[0].color, 0x107080);

  // An unavailable or entirely transparent image should still return the embed.
  kind = "failure";
  f.msg.author.displayAvatarURL = ({ size }) => `https://cdn.discordapp.com/embed/avatars/44.png?size=${size}`;
  await f.run("av");
  assert.ok(f.replies.at(-1).embeds[0].image.url);
  assert.equal(f.replies.at(-1).embeds[0].color, 0xd6c7b5);
  kind = "image";
  await f.run("av");
  assert.equal(f.replies.at(-1).embeds[0].color, 0x107080);
  f.msg.author.displayAvatarURL = ({ size }) => `https://cdn.discordapp.com/embed/avatars/45.png?size=${size}`;
  context.clearRect(0, 0, 32, 32);
  await f.run("av");
  assert.equal(f.replies.at(-1).embeds[0].color, 0xd6c7b5);

  f.msg.channel.permissionsFor = () => ({ has: () => false });
  const before = requests;
  await f.run("avatar");
  assert.equal(requests, before);
  assert.equal(f.replies.at(-1).embeds, undefined);
});

test("AFK uses the requested plain text while retaining the reason for mentions", async (t) => {
  const f = fixture(",afk away for dinner");
  const dispatch = client.listeners("messageCreate")[0];
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  await dispatch(f.msg);
  assert.equal(f.replies.at(-1).content, "you're now afk.");
  const other = f.members.get(NINA);
  await dispatch({ ...f.msg, author: other.user, member: other, content: "hello", mentions: { users: new Collection([[ALEX, f.msg.author]]) } });
  assert.match(f.replies.at(-1).content, /away for dinner/);
  Date.now.mock.mockImplementation(() => now + (10 * 60 + 32) * 60_000);
  await dispatch({ ...f.msg, content: "back" });
  assert.equal(f.replies.at(-1).content, "removed your afk (**afk for 10h 32m**).");
  const count = f.replies.length;
  await dispatch({ ...f.msg, content: "still back" });
  assert.equal(f.replies.length, count);
});

test("first protected command resolves application owner, even with no guild permission", async (t) => {
  const prior = process.env.BOT_OWNER_ID, app = client.application;
  delete process.env.BOT_OWNER_ID;
  client.application = { fetch: async () => ({ owner: { id: ALEX } }) };
  t.after(() => { client.application = app; if (prior !== undefined) process.env.BOT_OWNER_ID = prior; });
  const f = fixture(",antiminor on");
  f.msg.member.permissions = { has: () => false };
  await client.listeners("messageCreate")[0](f.msg);
  assert.equal(f.cfg.antiminor.enabled, true);
  const other = f.members.get(NINA);
  other.permissions = { has: () => true };
  await client.listeners("messageCreate")[0]({ ...f.msg, author: other.user, member: other, content: ",antiminor off" });
  assert.equal(f.cfg.antiminor.enabled, true);
});

test("booster sweep reports whether setup or the perks scan failed and issues no kicks", async (t) => {
  const f = fixture(), perk = fixture(), logs = [], kicks = [];
  let scenario = "permission";
  const service = {
    guilds: client.guilds,
    rest: { get: async (route, { query }) => {
      const id = route.split("/")[2];
      if (id === perk.guild.id) {
        if (scenario === "permission") throw Object.assign(new Error("sensitive detail"), { code: 50013 });
        if (scenario === "timeout") throw Object.assign(new Error("sensitive detail"), { name: "TimeoutError" });
        return [];
      }
      return query.get("after") === "0"
        ? [...f.members.values()].map(member => ({ user: member.user, roles: [] })) : [];
    } },
  };
  f.guild.client = service;
  perk.guild.client = service;
  perk.guild.members.me = { permissions: { has: () => true } };
  perk.guild.members.fetch = async () => { kicks.push("inspection must not run"); };
  perk.guild.roles.cache.set(ROLE, { id: ROLE, editable: true, permissions: { has: () => false } });
  Object.assign(f.cfg.booster, { enabled: true, autoSweep: true, autoKick: true,
    perksGuildId: perk.guild.id, perksRoleId: ROLE, accessBinding: perk.guild.id + ":" + ROLE });
  client.guilds.cache.set(f.guild.id, f.guild);
  t.after(() => { client.guilds.cache.delete(f.guild.id); client.guilds.cache.delete(perk.guild.id); });
  t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
  const { runAutoBoosters } = require("../../index");
  const run = async () => {
    logs.length = 0;
    await runAutoBoosters();
    assert.deepEqual(kicks, []);
    return logs.join("\n");
  };

  assert.match(await run(), /perks server.*unavailable/i);
  client.guilds.cache.set(perk.guild.id, perk.guild);
  f.cfg.booster.accessBinding = null;
  assert.match(await run(), /access role.*not authorized/i);
  f.cfg.booster.accessBinding = perk.guild.id + ":" + ROLE;
  const failed = await run();
  assert.match(failed, /perks.*member scan.*50013/i);
  assert.doesNotMatch(failed, /sensitive detail/);
  scenario = "timeout";
  assert.match(await run(), /scan timed out/i);
  scenario = "incomplete";
  assert.match(await run(), /member roster was incomplete/i);
});


test("booster exempt accepts uncached role IDs and scopes them to the right server", async (t) => {
  const f = fixture(), perk = fixture(), b = f.cfg.booster;
  f.msg.client = client;
  b.perksGuildId = perk.guild.id;
  client.guilds.cache.set(perk.guild.id, perk.guild);
  t.after(() => client.guilds.cache.delete(perk.guild.id));
  const unknown = () => Object.assign(new Error("Unknown Role"), { code: 10011 });
  f.guild.roles.fetch = async id => { if (id === ROLE) return { id, name: "Main VIP" }; throw unknown(); };
  perk.guild.roles.fetch = async id => { if (id === CHAN) return { id, name: "Perks VIP" }; throw unknown(); };
  await f.run("booster", "exempt", ROLE);
  await f.run("booster", "exempt", "add", `<@&${CHAN}>`);
  await f.run("booster", "exempt", "add", OTHER);
  assert.deepEqual(b.exemptRoles, [ROLE]);
  assert.deepEqual(b.perksExemptRoles, [CHAN]);
  await f.run("booster", "exempt", "remove", CHAN);
  assert.deepEqual(b.perksExemptRoles, []);

  const previous = b.perksGuildId;
  await f.run("booster", "perks");
  assert.equal(b.perksGuildId, previous);
  assert.ok(f.replies.at(-1).files?.length);
});

test("boost loss sends the configured template, removes access, logs and deduplicates", async (t) => {
  const f = fixture(), perk = fixture(), member = f.members.get(NINA);
  const messages = [], log = [];
  member.client = client;
  member.premiumSince = null;
  member.send = async (p) => messages.push(p);
  client.guilds.cache.set(perk.guild.id, perk.guild);
  t.after(() => client.guilds.cache.delete(perk.guild.id));
  perk.guild.roles.cache.set(ROLE, { editable: true, permissions: { has: () => false } });
  const target = perk.members.get(NINA);
  target.roles.cache.set(ROLE, {});
  target.roles.remove = async id => target.roles.cache.delete(id);
  target.kick = async () => assert.fail("the event cannot bypass the sweep grace");
  perk.guild.members.fetch = async () => target;
  f.guild.channels.cache.set(CHAN, { send: async p => log.push(p) });
  Object.assign(f.cfg.booster, { enabled: true, logChannel: CHAN, perksGuildId: perk.guild.id, perksRoleId: ROLE, accessBinding: perk.guild.id + ":" + ROLE });
  await f.run("booster", "dm", "on");
  await f.run("booster", "unboostmsg", "{USER}", "stopped", "boosting", "{server}", "({Guild})");
  const update = client.listeners("guildMemberUpdate")[0];
  for (let i=0; i<2; i++) await update({ ...member, premiumSince: new Date() }, member);
  assert.deepEqual(messages.map(m=>m.content), [`<@${NINA}> stopped boosting Orbit (Orbit)`]);
  assert.equal(target.roles.cache.has(ROLE), false);
  assert.equal(log.length, 1);
});

test("booster DM tests deliver the configured templates to the caller without recording an event", async () => {
  const f = fixture(), member = f.members.get(ALEX), messages = [];
  member.send = async payload => { messages.push(payload); };
  await f.run("booster", "boostmsg", "Thanks", "{USER}", "for", "{guild}");
  await f.run("booster", "unboostmsg", "Goodbye", "{user}", "from", "{SERVER}");
  const before = structuredClone(f.cfg.booster);
  await f.run("booster", "dm", "test");
  await f.run("unboost", "dm", "test");
  await f.run("booster", "unboost", "dm", "test");
  await f.run("booster", "dm", "test!");
  await f.run("unboost", "dm", "test!");
  assert.deepEqual(messages.map(m => m.content), [
    `Thanks <@${ALEX}> for Orbit`, `Goodbye <@${ALEX}> from Orbit`, `Goodbye <@${ALEX}> from Orbit`,
    `Thanks <@${ALEX}> for Orbit`, `Goodbye <@${ALEX}> from Orbit`,
  ]);
  assert.ok(messages.every(m => JSON.stringify(m.allowedMentions) === JSON.stringify({ parse: [] })));
  assert.deepEqual(f.cfg.booster, before);
  assert.equal(f.cfg.boosterState?.notifications, undefined);
  assert.match(f.replies.at(-1).content, /enable Booster.*booster enable.*enable DMs.*booster dm on/i);
  await f.run("booster", "dm", "test", "extra");
  assert.equal(messages.length, 5);
  assert.deepEqual(f.cfg.booster, before);
});

test("a test DM does not prevent a later real boost or unboost notification", async () => {
  const f = fixture(), member = f.members.get(ALEX), messages = [];
  member.send = async payload => { messages.push(payload.content); };
  Object.assign(f.cfg.booster, { enabled: true, dm: true, boostThanks: true, boostMsg: "Welcome {user}", unboostMsg: "Bye {user}" });
  await f.run("booster", "dm", "test");
  await f.run("unboost", "dm", "test");
  const update = client.listeners("guildMemberUpdate")[0];
  member.premiumSince = new Date();
  await update({ premiumSince: null }, member);
  await update({ premiumSince: new Date() }, { ...member, premiumSince: null });
  assert.deepEqual(messages, [`Welcome <@${ALEX}>`, `Bye <@${ALEX}>`, `Welcome <@${ALEX}>`, `Bye <@${ALEX}>`]);
});

test("booster DM test reports a delivery failure without changing settings", async () => {
  const f = fixture();
  f.members.get(ALEX).send = async () => { throw Object.assign(new Error("closed"), { code: 50007 }); };
  const before = structuredClone(f.cfg.booster);
  await f.run("booster", "dm", "test");
  assert.match(f.replies.at(-1).content, /couldn't deliver.*DMs are open/i);
  assert.deepEqual(f.cfg.booster, before);
  assert.equal(f.cfg.boosterState?.notifications, undefined);
});

test("unboost test is administrator protected in command dispatch", async () => {
  const f = fixture(); let sent = 0;
  f.members.get(ALEX).send = async () => { sent++; };
  f.msg.member.permissions = { has: () => false };
  await client.listeners("messageCreate")[0]({ ...f.msg, content: ",unboost dm test" });
  assert.equal(sent, 0);
  assert.equal(cmds.get("unboost").perm, P.Administrator);
});

test("booster DM on and off control live boost and unboost deliveries", async () => {
  const f = fixture(), member = f.members.get(ALEX), messages = [];
  member.send = async payload => messages.push(payload.content);
  Object.assign(f.cfg.booster, { enabled: true, boostMsg: "Boost {user}", unboostMsg: "Unboost {user}" });
  const update = client.listeners("guildMemberUpdate")[0];
  await f.run("booster", "dm", "off");
  member.premiumSince = new Date();
  await update({ premiumSince: null }, member);
  await update({ premiumSince: new Date() }, { ...member, premiumSince: null });
  assert.deepEqual(messages, []);
  await f.run("booster", "dm", "on");
  member.premiumSince = new Date(Date.now() + 1000);
  await update({ premiumSince: null }, member);
  await update({ premiumSince: new Date() }, { ...member, premiumSince: null });
  assert.deepEqual(messages, [`Boost <@${ALEX}>`, `Unboost <@${ALEX}>`]);
});
