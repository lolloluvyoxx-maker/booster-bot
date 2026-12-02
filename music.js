const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { PermissionFlagsBits: P, ChannelType } = require("discord.js");
const {
  AudioPlayerStatus: Audio, VoiceConnectionStatus: Voice, StreamType,
  createAudioPlayer, createAudioResource, entersState, joinVoiceChannel,
} = require("@discordjs/voice");

const pages = [
  [
    ["join", "", "join your voice channel"],
    ["play", "[audio URL]", "play a link or an attached audio file"],
    ["nowplaying", "", "show track, time and volume"],
    ["pause", "", "pause the current track"],
    ["resume", "", "resume the paused track"],
  ], [
    ["queue", "[page]", "browse the upcoming tracks"],
    ["skip", "", "skip to the next track"],
    ["loop", "[off|track|queue]", "repeat a track or the whole queue"],
    ["shuffle", "", "shuffle the upcoming tracks"],
    ["volume", "[0–100]", "view or change the playback volume"],
  ], [
    ["remove", "<position>", "remove an upcoming track"],
    ["move", "<from> <to>", "reorder upcoming tracks"],
    ["clearqueue", "", "clear the upcoming tracks"],
    ["stop", "", "stop playback and clear the queue"],
    ["leave", "", "disconnect and clear the queue"],
  ],
];

const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_QUEUE = 50;
const IDLE_MS = 120_000;
const MAX_MISSED_FRAMES = 250; // allow up to 5 seconds of network buffering

function trackFrom(message, args, allowedHosts) {
  const attached = message.attachments.first();
  const raw = args.length ? args.length === 1 && args[0].replace(/^<(.+)>$/, "$1") : attached?.url;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const discord = ATTACHMENT_HOSTS.has(url.hostname) && /^\/attachments\/\d+\/\d+\//.test(url.pathname);
  if (!discord && !allowedHosts.has(url.hostname)) return null;
  let title = url.pathname.split("/").pop();
  try { title = decodeURIComponent(title); } catch {}
  title = (title || url.hostname).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 90);
  return { url: url.href, title, requester: message.author.username };
}

// Fetch with Node, so FFmpeg only sees the response bytes and cannot open a
// playlist's nested URLs or local files.
async function audioResource(track, signal, volume, onFailure) {
  const response = await fetch(track.url, { redirect: "error", signal });
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!response.ok || !response.body || (type && !/^(?:audio\/(?!x-mpegurl|mpegurl)|application\/(?:octet-stream|ogg)$|video\/(?:mp4|webm)$)/.test(type))) {
    await response.body?.cancel().catch(() => {});
    throw new Error("The source didn't return a supported audio file.");
  }
  const decoder = spawn("ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe",
    "-i", "pipe:0", "-map", "0:a:0", "-t", "1800", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1",
  ], { stdio: ["pipe", "pipe", "ignore"], signal });
  decoder.on("error", (error) => { if (!signal.aborted) onFailure(error); });
  decoder.on("exit", (code) => {
    if (!signal.aborted && code !== 0) onFailure(new Error("FFmpeg couldn't decode this audio."));
  });
  pipeline(Readable.fromWeb(response.body), decoder.stdin, { signal }).catch(() => {});
  const resource = createAudioResource(decoder.stdout, { inputType: StreamType.Raw, inlineVolume: true });
  resource.volume.setVolume(volume / 100);
  return resource;
}

