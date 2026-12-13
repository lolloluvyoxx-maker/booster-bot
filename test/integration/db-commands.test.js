const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Collection } = require("discord.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xx-db-test-"));
process.env.CONFIG_PATH = path.join(dir, "config.json");
process.env.BOT_OWNER_ID = "100000000000000019";
after(() => fs.rmSync(dir, { force: true, recursive: true }));
const guildId = "100000000000000011", other = "100000000000000012", owner = "100000000000000019";
const key = guildId + "-" + owner;
const state = {
  futureData: { marker: "keep" },
  guilds: {
    [guildId]: { prefix: "!", xp: { [owner]: { total: 200, last: 7 } }, cases: [{ id: 1 }] },
    [other]: { xp: { private: { total: 1000 } } },
  },
  afk: { [key]: { reason: "away", at: 10 }, [other + "-" + owner]: { reason: "different guild", at: 20 } },
};
const original = JSON.stringify(state);
fs.writeFileSync(process.env.CONFIG_PATH, original);
const { client, G } = require("../../index");
const dispatch = client.listeners("messageCreate")[0];

function fixture() {
  const replies = [], dms = [];
  const message = {
    guild: { id: guildId, ownerId: other }, channel: { id: "123" },
    author: { id: owner, send: async (payload) => { dms.push(payload); } },
    attachments: new Collection(), mentions: { users: new Collection() },
    reply: async (payload) => { replies.push(payload); },
  };
  const run = (content) => dispatch({ ...message, content: ",db " + content });
  return { dms, replies, message, run };
}

test("bot owner gets a complete export and inspection by DM without altering XP, AFK or storage", async (t) => {
  const f = fixture();
  await f.run("export");
  const file = f.dms[0].files[0];
  const exported = JSON.parse(file.attachment.toString());
  assert.deepEqual(exported.data, state);
  assert.equal(f.replies[0].content, "Sent by DM.");
  assert.equal(f.replies[0].files, undefined);
  await f.run("inspect");
  assert.match(f.dms[1].content, /AFK records: 2/);
  assert.match(f.dms[1].content, new RegExp(`${guildId}: 1 with XP / 1 records`));
  assert.match(f.dms[1].content, new RegExp(`${other}: 1 with XP / 1 records`));
  const csv = f.dms[2].files[0].attachment.toString();
  assert.match(csv, new RegExp(`"${guildId}","${owner}","200"`));
  assert.match(csv, new RegExp(`"${other}","private","1000"`));
  assert.deepEqual(JSON.parse(f.dms[3].files[0].attachment.toString()).data, state);

  exported.data.guilds[guildId].xp = {};
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify(exported)));
  f.message.attachments.set("file", { name: file.name, url: "https://cdn.discordapp.com/attachments/1/2/backup.json" });
  await dispatch({ ...f.message, guild: null, content: ",db inspect" });
  assert.match(f.dms[4].content, /XP records: 1/);
  assert.doesNotMatch(f.dms[5].files[0].attachment.toString(), new RegExp(owner));
  assert.equal(G(guildId).xp[owner].total, 200);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, "utf8"), original);
});

test("rejects guild owners and handles invalid backups; closed DMs never send data to the channel", async (t) => {
  const f = fixture();
  f.message.author.id = other;
  await f.run("export");
  assert.match(f.replies.at(-1).content, /Only the bot owner/);
  assert.equal(f.dms.length, 0);

  f.message.author.id = owner;
  f.message.attachments.set("file", { name: "backup.json", url: "https://cdn.discordapp.com/attachments/1/2/backup.json" });
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({
    schemaVersion: 2, data: { guilds: [], afk: {} },
  })));
  await f.run("inspect");
  assert.match(f.replies.at(-1).content, /Upload the backup and run/);
  await dispatch({ ...f.message, guild: null, content: ",db inspect" });
  assert.match(f.replies.at(-1).content, /Couldn't read/);
  assert.equal(f.dms.length, 0);

  f.message.author.send = async () => { throw new Error("DMs closed"); };
  await f.run("export");
  assert.match(f.replies.at(-1).content, /Couldn't complete DM delivery/);
  assert.ok(f.replies.every((reply) => !reply.files));
});

