const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChannelType, Collection, PermissionFlagsBits: P } = require("discord.js");
const { readLevelHistory } = require("../../src/features/leveling/level-history");
const { syncLevelRoles } = require("../../src/features/leveling/level-sync");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "djk-sync-"));
process.env.CONFIG_PATH = path.join(dir, "config.json");
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { client, cumulative, G, levelOf } = require("../../index");

const DJK = "100000000000000001", OTHER = "100000000000000002", GUILD = "100000000000000003", CHAN = "100000000000000004";
const A = "200000000000000001", B = "200000000000000002", C = "200000000000000003", LEFT = "200000000000000004";
const BRONZE = "300000000000000001", SILVER = "300000000000000002";
const mid = (n) => String(500000000000000000n + BigInt(n));
const announce = (n, content, extra = {}) => ({ id: mid(n), author: { id: DJK, bot: true }, content, ...extra });

test("history reaches the oldest page and reads only verified publisher mentions in the DJK format", async () => {
  const pages = [
    [
      announce(10, `<@${A}>has reached lvl **19** 𓂃\n<@${B}> has reached lvl **30** 𓂃   you earned <@&${SILVER}>.`),
      announce(9, `<@${A}> has reached lvl 999`, { author: { id: OTHER, bot: true } }),
      announce(8, `<@${A}> has reached lvl 500`, { webhook_id: OTHER }),
      announce(7, `<@${A}> has reached lvl 600`, { author: { id: DJK, bot: false } }),
    ],
    [
      announce(4, "", { embeds: [{ description: `**<@!${A}>** has reached level **21**`, fields: [{ value: `<@${C}> reached level **1001**` }] }] }),
      announce(5, `> <@${A}> has reached lvl 70\n\`\`\`\n<@${A}> has reached lvl 71\n\`\`\``),
      announce(3, "", { components: [{ type: 17, components: [{ type: 10, content: `<@${A}> has reached lvl 25` }] }] }),
    ],
    [],
  ];
  const cursors = [];
  const result = await readLevelHistory({ publisher: DJK, listPage: async ({ limit, before }) => {
    assert.equal(limit, 100); cursors.push(before); return pages.shift();
  } });
  assert.deepEqual(cursors, [undefined, mid(7), mid(3)]);
  assert.equal(result.scanned, 7);
  assert.equal(result.authored, 4);
  assert.equal(result.announcements, 5);
  assert.equal(result.invalid, 0);
  assert.deepEqual(new Map(result.levels), new Map([[A, 25], [B, 30], [C, 1001]]));
});

test("ambiguous names, decimals, huge values and multiple claims cannot become XP", async () => {
  const rows = [
    announce(9, "@Example has reached lvl 5"),
    announce(8, `<@${A}> has reached lvl 20.5`),
    announce(7, `<@${A}> has reached lvl **20**.5`),
    announce(6, `<@${A}> has reached lvl 10001`),
    announce(5, `<@${A}> has reached lvl 9 <@${B}> has reached lvl 10`),
    announce(4, ""),
  ];
  const result = await readLevelHistory({ publisher: DJK, listPage: async ({ before }) => before ? [] : rows });
  assert.equal(result.levels.size, 0);
  assert.equal(result.invalid, 5);
  assert.equal(result.unreadable, 1);
  assert.deepEqual(result.invalidMessages, rows.slice(0, 5).map((row) => row.id));
});

