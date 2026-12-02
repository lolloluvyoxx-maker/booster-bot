const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { AudioPlayerStatus, createAudioPlayer, entersState, getVoiceConnection } = require("@discordjs/voice");
const { ChannelType } = require("discord.js");
const { pages, registerMusic, trackFrom, audioResource } = require("../../src/features/music/music");

test("Music advertises 15 registered commands and requires a voice channel to play", async () => {
  const client = new EventEmitter();
  const commands = new Map();
  const statuses = [];
  registerMusic(client, {
    def: (name, perm, handler) => commands.set(name, handler),
    err: (_, message) => statuses.push(message),
  });
  assert.deepEqual([...commands.keys()].sort(), pages.flat().map(([name]) => name).sort());
  assert.equal(commands.size, 15);
  const m = { guild: { id: "guild" }, member: { voice: {} }, attachments: { first: () => undefined } };
  await commands.get("play")(m, [], ",");
  assert.match(statuses.pop(), /join a regular voice channel/);
  await commands.get("queue")(m, [], ",");
  assert.match(statuses.pop(), /no music session/);
});

test("each guild keeps its own queue and only listeners in its voice channel can change it", async (t) => {
  const commands = new Map();
  const feedback = [];
  registerMusic(new EventEmitter(), {
    def: (name, perm, handler) => commands.set(name, handler),
    card: (_, layout) => feedback.push(layout),
    err: (_, message) => feedback.push(message),
  });
  function message(guild, channel, file) {
    return {
      guild: { id: guild, members: { me: {} },
        voiceAdapterCreator: () => ({ sendPayload: () => true, destroy: () => {} }) },
      member: { voice: { channel: { id: channel, type: ChannelType.GuildVoice, joinable: true,
        permissionsFor: () => ({ has: () => true }) } } },
      author: { username: "Listener" },
      attachments: { first: () => ({ url: `https://cdn.discordapp.com/attachments/1/2/${file}.wav` }) },
    };
  }
  const track = (file) => message("first", "room", file);
  const anotherRoom = message("first", "other");
  const anotherGuild = message("second", "room");
  const run = (cmd, m, args = []) => commands.get(cmd)(m, args, ",");
  t.after(() => getVoiceConnection("first")?.destroy());
  for (const file of ["active", "one", "two", "three"]) await run("play", track(file));
  await run("remove", anotherRoom, ["1"]);
  assert.match(feedback.pop(), /join my voice channel/);
  await run("queue", anotherGuild);
  assert.match(feedback.pop(), /no music session/);
  await run("move", track(), ["3", "1"]);
  await run("remove", track(), ["2"]);
  await run("queue", anotherRoom);
  assert.deepEqual(feedback.pop().blocks.map((item) => item.value), ["active.wav", "three.wav", "two.wav"]);
  await run("skip", track());
  await run("queue", track());
  assert.deepEqual(feedback.pop().blocks.map((item) => item.value), ["three.wav", "two.wav"]);
  await run("stop", track());
  await run("queue", track());
  assert.deepEqual(feedback.pop().blocks.map((item) => item.value), ["Nothing playing"]);
  await run("leave", track());
  assert.equal(getVoiceConnection("first"), undefined);
});
test("play accepts Discord attachments and trusted HTTPS hosts only", () => {
  const url = "https://cdn.discordapp.com/attachments/1/2/a%20song.mp3?ex=123";
  const message = { attachments: { first: () => ({ url }) }, author: { username: "Listener" } };
  const allowed = new Set(["audio.example.com"]);
  assert.deepEqual(trackFrom(message, [], allowed), { url, title: "a song.mp3", requester: "Listener" });
  assert.equal(trackFrom(message, ["<https://audio.example.com/music.ogg>"], allowed).title, "music.ogg");
  for (const link of [
    "http://audio.example.com/music.ogg", "https://audio.example.com.evil.invalid/x",
    "https://127.0.0.1/audio.mp3", "https://cdn.discordapp.com/icons/1/2.png",
    "https://user@audio.example.com/track.mp3",
  ]) assert.equal(trackFrom(message, [link], allowed), null, link);
});

test("a WAV source is decoded by FFmpeg and encoded into Discord voice packets", async (t) => {
  const sampleBytes = 48_000 * 2 * 2;
  const wav = Buffer.alloc(44 + sampleBytes);
  wav.write("RIFF");
  wav.writeUInt32LE(36 + sampleBytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48_000, 24);
  wav.writeUInt32LE(192_000, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(sampleBytes, 40);

  t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    return new Response(wav, { headers: { "content-type": "audio/wav" } });
  });
  const abort = new AbortController();
  const player = createAudioPlayer();
  t.after(() => { player.stop(true); abort.abort(); });
  const resource = await audioResource({ url: "https://audio.example.com/sample.wav" }, abort.signal, 30, assert.fail);
  assert.equal(resource.volume.volume, 0.3);
  player.play(resource);
  await entersState(player, AudioPlayerStatus.Playing, 3_000);
  const packet = resource.read();
  assert.ok(Buffer.isBuffer(packet) && packet.length > 0);
});

test("HTML returned by a trusted source is rejected before starting the decoder", async (t) => {
  t.mock.method(global, "fetch", async () => new Response("<body>not audio</body>", { headers: { "content-type": "text/html" } }));
  await assert.rejects(audioResource({ url: "https://audio.example.com/" }, new AbortController().signal, 50, assert.fail),
    /supported audio file/);
});

test("owner controls an existing player remotely and external disconnect posts one red notice", async (t) => {
  const client = new EventEmitter();
  client.user = { id: "bot" };
  const commands = new Map(), results = [], sends = [];
  registerMusic(client, {
    def: (name, _, handler) => commands.set(name, handler),
    isBotOwner: (id) => id === "owner",
    card: (_, layout) => results.push(layout),
    err: (_, message) => results.push(message),
  });
  const guild = { id: "music-owner", members: { me: {} },
    voiceAdapterCreator: () => ({ sendPayload: () => true, destroy: () => {} }) };
  t.after(() => getVoiceConnection(guild.id)?.destroy());
  const room = { id: "room", type: ChannelType.GuildVoice, joinable: true, permissionsFor: () => ({ has: () => true }) };
  const m = { guild, author: { id: "owner", username: "Owner" }, member: { voice: { channel: room } },
    channel: { send: async (payload) => sends.push(payload) },
    attachments: { first: () => ({ url: "https://cdn.discordapp.com/attachments/1/2/track.wav" }) } };
  const run = (cmd, msg) => commands.get(cmd)(msg, [], ",");
  const remote = { ...m, member: { voice: {} } };
  await run("play", remote);
  assert.match(results.pop(), /join a regular voice channel/);
  await run("play", m);
  await run("stop", { ...remote, author: { id: "other" } });
  assert.match(results.pop(), /join a regular voice channel/);
  await run("stop", remote);
  assert.equal(results.pop().title, "Playback stopped");
  const old = { channelId: room.id }, next = { id: client.user.id, guild, channelId: null };
  client.emit("voiceStateUpdate", old, next);
  client.emit("voiceStateUpdate", old, next);
  assert.equal(getVoiceConnection(guild.id), undefined);
  assert.deepEqual(sends.map(x => x.embeds[0]), [{ color: 0xdc3030, description: "I have been kicked from the voice channel 🙁" }]);
  await run("play", m);
  await run("leave", remote);
  client.emit("voiceStateUpdate", old, next);
  assert.equal(sends.length, 1);
});