function registerMusic(client, { def, card, err, usage, isBotOwner = () => false }) {
  const allowedHosts = new Set((process.env.MUSIC_AUDIO_HOSTS || "").toLowerCase().split(",").map((host) => host.trim()).filter(Boolean));
  const sessions = new Map();
  const show = (m, title, blocks, subtitle, mode) => card(m, {
    eyebrow: "XX • Music", title, subtitle, badge: "MUSIC", tone: "neutral",
    blocks: typeof blocks === "string" ? [{ text: blocks }] : blocks,
    footL: "Voice player", footR: m.guild.name,
  }, mode);

  function close(s) {
    if (sessions.get(s.id) !== s) return;
    sessions.delete(s.id);
    clearTimeout(s.leaveTimer);
    clearTimeout(s.emptyTimer);
    release(s);
    if (s.voice.state.status !== Voice.Destroyed) s.voice.destroy();
  }

  function release(s) {
    const job = s.current;
    s.current = null;
    if (job) {
      clearTimeout(job.startTimer);
      job.abort.abort();
    }
    s.player.stop(true);
    return job?.track;
  }

  function notify(s, m, ...args) {
    // A late notification from a closed session must not affect its replacement.
    if (sessions.get(s.id) === s) show(m, ...args, "send").catch(() => {});
  }

  function advance(s) {
    if (sessions.get(s.id) !== s || s.current) return;
    clearTimeout(s.leaveTimer);
    const track = s.queue.shift();
    if (!track) {
      s.leaveTimer = setTimeout(() => close(s), IDLE_MS);
      s.leaveTimer.unref();
      return;
    }

    const job = s.current = { track, abort: new AbortController(), resource: null, started: false };
    const fail = (error) => {
      if (s.current !== job) return;
      console.error("[music playback]", error.code || error.name);
      release(s);
      notify(s, track.message, "Track unavailable", `Couldn't play “${track.title}”. Try another audio file.`, "Playback error");
      advance(s);
    };
    job.fail = fail;
    job.startTimer = setTimeout(() => fail(new Error("Audio start timed out")), 15_000);
    job.startTimer.unref();
    (async () => {
      await entersState(s.voice, Voice.Ready, job.abort.signal);
      if (s.current !== job) return;
      const resource = await audioResource(track, job.abort.signal, s.volume, fail);
      if (s.current !== job) return;
      job.resource = resource;
      resource.volume.setVolume(s.volume / 100);
      s.player.play(resource);
    })().catch(fail);
  }

  function open(m, channel) {
    const voice = joinVoiceChannel({
      channelId: channel.id, guildId: m.guild.id, adapterCreator: m.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    const player = createAudioPlayer({ behaviors: { maxMissedFrames: MAX_MISSED_FRAMES } });
    const s = { id: m.guild.id, voice, player, queue: [], current: null, volume: 75, loop: "off", textChannel: m.channel };
    sessions.set(s.id, s);
    voice.subscribe(player);
    player.on("error", (error) => {
      if (s.current?.resource === error.resource) s.current.fail(error);
    });
    player.on("stateChange", (old, next) => {
      const job = s.current;
      if (!job?.resource) return;
      if (next.status === Audio.Playing && next.resource === job.resource && !job.started) {
        job.started = true;
        clearTimeout(job.startTimer);
        if (!job.track.announced) {
          job.track.announced = true;
          notify(s, job.track.message, "Now playing", [{ label: "Track", value: job.track.title },
            { label: "Requested by", value: job.track.requester }], "Playback started");
        }
      }
      if (next.status !== Audio.Idle || old.resource !== job.resource) return;
      if (!job.started || !job.resource.playStream.readableEnded) return job.fail(new Error("Audio stream ended early"));
      const finished = release(s);
      if (s.loop === "track") s.queue.unshift(finished);
      if (s.loop === "queue") s.queue.push(finished);
      advance(s);
    });
    voice.on(Voice.Destroyed, () => close(s));
    voice.on(Voice.Disconnected, () => {
      entersState(voice, Voice.Ready, 5_000).catch(() => close(s));
    });
    voice.on("error", (error) => console.error("[music voice]", error.code || error.name));
    advance(s);
    return s;
  }

  client.on("voiceStateUpdate", (old, next) => {
    const s = sessions.get(next.guild.id);
    if (!s) return;
    if (next.id === client.user?.id && old.channelId && !next.channelId) {
      close(s);
      s.textChannel?.send?.({ embeds: [{ color: 0xdc3030, description: "I have been kicked from the voice channel 🙁" }],
        allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
    const id = s.voice.joinConfig.channelId;
    if (!id || (old.channelId !== id && next.channelId !== id)) return;
    const channel = next.guild.channels.cache.get(id);
    clearTimeout(s.emptyTimer);
    if (channel && !channel.members.some((mem) => !mem.user.bot)) {
      s.emptyTimer = setTimeout(() => close(s), IDLE_MS);
      s.emptyTimer.unref();
    }
  });
  client.on("guildDelete", (guild) => {
    const s = sessions.get(guild.id);
    if (s) close(s);
  });

  const number = (value) => /^\d+$/.test(value ?? "") ? Number(value) : NaN;
  const clock = (ms) => {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  const handlers = {
    async join(m, a, p, s) {
      try { await entersState(s.voice, Voice.Ready, 12_000); }
      catch {
        close(s);
        return err(m, "couldn't connect to voice. Check my permissions and try again.");
      }
      return show(m, "Voice connected", `Ready in #${m.member.voice.channel?.name || "voice"}.`);
    },
    play(m, a, p, s, track) {
      if (s.queue.length >= MAX_QUEUE) return err(m, `the queue is full (${MAX_QUEUE} upcoming tracks)`);
      const busy = Boolean(s.current);
      const position = s.queue.push({ ...track, message: m });
      advance(s);
      // The player announces when audio actually starts.
      if (busy) return show(m, "Added to queue", [{ label: `Position ${position}`, value: track.title }]);
      return show(m, "Loading track", [{ label: "Track", value: track.title }]);
    },
    queue(m, a, p, s) {
      const pages = Math.max(1, Math.ceil(s.queue.length / 5));
      const page = a[0] === undefined ? 1 : number(a[0]);
      if (!(page >= 1 && page <= pages)) return err(m, `choose a page from 1 to ${pages}`);
      const from = (page - 1) * 5;
      return show(m, "Music queue", [
        { label: s.current && !s.current.started ? "Loading track" : "Now playing", value: s.current?.track.title || "Nothing playing" },
        ...s.queue.slice(from, from + 5).map((track, i) => ({ label: `Up next • ${from + i + 1}`, value: track.title })),
      ], `${s.queue.length} upcoming · page ${page}/${pages}`);
    },
    nowplaying(m, a, p, s) {
      if (!s.current) return err(m, "nothing is playing");
      const { track, resource, started } = s.current;
      return show(m, "Now playing", [
        { label: "Track", value: track.title },
        { label: "Requested by", value: track.requester },
        { row: [clock(resource?.playbackDuration ?? 0), `Volume ${s.volume}% · Loop ${s.loop}`] },
      ], started ? (s.player.state.status === Audio.Paused ? "Paused" : "Playing") : "Loading");
    },
    pause: (m, a, p, s) => s.player.pause() ? show(m, "Playback paused", s.current.track.title) : err(m, "no playing track to pause"),
    resume: (m, a, p, s) => s.player.unpause() ? show(m, "Playback resumed", s.current.track.title) : err(m, "no paused track to resume"),
    skip(m, a, p, s) {
      if (!s.current) return err(m, "nothing to skip");
      const track = release(s);
      advance(s);
      return show(m, "Track skipped", track.title);
    },
    loop(m, a, p, s) {
      if (a.length) {
        const mode = a[0].toLowerCase();
        if (!["off", "track", "queue"].includes(mode)) return usage(m, p, "loop [off|track|queue]");
        s.loop = mode;
      }
      return show(m, "Loop mode", `Repeat: ${s.loop}.`);
    },
    shuffle(m, a, p, s) {
      if (s.queue.length < 2) return err(m, "add at least two upcoming tracks");
      for (let i = s.queue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [s.queue[i], s.queue[j]] = [s.queue[j], s.queue[i]];
      }
      return show(m, "Queue shuffled", `${s.queue.length} upcoming tracks.`);
    },
    volume(m, a, p, s) {
      if (a.length) {
        const value = number(a[0]);
        if (!(value >= 0 && value <= 100)) return usage(m, p, "volume [0–100]");
        s.volume = value;
        s.current?.resource?.volume.setVolume(value / 100);
      }
      return show(m, "Volume", `${s.volume}%`);
    },
    remove(m, a, p, s) {
      const position = number(a[0]);
      if (!(position >= 1 && position <= s.queue.length)) return err(m, "choose an upcoming track's position from the queue");
      return show(m, "Track removed", s.queue.splice(position - 1, 1)[0].title);
    },
    move(m, a, p, s) {
      const from = number(a[0]), to = number(a[1]);
      if (![from, to].every((n) => n >= 1 && n <= s.queue.length)) return err(m, "choose two positions from the queue");
      const [track] = s.queue.splice(from - 1, 1);
      s.queue.splice(to - 1, 0, track);
      return show(m, "Track moved", [{ label: `Position ${to}`, value: track.title }]);
    },
    clearqueue(m, a, p, s) {
      const count = s.queue.length;
      s.queue.length = 0;
      return show(m, "Queue cleared", `Removed ${count} upcoming tracks.`);
    },
    stop(m, a, p, s) {
      s.queue.length = 0;
      release(s);
      advance(s);
      return show(m, "Playback stopped", "The queue has been cleared.");
    },
    leave(m, a, p, s) {
      close(s);
      return show(m, "Voice disconnected", "The queue has been cleared.");
    },
  };

  const readOnly = new Set(["queue", "nowplaying"]);
  for (const [name, handler] of Object.entries(handlers)) {
    def(name, null, (m, a, p) => {
      let s = sessions.get(m.guild.id);
      const channel = m.member?.voice?.channel;
      if (!readOnly.has(name) && !(s && isBotOwner(m.author.id))) {
        if (channel?.type !== ChannelType.GuildVoice) return err(m, "join a regular voice channel first");
        if (s && s.voice.joinConfig.channelId !== channel.id) return err(m, "join my voice channel to use this control");
      }
      const track = name === "play" ? trackFrom(m, a, allowedHosts) : null;
      if (name === "play" && !track) return err(m, "attach an audio file or use a supported direct HTTPS audio link");
      if (!s && (name === "join" || name === "play")) {
        if (!channel.joinable || !channel.permissionsFor(m.guild.members.me)?.has([P.Connect, P.Speak])) {
          return err(m, "I need to be able to join and speak in your voice channel");
        }
        s = open(m, channel);
      }
      if (!s) return err(m, `no music session. Use ${p}play to start one.`);
      return handler(m, a, p, s, track);
    });
  }
}

module.exports = { pages, registerMusic, trackFrom, audioResource };