test("a repeated page fails; cancellation stops between pages without a second request", async () => {
  const row = announce(8, `<@${A}> has reached lvl 10`);
  await assert.rejects(readLevelHistory({ publisher: DJK, listPage: async () => [row] }), /repeated/);
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(readLevelHistory({
    publisher: DJK, signal: controller.signal, listPage: async () => { calls++; return [row]; },
    progress: () => controller.abort(),
  }), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("member reconciliation preserves higher XP and keeps role-only and former members separate", async () => {
  const xp = { [B]: { total: cumulative(60) + 66, last: 200, migration: "previous" }, [LEFT]: { total: 19, last: 0 } };
  const state = { xp, levelRewards: { 5: BRONZE, 25: SILVER } };
  const guild = { id: GUILD, roles: { cache: new Map([[BRONZE, {}], [SILVER, {}]]) } };
  const members = [A, B, C].map((id) => ({ user: { id }, roles: id === C ? [SILVER] : [BRONZE] }));
  const result = await syncLevelRoles({
    guild, history: { levels: new Map([[A, 19], [B, 30], [LEFT, 40]]) }, getState: () => state, cumulative,
    listPage: async () => members, commit: (state, next) => { state.xp = next; },
  });
  assert.equal(result.matchedLogs, 2);
  assert.equal(result.rolesOnly, 1);
  assert.equal(result.unmatchedLogs, 1);
  assert.equal(levelOf(state.xp[A].total).level, 19);
  assert.equal(levelOf(state.xp[C].total).level, 25);
  assert.equal(state.xp[B].total, xp[B].total);
  assert.equal(state.xp[B].last, 200);
  assert.deepEqual(state.xp[LEFT], xp[LEFT]);
});

test("full scan handles 51,200 messages in bounded pages without retaining message objects", async () => {
  const total = 51_200;
  let requests = 0;
  const result = await readLevelHistory({ publisher: DJK, listPage: async ({ limit, before }) => {
    requests++;
    const last = before ? Number(BigInt(before) - 500000000000000000n) - 1 : total;
    return Array.from({ length: Math.min(limit, last) }, (_, i) => announce(last - i, `<@${A}> has reached lvl ${last - i === 1 ? 35 : 2}`));
  } });
  assert.equal(requests, 513);
  assert.equal(result.scanned, total);
  assert.equal(result.levels.size, 1);
  assert.equal(result.levels.get(A), 35);
});

test("command checks staff and channel permissions, previews, blocks ambiguous apply and works without role mappings", async () => {
  const seen = [];
  const replies = [];
  const staff = { permissions: { has: (permission) => permission === P.ManageGuild } };
  const bot = {};
  let canRead = false;
  const channel = { id: CHAN, type: ChannelType.GuildText,
    permissionsFor: (who) => ({ has: (permissions) => permissions.includes(P.ReadMessageHistory) && (who === bot || canRead) }) };
  const guild = { id: GUILD, name: "DJK test", roles: { cache: new Map() },
    members: { me: bot }, channels: { cache: new Collection([[CHAN, channel]]) } };
  const cmd = `,levelling sync <#${CHAN}> ${DJK}`;
  let bad = false, fetchFails = false, revokeOnMembers = false;
  const m = { guild, member: staff, author: { id: A, username: "Staff" }, channel,
    mentions: { users: new Collection() }, attachments: new Collection(),
    client: { user: { id: OTHER }, rest: { get: async (route, options) => {
      seen.push(route);
      if (route === `/channels/${CHAN}/messages`) {
        assert.equal(options.query.get("limit"), "100");
        if (options.query.has("before")) {
          if (fetchFails) throw Object.assign(new Error("permissions changed"), { code: 50001 });
          return [];
        }
        return [announce(9, `<@${A}> has reached lvl **19**`), ...(bad ? [announce(7, "@display has reached lvl 99")] : [])];
      }
      assert.equal(route, `/guilds/${GUILD}/members`);
      if (revokeOnMembers) canRead = false;
      return [{ user: { id: A }, roles: [] }];
    } } },
    reply: async (p) => { replies.push(p); return { delete: async () => {}, edit: async (edit) => replies.push(edit) }; } };
  const dispatch = client.listeners("messageCreate")[0];
  await dispatch({ ...m, content: cmd });
  assert.equal(seen.length, 0);
  assert.match(replies.at(-1).content, /Read Message History/);
  canRead = true;
  await dispatch({ ...m, member: { permissions: { has: () => false } }, content: cmd });
  assert.equal(seen.length, 0);
  await dispatch({ ...m, content: cmd + " preview" });
  assert.deepEqual(G(GUILD).xp, {});
  assert.ok(replies.at(-1).files[0].attachment.length);
  bad = true;
  await dispatch({ ...m, content: cmd });
  assert.match(replies.at(-1).content, /No sync changes were saved/);
  assert.deepEqual(G(GUILD).xp, {});
  bad = false;
  fetchFails = true;
  await dispatch({ ...m, content: cmd });
  assert.deepEqual(G(GUILD).xp, {});
  fetchFails = false;
  revokeOnMembers = true;
  await dispatch({ ...m, content: cmd });
  assert.match(replies.at(-1).content, /Access to the source channel changed/);
  assert.deepEqual(G(GUILD).xp, {});
  canRead = true;
  revokeOnMembers = false;
  await dispatch({ ...m, content: cmd });
  assert.equal(levelOf(G(GUILD).xp[A].total).level, 19);
  assert.equal(JSON.parse(fs.readFileSync(process.env.CONFIG_PATH)).guilds[GUILD].xp[A].total, cumulative(19));
});

test("configured owner may sync history without staff permissions, while bot access remains required", async (t) => {
  const prior = process.env.BOT_OWNER_ID;
  process.env.BOT_OWNER_ID = A;
  t.after(() => { if (prior === undefined) delete process.env.BOT_OWNER_ID; else process.env.BOT_OWNER_ID = prior; });
  const bot = {}, staff = { permissions: { has: () => false } }, replies = [];
  let botAccess = false, scans = 0;
  const channel = { id: CHAN, type: ChannelType.GuildText,
    permissionsFor: (who) => ({ has: () => who === bot && botAccess }) };
  const guild = { id: "100000000000000098", name: "Levels", roles: { cache: new Map() },
    members: { me: bot }, channels: { cache: new Collection([[CHAN, channel]]) } };
  const message = { guild, member: staff, author: { id: A, username: "Owner" }, channel,
    mentions: { users: new Collection() }, attachments: new Collection(),
    client: { user: { id: OTHER }, rest: { get: async (route, { query }) => {
      scans++;
      if (route.startsWith("/channels")) return query.get("before") ? [] : [announce(1, `<@${A}> has reached lvl 19`)];
      return [{ user: { id: A }, roles: [] }];
    } } },
    reply: async (payload) => { replies.push(payload); return { edit: async () => {}, delete: async () => {} }; },
    content: `,levelling sync <#${CHAN}> ${DJK}` };
  const dispatch = client.listeners("messageCreate")[0];
  await dispatch({ ...message });
  assert.equal(scans, 0);
  assert.match(replies.at(-1).content, /Read Message History/);
  botAccess = true;
  await dispatch({ ...message });
  assert.equal(levelOf(G(guild.id).xp[A].total).level, 19);
});