test("large exports are compressed without dropping records and can be read back in DM", async (t) => {
  const f = fixture();
  const guild = G(guildId);
  guild.large = "A".repeat(8 * 1024 * 1024);
  t.after(() => delete guild.large);
  await f.run("export");
  const file = f.dms[0].files[0];
  assert.equal(file.name, "xx-db.json.gz");
  const { gunzipSync } = require("node:zlib");
  const decoded = JSON.parse(gunzipSync(file.attachment));
  assert.equal(decoded.data.guilds[guildId].large, guild.large);
  assert.deepEqual(decoded.data.guilds[other], state.guilds[other]);
  t.mock.method(global, "fetch", async () => new Response(file.attachment));
  f.message.attachments.set("file", { name: file.name, url: "https://cdn.discordapp.com/attachments/1/2/backup.json.gz" });
  await dispatch({ ...f.message, guild: null, content: ",db inspect" });
  assert.match(f.dms[1].content, /Servers: 2/);
  assert.equal(f.dms[3].files[0].name, "xx-db.json.gz");
  assert.equal(JSON.parse(gunzipSync(f.dms[3].files[0].attachment)).data.guilds[guildId].large, guild.large);
});

test("looks up application ownership when the gateway has not populated it", async (t) => {
  const f = fixture();
  const configured = process.env.BOT_OWNER_ID;
  delete process.env.BOT_OWNER_ID;
  t.after(() => { process.env.BOT_OWNER_ID = configured; });
  let requests = 0;
  f.message.client = { application: { fetch: async () => {
    requests++;
    return { owner: { ownerId: owner, id: other } };
  } } };
  await f.run("inspect");
  assert.equal(requests, 1);
  assert.equal(f.dms.length, 3);
  assert.match(f.dms[0].content, /Current bot database/);
});

test("reads every XP entry from a legacy server backup and keeps the live database unchanged", async (t) => {
  const f = fixture();
  const xp = Object.fromEntries(Array.from({ length: 2467 }, (_, index) => [
    String(300000000000000000n + BigInt(index)), { total: index + 100, last: index },
  ]));
  const backup = { schemaVersion: 1, guildId, exportedAt: "2026-11-29T05:10:53.660Z", data: {
    guild: { xp, customField: { preserved: true } }, afk: {},
  } };
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify(backup)));
  f.message.attachments.set("file", { name: "backup.json", url: "https://cdn.discordapp.com/attachments/1/2/backup.json" });
  await dispatch({ ...f.message, guild: null, content: ",db inspect" });
  assert.match(f.dms[0].content, /XP records: 2467/);
  const rows = f.dms[1].files[0].attachment.toString().trim().split("\r\n");
  assert.equal(rows.length, 2468);
  assert.match(rows[1], /"300000000000000000","100","1","0","155","0"/);
  assert.match(rows.at(-1), /"300000000000002466","2566"/);
  const full = JSON.parse(f.dms[2].files[0].attachment.toString());
  assert.deepEqual(full.data.guilds[guildId], backup.data.guild);
  assert.equal(G(guildId).xp[owner].total, 200);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, "utf8"), original);
});

test("XP report preserves invalid records and neutralizes spreadsheet formulas", async (t) => {
  const f = fixture();
  const backup = { schemaVersion: 2, data: { guilds: {
    [guildId]: { xp: { "=formula": { total: "not a number", last: 20 } } },
  }, afk: {} } };
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify(backup)));
  f.message.attachments.set("file", { name: "backup.json", url: "https://cdn.discordapp.com/attachments/1/2/backup.json" });
  await dispatch({ ...f.message, guild: null, content: ",db inspect" });
  const csv = f.dms[1].files[0].attachment.toString();
  assert.match(csv, /"'=formula","not a number","","","","20"/);
  assert.match(f.dms[0].content, new RegExp(`${guildId}: 0 with XP / 1 records \\(1 invalid\\)`));
  assert.deepEqual(JSON.parse(f.dms[2].files[0].attachment.toString()).data, backup.data);
});

test('read preserves every backup envelope field and PostgreSQL snapshot metadata', async t => {
  const f = fixture();
  const backup = { schemaVersion: 2, exportedAt: '2026-01-02T03:04:05.000Z', futureMetadata: { custom: ['kept'] },
    postgresSnapshot: { version: 1, tables: { level_announcement_outbox: [{ ordinal: '7', retry_at: '987654321', payload: { id: 'p' } }] }, sequences: { xp_ledger: { last_value: '22', is_called: true } } },
    data: { guilds: { [guildId]: { xp: {} } }, afk: {} } };
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(backup)));
  f.message.attachments.set('file', { name: 'backup.json', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json' });
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  const copy = JSON.parse(f.dms[2].files[0].attachment.toString());
  assert.deepEqual(copy, backup);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), original);
});

