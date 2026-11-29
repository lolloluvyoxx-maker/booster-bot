const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Collection } = require("discord.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xx-db-test-"));
process.env.CONFIG_PATH = path.join(dir, "config.json");
after(() => fs.rmSync(dir, { force: true, recursive: true }));
const guildId = "100000000000000011", other = "100000000000000012", owner = "100000000000000019";
const key = guildId + "-" + owner;
const state = {
  guilds: {
    [guildId]: { prefix: "!", xp: { [owner]: { total: 200, last: 7 } }, cases: [{ id: 1 }] },
    [other]: { xp: { private: { total: 1000 } } },
  },
  afk: { [key]: { reason: "away", at: 10 }, [other + "-" + owner]: { reason: "different guild", at: 20 } },
};
const original = JSON.stringify(state);
fs.writeFileSync(process.env.CONFIG_PATH, original);
const { client, G } = require("../index");
const dispatch = client.listeners("messageCreate")[0];

function fixture() {
  const replies = [], dms = [];
  const message = {
    guild: { id: guildId, ownerId: owner }, channel: { id: "123" },
    author: { id: owner, send: async (payload) => { dms.push(payload); } },
    attachments: new Collection(), mentions: { users: new Collection() },
    reply: async (payload) => { replies.push(payload); },
  };
  const run = (content) => dispatch({ ...message, content: "!db " + content });
  return { dms, replies, message, run };
}

test("owner gets a guild-only export and inspection by DM without altering XP, AFK or storage", async (t) => {
  const f = fixture();
  await f.run("export");
  const file = f.dms[0].files[0];
  const exported = JSON.parse(file.attachment.toString());
  assert.deepEqual(exported.data, { guild: state.guilds[guildId], afk: { [key]: state.afk[key] } });
  assert.equal(f.replies[0].content, "Sent by DM.");
  assert.equal(f.replies[0].files, undefined);
  await f.run("read");
  assert.match(f.dms[1].content, /AFK records: 1/);

  exported.data.guild.xp = {};
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify(exported)));
  f.message.attachments.set("file", { name: file.name, url: "https://cdn.discordapp.com/attachments/1/2/backup.json" });
  await f.run("read");
  assert.match(f.dms[2].content, /XP records: 0/);
  assert.equal(G(guildId).xp[owner].total, 200);
  assert.equal(fs.readFileSync(process.env.CONFIG_PATH, "utf8"), original);
});

test("rejects non-owners and foreign backups; closed DMs never send data to the channel", async (t) => {
  const f = fixture();
  f.message.author.id = other;
  await f.run("export");
  assert.match(f.replies.at(-1).content, /Only the server owner/);
  assert.equal(f.dms.length, 0);

  f.message.author.id = owner;
  f.message.attachments.set("file", { name: "backup.json", url: "https://cdn.discordapp.com/attachments/1/2/backup.json" });
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({
    schemaVersion: 1, guildId: other, exportedAt: new Date().toISOString(), data: { guild: {}, afk: {} },
  })));
  await f.run("read");
  assert.match(f.replies.at(-1).content, /Couldn't read/);
  assert.equal(f.dms.length, 0);

  f.message.author.send = async () => { throw new Error("DMs closed"); };
  await f.run("export");
  assert.match(f.replies.at(-1).content, /Couldn't send a private message/);
  assert.ok(f.replies.every((reply) => !reply.files));
});
