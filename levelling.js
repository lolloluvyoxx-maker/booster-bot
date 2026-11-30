const crypto = require("node:crypto");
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
};
function policy(g) {
  return { ...defaults, ...g.xpPolicy };
}
function assess(m, cfg, now = Date.now()) {
  if (m.author.bot || m.system || m.webhookId) return null;
  const roles = m.member?.roles?.cache;
  const channels = [m.channel.id, m.channel.parentId].filter(Boolean);
  if (
    channels.some((id) => cfg.channels.includes(id)) ||
    cfg.roles.some((id) => roles?.has(id))
  )
    return null;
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
  const fingerprint = crypto
    .createHash("sha256")
    .update(
      text ||
        [...(m.attachments?.keys() || []), ...(m.stickers?.keys() || [])].join(
          ":",
        ),
    )
    .digest("base64url");
  const key = m.guild.id + ":" + m.author.id,
    old = hashes.get(key);
  if (old?.fingerprint === fingerprint && now - old.at < cfg.duplicate * 1000)
    return null;
  const weights = Object.entries(cfg.role)
    .filter(([id]) => roles?.has(id))
    .map(([, n]) => n);
  const factor =
    (weights.length ? Math.max(...weights) : 1) *
    (cfg.channel[channels[0]] ?? cfg.channel[channels[1]] ?? 1) *
    (m.member?.premiumSince ? cfg.boost : 1);
  return {
    amount: Math.max(
      1,
      Math.round(
        (cfg.min + Math.floor(Math.random() * (cfg.max - cfg.min + 1))) *
          factor,
      ),
    ),
    accepted() {
      hashes.delete(key);
      hashes.set(key, { fingerprint, at: now });
      if (hashes.size > 50000) hashes.delete(hashes.keys().next().value);
    },
  };
}
function configure(current, args) {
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
  else return null;
  return cfg;
}
module.exports = { policy, assess, configure };

const need = (l) => 5 * l * l + 50 * l + 100;
function cumulative(l) {
  if (l <= 0) return 0;
  const factors = [l - 1, l, 2 * l - 1];
  factors[factors.findIndex((n) => n % 2 === 0)] /= 2;
  factors[factors.findIndex((n) => n % 3 === 0)] /= 3;
  return 5 * factors.reduce((a, n) => a * n, 1) + 25 * l * (l - 1) + 100 * l;
}
const levelOf = (total) => {
  if (!Number.isSafeInteger(total) || total < 0) return { level: 0, into: 0 };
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
  need,
  cumulative,
  levelOf,
  xpOf,
  xpCooldown,
  xpTotal,
  xpWait,
});