test("reads a multipart export in any order and reports missing or duplicate parts", async t => {
  const f = fixture();
  const backup = { schemaVersion: 2, exportedAt: '2026-01-02T03:04:05.000Z', data: state, note: { preserved: true } };
  const compressed = require('node:zlib').gzipSync(Buffer.from(JSON.stringify(backup)));
  const midpoint = Math.ceil(compressed.length / 2);
  const chunks = [compressed.subarray(0, midpoint), compressed.subarray(midpoint)];
  t.mock.method(global, 'fetch', async url => new Response(chunks[Number(new URL(url).pathname.at(-1)) - 1]));
  const part = index => ({ name: `xx-db.json.gz.part-00${index}-of-002`,
    url: `https://cdn.discordapp.com/attachments/1/2/${index}`, size: chunks[index - 1].length });
  f.message.attachments.set('second', part(2));
  f.message.attachments.set('first', part(1));
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.deepEqual(JSON.parse(f.dms[2].files[0].attachment.toString()), backup);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), original);
  f.message.attachments.delete('first');
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.replies.at(-1).content, /parts are missing/);
  f.message.attachments.set('duplicate', part(2));
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.replies.at(-1).content, /duplicated/);
});

test("read explains corrupt and unsupported backup files without changing data", async t => {
  const f = fixture();
  let data = Buffer.from('not a gzip');
  t.mock.method(global, 'fetch', async () => new Response(data));
  f.message.attachments.set('file', { name: 'backup.json.gz', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json.gz' });
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.replies.at(-1).content, /gzip file is damaged/);
  f.message.attachments.get('file').name = 'backup.json';
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.replies.at(-1).content, /not valid JSON/);
  data = Buffer.from(JSON.stringify({ schemaVersion: 2, data: { other: true } }));
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.replies.at(-1).content, /not a recognized bot backup/);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), original);
});

test('replying to a multipart bot export reads all consecutive DM parts, including more than ten', async t => {
  const f = fixture();
  const backup = { schemaVersion: 2, exportedAt: '2026-01-02T03:04:05.000Z', data: state };
  const compressed = require('node:zlib').gzipSync(Buffer.from(JSON.stringify(backup)));
  const total = 12;
  const chunks = Array.from({ length: total }, (_, i) => compressed.subarray(
    Math.floor(i * compressed.length / total), Math.floor((i + 1) * compressed.length / total)));
  t.mock.method(global, 'fetch', async url => new Response(chunks[Number(new URL(url).pathname.split('/').at(-1)) - 1]));
  const bot = '100000000000000099';
  const messages = chunks.map((chunk, i) => {
    const number = i + 1;
    const attachment = { name: `xx-db.json.gz.part-${String(number).padStart(3, '0')}-of-012`,
      url: `https://cdn.discordapp.com/attachments/1/2/${number}`, size: chunk.length };
    return { id: String(300000000000000000n + BigInt(i)), author: { id: bot },
      content: `Database backup part ${number}/${total}. Keep all parts together.`,
      attachments: new Collection([['file', attachment]]) };
  });
  const source = messages[10];
  let reads = 0;
  f.message.client = { user: { id: bot } };
  f.message.channel.messages = { fetch: async options => {
    reads++;
    assert.deepEqual(options, { around: source.id, limit: 25 });
    return new Collection(messages.toReversed().map(message => [message.id, message]));
  } };
  f.message.reference = { messageId: source.id };
  f.message.fetchReference = async () => source;
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.equal(reads, 1);
  assert.deepEqual(JSON.parse(f.dms[2].files[0].attachment.toString()), backup);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), original);
  messages[4].content = 'not an export part';
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.replies.at(-1).content, /messages are missing or interrupted/);
  assert.equal(f.dms.length, 3);
});

test('db read sends the previous database first and atomically replaces local data', async t => {
  const f = fixture();
  const replacement = { guilds: { [guildId]: { xp: { [owner]: { total: 999, last: 42 } }, custom: 'restored' } },
    afk: { test: { reason: 'back' } }, extra: { kept: true } };
  const backup = { schemaVersion: 2, exportedAt: '2026-01-01T00:00:00.000Z', data: replacement };
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(backup)));
  f.message.attachments.set('file', { name: 'backup.json', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json' });
  const originalSend = f.message.author.send;
  let sentBeforeWrite = false;
  f.message.author.send = async payload => {
    assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), original);
    sentBeforeWrite = true;
    return originalSend(payload);
  };
  await dispatch({ ...f.message, guild: null, content: ',db read' });
  assert.equal(sentBeforeWrite, true);
  assert.equal(JSON.parse(f.dms[0].files[0].attachment.toString()).data.guilds[guildId].xp[owner].total, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.CONFIG_PATH, 'utf8')), replacement);
  assert.equal(G(guildId).xp[owner].total, 999);
  assert.match(f.replies.at(-1).content, /Database replaced/);
  assert.match(f.replies.at(-1).content, /Restored 1 XP records across 1 servers/);
});

