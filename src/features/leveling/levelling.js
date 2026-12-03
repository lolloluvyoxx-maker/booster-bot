const crypto = require("node:crypto");
const MAX_LEVEL = 10_000;
const hashes = new Map(); // Only a short digest of the last awarded message, never chat content.
const defaults = {
  min: 15,
  max: 25,
  length: 1,
  duplicate: 120,
  channels: [],
  roles: [],
  channel: {},
  role: {},
  boost: 1,
  mode: "random",
  messages: true,
  allowChannels: [],
  threads: true,
  forums: true,
  voiceText: true,
  boosters: "legacy",
  bonuses: {},
  adoptRoles: false,
  maxLevel: 0,
  reaction: { mode: "off", min: 15, max: 25, seconds: 300 },
  voice: { mode: "off", min: 15, max: 25, seconds: 180, members: 2, antiAfk: true },
};
function policy(g) {
  const config = g.xpPolicy;
  return { ...defaults, ...config,
    reaction: { ...defaults.reaction, ...config?.reaction },
    voice: { ...defaults.voice, ...config?.voice } };
}
const channelChain = channel => [...new Set([channel?.id,channel?.parentId,channel?.parent?.parentId].filter(Boolean))];
function permitted(m, cfg) {
  const roles = m.member?.roles?.cache;
  const channels = channelChain(m.channel);
  return !m.author.bot && !m.system && !m.webhookId &&
    (!cfg.roles.length || (roles && !cfg.roles.some(id => roles.has(id)))) &&
    !channels.some(id => cfg.channels.includes(id)) &&
    (!cfg.allowChannels.length || channels.some(id => cfg.allowChannels.includes(id)));
}
function amountFor(m, cfg, min, max, words, now) {
  const roles = m.member?.roles?.cache;
  const channels = channelChain(m.channel);
  const weights = Object.entries(cfg.role).filter(([id]) => roles?.has(id)).map(([, n]) => n);
  const channel = channels.map(id=>cfg.channel[id]).find(value=>value !== undefined) ?? 1;
  const boost = m.member?.premiumSince ? cfg.boost : 1;
  const keys = ["global", "user:"+m.author.id, ...channels.map(id=>"channel:"+id)];
  for (const id of roles?.keys() ?? []) keys.push("role:"+id);
  const bonuses = keys.flatMap(key=>{
    const bonus=cfg.bonuses[key];
    return bonus && (bonus.until == null || now < bonus.until) ? [bonus.factor] : [];
  });
  const factors = [...weights, channel, boost, ...bonuses];
  const factor = cfg.boosters === "highest" ? Math.max(1,...factors)*Math.min(1,...factors)
    : cfg.boosters === "stack" ? 1 + factors.reduce((sum, n) => sum + (n - 1), 0)
    : (weights.length ? Math.max(...weights) : 1) * channel * boost * bonuses.reduce((product,n)=>product*n,1);
  const base = words === undefined ? min + Math.floor(Math.random() * (max - min + 1)) : max * words;
  return Math.max(1, Math.round(base * factor * (m.xpFactor ?? 1)));
}
function assessActivity(m, cfg, source, now = Date.now()) {
  if (!permitted(m, cfg) || cfg[source].mode === "off") return null;
  const {min,max} = cfg[source];
  return { amount: amountFor(m, cfg, min, max, undefined, now), accepted() {} };
}
function assess(m, cfg, now = Date.now()) {
  if (!cfg.messages || !permitted(m, cfg)) return null;
  const ch = m.channel;
  const forum = ch.isThread?.() && [15,16].includes(ch.parent?.type);
  if ((forum && !cfg.forums) || (ch.isThread?.() && !forum && !cfg.threads) ||
      ([2,13].includes(ch.type) && !cfg.voiceText)) return null;
  const text = m.content
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ");
  if (
    [...text].length < cfg.length &&
    !(cfg.length <= 1 && (m.attachments?.size || m.stickers?.size))
  )
    return null;
  let words;
  if (cfg.mode === "perword") {
    const tokens = text.match(/[\p{L}\p{N}]{3,}/gu) || [];
    const letters = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
    if (!tokens.length || letters <= [...text].length - letters) return null;
    words = tokens.length;
  }
  const fingerprint = cfg.duplicate ? crypto.createHash("sha256")
    .update(text || [...(m.attachments?.keys() || []), ...(m.stickers?.keys() || [])].join(":"))
    .digest("base64url") : null;
  const key = m.guild.id + ":" + m.author.id, old = hashes.get(key);
  if (fingerprint && old?.fingerprint === fingerprint && now - old.at < cfg.duplicate * 1000)
    return null;
  return {
    amount: amountFor(m, cfg, cfg.min, cfg.max, words, now),
    accepted() {
      if (!fingerprint) return;
      hashes.delete(key);
      hashes.set(key, { fingerprint, at: now });
      if (hashes.size > 50000) hashes.delete(hashes.keys().next().value);
    },
  };
}
function configure(current, args, now = Date.now()) {
  const cfg = structuredClone(current),
    [what, ...v] = args;
  const int = (x, min, max) =>
    /^\d+$/.test(x) && Number(x) >= min && Number(x) <= max;
  const id = (s) =>
    /^(?:<[@#]&?([0-9]{15,20})>|([0-9]{15,20}))$/
      .exec(s || "")
      ?.slice(1)
      .find(Boolean);
  const factor = (x) => /^\d+(\.\d{1,2})?$/.test(x) && +x >= 0.1 && +x <= 10;
  if (
    what === "range" &&
    v.length === 2 &&
    int(v[0], 1, 1000) &&
    int(v[1], +v[0], 1000)
  )
    [cfg.min, cfg.max] = v.map(Number);
  else if (what === "length" && v.length === 1 && int(v[0], 1, 1000))
    cfg.length = +v[0];
  else if (what === "duplicate" && v.length === 1 && int(v[0], 0, 3600))
    cfg.duplicate = +v[0];
  else if (
    what === "exclude" &&
    ["channel", "role"].includes(v[0]) &&
    id(v[1]) &&
    ["on", "off"].includes(v[2]) &&
    v.length === 3
  ) {
    const key = v[0] + "s";
    cfg[key] = cfg[key].filter((x) => x !== id(v[1]));
    if (v[2] === "on") cfg[key].push(id(v[1]));
  } else if (
    what === "multiplier" &&
    v[0] === "boost" &&
    v.length === 2 &&
    factor(v[1])
  )
    cfg.boost = +v[1];
  else if (
    what === "multiplier" &&
    ["role", "channel"].includes(v[0]) &&
    v.length === 3 &&
    id(v[1]) &&
    factor(v[2])
  )
    cfg[v[0]][id(v[1])] = +v[2];
  else if (what === "adoptroles" && v.length === 1 && ["on","off"].includes(v[0]))
    cfg.adoptRoles = v[0] === "on";
  else if (what === "bonus") {
    const [scope,...args] = v;
    if (!["global","user","role","channel"].includes(scope)) return null;
    const target=scope === "global" ? null : id(args.shift());
    const [multiplier,minutes] = args;
    if ((scope !== "global" && !target) || args.length > 2) return null;
    const key=scope === "global" ? scope : scope+":"+target;
    if (multiplier === "off" && minutes === undefined) delete cfg.bonuses[key];
    else {
      if (!factor(multiplier) || (minutes !== undefined && !int(minutes,1,525600))) return null;
      for (const [k,b] of Object.entries(cfg.bonuses)) if (b.until != null && b.until<=now) delete cfg.bonuses[k];
      if (!Object.hasOwn(cfg.bonuses,key) && Object.keys(cfg.bonuses).length>=100) return null;
      cfg.bonuses[key]={factor:+multiplier,until:minutes === undefined ? null : now + +minutes*60000};
    }
  }
  else if (what === "mode" && v.length === 1 && ["random","perword"].includes(v[0]))
    cfg.mode = v[0];
  else if (what === "maxlevel" && v.length === 1 && int(v[0], 0, MAX_LEVEL))
    cfg.maxLevel = +v[0];
  else if (["messages","threads","forums","voicetext"].includes(what) && v.length === 1 && ["on","off"].includes(v[0]))
    cfg[what === "voicetext" ? "voiceText" : what] = v[0] === "on";
  else if (what === "allow" && v.length === 2 && id(v[0]) && ["on","off"].includes(v[1])) {
    cfg.allowChannels = cfg.allowChannels.filter(ch => ch !== id(v[0]));
    if (v[1] === "on") cfg.allowChannels.push(id(v[0]));
  } else if (what === "boosters" && v.length === 1 && ["legacy","highest","stack"].includes(v[0]))
    cfg.boosters = v[0];
  else if (what === "reaction" && v.length === 1 && ["off","add","receive","both"].includes(v[0]))
    cfg.reaction.mode = v[0];
  else if (what === "voice" && v.length === 1 && ["off","on"].includes(v[0]))
    cfg.voice.mode = v[0];
  else if (["voice","reaction"].includes(what) && v.length === 3 &&
      int(v[0], 1, 1000) && int(v[1], +v[0], 1000) && int(v[2], 5, 3600))
    Object.assign(cfg[what], {min:+v[0], max:+v[1], seconds:+v[2]});
  else if (what === "voice" && v.length === 2 && v[0] === "antiafk" && ["on","off"].includes(v[1]))
    cfg.voice.antiAfk = v[1] === "on";
  else if (what === "voice" && v.length === 2 && v[0] === "members" && int(v[1], 1, 99))
    cfg.voice.members = +v[1];
  else return null;
  return cfg;
}
module.exports = { policy, assess, assessActivity, configure, channelChain };

const need = (l) => 5 * l * l + 50 * l + 100;
function cumulative(l) {
  if (l <= 0) return 0;
  const factors = [l - 1, l, 2 * l - 1];
  factors[factors.findIndex((n) => n % 2 === 0)] /= 2;
  factors[factors.findIndex((n) => n % 3 === 0)] /= 3;
  return 5 * factors.reduce((a, n) => a * n, 1) + 25 * l * (l - 1) + 100 * l;
}
const levelOf = (total) => {
  total = xpTotal(total);
  if (total === null) return { level: 0, into: 0 };
  let low = 0,
    high = 1;
  while (cumulative(high) <= total) high *= 2;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (cumulative(mid) <= total) low = mid;
    else high = mid;
  }
  return { level: low, into: total - cumulative(low) };
};
const xpOf = (g, uid) => (g.xp[uid] ||= { total: 0, last: 0 });
const xpCooldown = (g) =>
  Number.isInteger(g.levelCooldown) &&
  g.levelCooldown >= 5 &&
  g.levelCooldown <= 300
    ? g.levelCooldown
    : 60;
const xpTotal = (value) => {
  const n =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const xpWait = (g, xp, now) => {
  const elapsed = xp?.last > 0 ? now - xp.last : Infinity;
  return elapsed >= 0 ? Math.max(0, xpCooldown(g) * 1000 - elapsed) : 0;
};

// give reward roles up to `level`; with remove=true also take away the ones above it

Object.assign(module.exports, {
  MAX_LEVEL,
  need,
  cumulative,
  levelOf,
  xpOf,
  xpCooldown,
  xpTotal,
  xpWait,
});
