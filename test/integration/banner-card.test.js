const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Collection } = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "banner-card-"));
process.env.CONFIG_PATH = path.join(dir, "empty.json");
const bannerFile = path.join(dir, "banner.png");
const src = createCanvas(640, 180), sx = src.getContext("2d");
sx.fillStyle = "#25bee3"; sx.fillRect(0, 0, 640, 180);
fs.writeFileSync(bannerFile, src.toBuffer("image/png"));
const redBannerFile = path.join(dir, "red-banner.png");
sx.fillStyle = "#ed3363"; sx.fillRect(0, 0, 640, 180);
fs.writeFileSync(redBannerFile, src.toBuffer("image/png"));
const { cmds, G, runPingOnJoin } = require("../../index");
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const guildId = "100000000000000011";
const channelId = "100000000000000012";
const owner = "270644995390832651";

function fixture(url) {
  const replies = [];
  const sent = [];
  const guild = {
    id: guildId, name: "Orbit", memberCount: 10, iconURL: () => null,
    bannerURL: (opts) => { assert.equal(opts.extension, "png"); return url; },
    channels: { cache: new Collection() }, roles: { cache: new Collection() }, members: { me: {} },
  };
  const ch = { id: channelId, isSendable: () => true, permissionsFor: () => ({ has: () => true }),
    send: async (payload) => { sent.push(payload); } };
  guild.channels.cache.set(channelId, ch);
  const user = { id: owner, username: "Nina", displayAvatarURL: () => null };
  const m = { guild, author: user, member: { id: owner, user, guild, displayName: "Nina", permissions: { has: () => true } },
    content: ",antiminor", client: { users: { fetch: async () => user } },
    reply: async (payload) => { replies.push(payload); return payload; } };
  return { guild, m, replies, sent };
}

async function imageData(file) {
  const im = await loadImage(file.attachment);
  const canvas = createCanvas(im.width, im.height), ctx = canvas.getContext("2d");
  ctx.drawImage(im, 0, 0);
  return { ctx, width: im.width, height: im.height };
}
const pixel = (im, x, y) => Array.from(im.ctx.getImageData(x, y, 1, 1).data);

test("a guild banner colors the settings header and keeps card body and layout unchanged", async () => {
  const normal = fixture(null), banner = fixture(bannerFile), missing = fixture(path.join(dir, "missing.png"));
  G(guildId).antiminor.enabled = true;
  for (const f of [normal, banner, missing]) await cmds.get("antiminor").fn(f.m, [], ",");
  const plain = await imageData(normal.replies[0].files[0]);
  const withBanner = await imageData(banner.replies[0].files[0]);
  const failed = await imageData(missing.replies[0].files[0]);
  assert.equal(withBanner.width, plain.width);
  assert.equal(withBanner.height, plain.height);
  assert.deepEqual(pixel(withBanner, 800, 600), pixel(plain, 800, 600));
  assert.deepEqual(pixel(withBanner, 800, 572), pixel(plain, 800, 572));
  assert.notDeepEqual(pixel(withBanner, 800, 200), pixel(plain, 800, 200));
  assert.deepEqual(pixel(failed, 800, 200), pixel(plain, 800, 200));
  assert.ok(pixel(withBanner, 800, 200)[2] > pixel(withBanner, 800, 200)[0]);
});

test("the full-width banner ends at y=316, above the server title", async () => {
  const blue = fixture(bannerFile), red = fixture(redBannerFile);
  for (const f of [blue, red]) await cmds.get("antiminor").fn(f.m, [], ",");
  const a = await imageData(blue.replies[0].files[0]);
  const b = await imageData(red.replies[0].files[0]);
  for (const x of [55, 800, 1864]) assert.notDeepEqual(pixel(a, x, 300), pixel(b, x, 300));
  for (const y of [316, 330, 400]) assert.deepEqual(pixel(a, 800, y), pixel(b, 800, y));
});

test("welcome cards use the same guild header, without requiring a banner", async () => {
  const normal = fixture(null), banner = fixture(bannerFile);
  for (const f of [normal, banner]) {
    const result = await runPingOnJoin(f.m.member, {
      channelIds: [channelId], message: "Welcome {user}", card: true, ghost: false,
    });
    assert.deepEqual(result.sent, [channelId]);
  }
  const plain = await imageData(normal.sent[0].files[0]);
  const withBanner = await imageData(banner.sent[0].files[0]);
  assert.notDeepEqual(pixel(withBanner, 800, 200), pixel(plain, 800, 200));
  assert.deepEqual(pixel(withBanner, 800, 600), pixel(plain, 800, 600));
  assert.deepEqual(pixel(withBanner, 800, 572), pixel(plain, 800, 572));
});

test("every glowing settings card requests the server banner", async () => {
  const f = fixture(bannerFile);
  const user = f.m.member;
  const commands = [["antiminor", []], ["pingonjoin", []], ["modconfig", []], ["booster", []]];
  for (const [command, args] of commands) {
    f.m.content = "," + command;
    f.m.member = user;
    await cmds.get(command).fn(f.m, args, ",");
    const card = await imageData(f.replies.at(-1).files[0]);
    assert.ok(pixel(card, 800, 200)[2] > pixel(card, 800, 200)[0], command);
  }
});