test('db read does not overwrite if the pre-restore backup cannot be delivered', async t => {
  const f = fixture();
  const before = fs.readFileSync(process.env.CONFIG_PATH, 'utf8');
  const backup = { schemaVersion: 2, data: { guilds: {}, afk: {} } };
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(backup)));
  f.message.attachments.set('file', { name: 'backup.json', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json' });
  f.message.author.send = async () => { throw new Error('closed DMs'); };
  await dispatch({ ...f.message, guild: null, content: ',db read' });
  assert.match(f.replies.at(-1).content, /Couldn't send the safety backup/);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), before);
  assert.equal(G(guildId).xp[owner].total, 999);
});

test('db read refuses to restore when its safety backup would be too large to read back', async t => {
  const f = fixture(), guild = G(guildId);
  const before = fs.readFileSync(process.env.CONFIG_PATH, 'utf8');
  guild.largeSafetyData = 'x'.repeat(128 * 1024 * 1024);
  t.after(() => { delete guild.largeSafetyData; });
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify({ schemaVersion: 2, data: { guilds: {}, afk: {} } })));
  f.message.attachments.set('file', { name: 'backup.json', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json' });
  await dispatch({ ...f.message, guild: null, content: ',db read' });
  assert.match(f.replies.at(-1).content, /safety backup exceeds the restore size limit/);
  assert.equal(f.dms.length, 0);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), before);
});

test('db read rejects missing, invalid, non-owner and server-channel inputs without writing', async t => {
  const f = fixture(), before = fs.readFileSync(process.env.CONFIG_PATH, 'utf8');
  await f.run('read');
  assert.match(f.replies.at(-1).content, /Attach the backup in DM/);
  f.message.attachments.set('file', { name: 'backup.json', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json' });
  let downloads = 0;
  t.mock.method(global, 'fetch', async () => { downloads++; return new Response('not json'); });
  await f.run('read');
  assert.match(f.replies.at(-1).content, /Upload the backup and run/);
  assert.equal(downloads, 0);
  f.message.author.id = other;
  await dispatch({ ...f.message, guild: null, content: ',db read' });
  assert.match(f.replies.at(-1).content, /Only the bot owner/);
  assert.equal(downloads, 0);
  f.message.author.id = owner;
  await dispatch({ ...f.message, guild: null, content: ',db read' });
  assert.match(f.replies.at(-1).content, /not valid JSON/);
  assert.equal(f.dms.length, 0);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), before);
});

test('inspection reports XP under its original server ID without remapping it', async t => {
  const f = fixture();
  const before = fs.readFileSync(process.env.CONFIG_PATH, 'utf8');
  const backup = { schemaVersion: 2, data: { guilds: { [other]: { xp: {
    [owner]: { total: 500, last: 1 }, '100000000000000021': { total: 0, last: 0 }
  } } }, afk: {} } };
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(backup)));
  f.message.attachments.set('file', { name: 'backup.json', url: 'https://cdn.discordapp.com/attachments/1/2/backup.json' });
  await dispatch({ ...f.message, guild: null, content: ',db inspect' });
  assert.match(f.dms[0].content, new RegExp(`${other}: 1 with XP / 2 records`));
  assert.doesNotMatch(f.dms[0].content, new RegExp(`${guildId}:`));
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, 'utf8'), before);
});

test('restore verification catches missing, changed and invalid XP without rejecting numeric strings', () => {
  const { restoredXpMatches } = require('../../index');
  const original = { guilds: { [guildId]: { xp: { [owner]: { total: '500' } } } } };
  assert.equal(restoredXpMatches(original, { guilds: { [guildId]: { xp: { [owner]: { total: 500 } } } } }), true);
  assert.equal(restoredXpMatches(original, { guilds: { [guildId]: { xp: {} } } }), false);
  assert.equal(restoredXpMatches(original, { guilds: { [other]: { xp: { [owner]: { total: 500 } } } } }), false);
  assert.equal(restoredXpMatches(original, { guilds: { [guildId]: { xp: { [owner]: { total: 0 } } } } }), false);
  assert.equal(restoredXpMatches(original, { guilds: { [guildId]: { xp: { [owner]: { total: 'invalid' } } } } }), false);
});
