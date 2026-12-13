const fs = require("fs");
const path = require("path");
const {
  Client, GatewayIntentBits, Partials, Events, PermissionFlagsBits: P,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  AttachmentBuilder, ChannelType, Routes,
} = require("discord.js");
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");

const { pages: musicPages, registerMusic } = require("./features/music/music");

const { count, MOD_KINDS: MS_KINDS, parseModStats, parseXpRows } = require("./shared/leaderboard-import");

const { LevelSyncError, syncLevelRoles } = require("./features/leveling/level-sync");
const { readLevelHistory } = require("./features/leveling/level-history");
const { openPostgres, snapshotState } = require("./storage/postgres-store");
const { gzip, gunzip } = require("node:zlib");
const { promisify } = require("node:util");
const { listBoostMembers, freshBoostMember, guardedSweep } = require("./features/booster/booster-sync");



// ---------------------------------------------------------------------
//  Storage
// ---------------------------------------------------------------------
const ROOT_DIR = path.resolve(__dirname, "..");
const IS_ENTRYPOINT = require.main?.filename === path.join(ROOT_DIR, "index.js");
const DB_PATH = process.env.CONFIG_PATH || path.join(ROOT_DIR, "config.json");
const emptyDb = () => ({ guilds: {}, afk: {} });
const recordObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const normalizeDb = (value) => {
  if (!recordObject(value) || [value.guilds, value.afk].some((v) => v != null && !recordObject(v)))
    throw new Error("Invalid bot database");
  return { ...value, guilds: value.guilds ?? {}, afk: value.afk ?? {} };
};
function readFileDb() {
  try { return normalizeDb(JSON.parse(fs.readFileSync(DB_PATH, "utf8"))); }
  catch (e) { if (e.code === "ENOENT") return emptyDb(); throw e; }
}
let db = process.env.DATABASE_URL && IS_ENTRYPOINT ? emptyDb() : readFileDb();
let postgres, dirty = false, draining=false;
const inflight = new Map();
const save = () => { dirty = true; };
let dbTail = Promise.resolve();
function queueDb(fn) {
  const work = dbTail.then(fn);
  dbTail = work.catch(() => {});
  return work;
}
function flushFile() {
  if (!dirty) return true;
  try {
    fs.writeFileSync(DB_PATH + ".tmp", JSON.stringify(db, null, 2), { mode: 0o600, flush:true });
    fs.renameSync(DB_PATH + ".tmp", DB_PATH);
    dirty = false;
    return true;
  } catch (e) { console.error("[save]", e.code || e.name); return false; }
}
let pendingFlush;
function flush() {
  if (!postgres) return flushFile();
  if (pendingFlush) return pendingFlush;
  if (!dirty) return true;
  pendingFlush = queueDb(async () => {
    dirty = false;
    try { await postgres.write(db); return true; }
    catch (e) { dirty = true; console.error("[postgres save]", e.code || e.name); return false; }
  }).finally(() => { pendingFlush = null; });
  return pendingFlush;
}

async function durable() {
  do { if (!await flush()) throw new Error("Storage write failed"); } while (dirty);
}
const xpJobs = new Map();
function withXpGuild(id, action) {
  const job = (xpJobs.get(id) || Promise.resolve()).catch(()=>{}).then(action);
  xpJobs.set(id,job);
  return job.finally(()=>{ if(xpJobs.get(id)===job) xpJobs.delete(id); });
}
// Role requests for the same member stay ordered without holding the guild XP lock.
const rewardMemberJobs = new Map();
function withRewardMember(gid, uid, action) {
  const key = gid + ":" + uid;
  const job = (rewardMemberJobs.get(key) || Promise.resolve()).catch(()=>{}).then(action);
  rewardMemberJobs.set(key, job);
  return job.finally(()=>{ if (rewardMemberJobs.get(key) === job) rewardMemberJobs.delete(key); });
}
// Caller serializes XP mutations per guild. Swap only after durable success.
async function commitXp(id,state,next,meta={source:"sync"}, patch={}) {
  const old=state.xp;
  if(postgres){
    await queueDb(async()=>{
      try{await postgres.write({...db,guilds:{...db.guilds,[id]:{...state,...patch,xp:next}}},meta);}
      catch(e){console.error("[xp commit]",e.code||e.name);throw new LevelSyncError("Couldn't save the XP database. No sync changes were applied.");}
      Object.assign(state,patch,{xp:next});
    });return;
  }
  const ledger=db.xpLedger??=[], size=ledger.length;
  for(const uid of new Set([...Object.keys(next),...Object.keys(old)])){
    const before=xpTotal(old[uid]?.total??0),total=xpTotal(next[uid]?.total??0);
    if(before!==total && before!==null && total!==null)ledger.push(fileEntry(id,uid,total-before,total,meta));
  }
  const wasDirty=dirty, prior=Object.fromEntries(Object.keys(patch).map(key=>[key,state[key]]));
  Object.assign(state,patch,{xp:next});save();
  if(!flushFile()){ledger.length=size;Object.assign(state,prior,{xp:old});dirty=wasDirty;throw new LevelSyncError("Couldn't save the XP database. No sync changes were applied.");}
}
function fileEntry(guild_id,user_id,delta,total,{source,actor,reason=source,undo}){
  return {id:require("node:crypto").randomUUID(),guild_id,user_id,at:new Date().toISOString(),delta,total,source,actor,reason,undo_of:undo};
}
const COMMAND_PREFIX = ",";
const DEFAULTS = () => ({
  prefix: COMMAND_PREFIX, modlog: null, immuneRoles: [], dmOnAction: true, requireReason: false,
  leveling: false, levelCooldown: 60, levelChannel: null, levelMessage: "{user} reached level **{level}**",
  levelRewards: {}, xp: {}, cases: [], caseSeq: 0, modImport: {}, modLive: {},
  pingOnJoin: { enabled: false, channelIds: [], card: true, ghost: false, message: "welcome {user} to {server}! you're member #{count}." },
  sticky: {}, channelLocks: {}, channelHides: {}, pendingRewardCleanup: {},
  antiminor: { enabled: false, channels: [], mediaChannels: [], logChannel: null, modRole: null },
  booster: {
    enabled: false, autoSweep: true, autoKick: false, roleId: null, dm: false, logChannel: null, exemptRoles: [],
    perksGuildId: null, perksRoleId: null,
    boostMsg: "thanks for boosting **{server}**, {user}!", unboostMsg: "{user} stopped boosting **{server}**",
  },
});
function initializeGuild(cur) {
  cur.prefix = COMMAND_PREFIX;
  for (const [k, v] of Object.entries(DEFAULTS())) {
    if (!(k in cur)) cur[k] = v;
    else if (v && typeof v === "object" && !Array.isArray(v) && cur[k] && typeof cur[k] === "object")
      for (const [k2, v2] of Object.entries(v)) if (!(k2 in cur[k])) cur[k][k2] = v2;
  }
  return cur;
}
function G(id) { return initializeGuild(db.guilds[id] ||= {}); }

// ---------------------------------------------------------------------
//  Help card renderer (canvas)
// ---------------------------------------------------------------------
const FONT_DIR = path.join(ROOT_DIR, "fonts");
const BUNDLED_FONTS = path.join(ROOT_DIR, "assets", "fonts");
for (const [file, weight] of [["Poppins-Regular.ttf", "r"], ["Poppins-Medium.ttf", "m"], ["Poppins-Bold.ttf", "b"]]) {
  try {
    const p = path.join(FONT_DIR, file);
    if (fs.existsSync(p)) GlobalFonts.registerFromPath(p, "Poppins" + weight);
    else GlobalFonts.registerFromPath(path.join(BUNDLED_FONTS, file), "Poppins" + weight);
  } catch (e) { console.error("[font] errore:", e.message); }
}
console.log("[font] Poppins caricato:", ["r", "m", "b"].every((w) => GlobalFonts.has("Poppins" + w)));
const F = (w, size) => `${size}px ${GlobalFonts.has("Poppins" + w) ? "Poppins" + w : "Arial, Helvetica, sans-serif"}`;

const C = {
  pink: "#ff2e88", white: "#fafafa", desc: "#8b8b92", head: "#6c6c75", gray: "#6c6c75",
  foot: "#6c6c75", line: "rgba(255,255,255,0.06)", top: "#212126", bottom: "#161619",
};
// card body: darker gradient + 2px soft border (same look for every card)
function paintCard(ctx, x, y, w, h, r = 100) {
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.45)"; ctx.shadowBlur = 60; ctx.shadowOffsetY = 20;
  const grad = ctx.createLinearGradient(0, y, 0, y + h);
  grad.addColorStop(0, C.top); grad.addColorStop(1, C.bottom);
  ctx.fillStyle = grad; roundRect(ctx, x, y, w, h, r); ctx.fill();
  ctx.restore();
}
function paintBorder(ctx, x, y, w, h, r = 100) {
  ctx.save(); ctx.strokeStyle = "rgba(255,255,255,0.06)"; ctx.lineWidth = 2;
  roundRect(ctx, x + 1, y + 1, w - 2, h - 2, r - 1); ctx.stroke(); ctx.restore();
}

// [name, args, description]  (names are stored without the prefix)
const GENERAL_PAGE = 2;
const PAGES = {
  1: { cat: "Booster", rows: [
    ["booster", "[status|enable|disable|role|dm|unboost|boostmsg|unboostmsg|perks|access|log|exempt|sync|sweep|autosweep]", "booster perks and DM tests (admin only)"],
    ["unboost", "dm test", "send yourself a test of the unboost DM (admin only)"],
  ] },
  2: { cat: "General", rows: [
    ["help", "[category|command]", "browse every command"],
  ] },
  3: { cat: "Leveling", rows: [
    ["addxp", "<@user> <amount>", "grant (or, with a negative amount, remove) xp from a member"],
    ["leaderboard", "", "show the server xp leaderboard"],
    ["levelchannel", "<#channel | here>", "choose where level-up messages are sent (`#channel` or `here`)"],
    ["leveling", "[status|on|off|cooldown|sync]", "check XP settings or recover XP from existing roles or announcements"],
    ["levelmessage", "[text | reset]", "customise the level-up announcement ({user} and {level})"],
    ["levelreward", "[add|map|remove]", "manage roles awarded at certain levels"],
  ] },
  4: { cat: "Leveling", rows: [
    ["lbread", "[preview|apply|roles|export]", "read XP from a pasted leaderboard or level roles"],
    ["rank", "[user]", "show your (or someone's) level and xp progress"],
    ["resetxp", "<@user | all>", "reset a member's xp, or preview and confirm a full reset"],
    ["setlevel", "<@user> <level>", "set a member's level (xp progress resets to 0)"],
  ] },
  5: { cat: "Moderation", rows: [
    ["ban", "<@user|id> [reason]", "ban a user and delete their messages from the last 7 days"],
    ["botclear", "", "bulk-delete the last 100 messages sent by bots"],
    ["case", "<id>", "view a moderation case by number"],
    ["cases", "[@user]", "list moderation cases (optionally for one user)"],
    ["clearwarns", "<@user>", "remove all of a member's warnings"],
    ["delwarn", "<id>", "delete a warning (or any case) by number"],
  ] },
  6: { cat: "Moderation", rows: [
    ["hide", "[#channel]", "hide a channel from @everyone"],
    ["history", "<@user|id>", "list every moderation case of a member"],
    ["kick", "<@user> [reason]", "kick a member from the server"],
    ["lock", "[#channel] [reason]", "stop @everyone from sending messages in a channel"],
    ["lockdown", "[confirm|off]", "preview, confirm or restore a server lockdown"],
    ["modconfig", "[status|log|dm|reason|immune]", "configure the moderation system"],
  ] },
  7: { cat: "Moderation", rows: [
    ["modstats", "[read|read clear]", "moderator action leaderboard (read = import another bot's modstats)"],
    ["slowmode", "<seconds|duration|off>", "set a channel's slowmode (e.g. 10, 30s, 2m, or off)"],
    ["timeout", "<@user> <duration> [reason]", "timeout a member for a duration (e.g. 10m, 2h, 1d)"],
    ["unban", "<id> [reason]", "lift a ban by user id"],
    ["unhide", "[#channel]", "make a hidden channel visible to @everyone again"],
    ["unlock", "[#channel]", "let @everyone send messages in a channel again"],
  ] },
  8: { cat: "Moderation", rows: [
    ["modread", "[message link|set|clear|link]", "import another bot’s moderation stats"],
    ["untimeout", "<@user> [reason]", "remove a member's timeout early"],
    ["warn", "<@user> [reason]", "issue a formal warning to a member"],
    ["warnings", "[@user]", "view your warnings; staff can view all warnings"],
  ] },
  12: { cat: "Safety", rows: [
    ["antiminor", "[status|enable|disable|log|modrole|watch|attach|test]", "detect & remove self-reported minors (admin only)"],
    ["study", "[#log-channel …] [limit] [sample] [noocr]", "learn from past minor-detection logs of any bot: outcomes + regex replay (admin only)"],
  ] },
  13: { cat: "Utility", rows: [
    ["afk", "[reason]", "mark yourself as afk."],
    ["avatar", "[@user]", "show a user's avatar (alias: ,av)"],
    ["clearsnipes", "", "clear all sniped deletes, edits, and removed reactions"],
    ["editsnipe", "[n]", "show the original text of the last edited message"],
    ["pingonjoin", "[on|off|channel #ch…|channel remove #ch|message <text|reset>|card <on|off>|ghost <on|off>|test]", "ping & welcome new members in a channel when they join"],
    ["prefix", "", "show the command prefix"],
  ] },
  15: { cat: "Utility", rows: [
    ["stickymessage", "[#channel] <text|off>", "pin a message to the bottom of a channel; it re-posts after new messages"],
    ["synccategory", "", "sync every channel in this category's permissions with the category"],
  ] },
  14: { cat: "Utility", rows: [
    ["reactionsnipe", "[n]", "show the last reaction removed from a message"],
    ["reload", "", "reload the saved server configuration from disk"],
    ["setbotbanner", "[image | remove]", "set my banner for THIS server (attach an image)"],
    ["setbotbio", "[text | remove]", "set my bio for THIS server"],
    ["setbotpfp", "[image | remove]", "set my avatar for THIS server (attach an image)"],
    ["snipe", "[n]", "show the last deleted message in this channel"],
  ] },
  9: { cat: "Music", rows: musicPages[0] },
  10: { cat: "Music", rows: musicPages[1] },
  11: { cat: "Music", rows: musicPages[2] },
};
// Preserve old component page IDs; only their display order changes.
const VALID_PAGES = [GENERAL_PAGE, ...Object.keys(PAGES).map(Number).filter((page) => page !== GENERAL_PAGE).sort((a, b) => a - b)];
const firstPageOf = (cat) => VALID_PAGES.find((page) => PAGES[page].cat === cat);
// Booster and Safety are hidden from anyone without bot owner access.
const {isOwner:isBotOwner,resolve:resolveOwnerApplication}=require("./discord/bot-owner").ownerAccess(()=>client.application);
const hasMemberPermission = (m, permission) => isBotOwner(m.author?.id) || Boolean(m.member?.permissions?.has(permission));
const HIDDEN_CATS = new Set(["Booster", "Safety"]);
const HIDDEN_CMDS = new Set(["booster", "antiminor", "study"]);
const pagesFor = (uid) => VALID_PAGES.filter((pg) => isBotOwner(uid) || !HIDDEN_CATS.has(PAGES[pg].cat));
const catsFor = (uid) => [...new Set(pagesFor(uid).map((page) => PAGES[page].cat))];
const pageLabel = (page, uid) => {
  const pages = pagesFor(uid);
  return [pages.indexOf(page) + 1, pages.length];
};

function fit(ctx, text, max) {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + "…").width > max) t = t.slice(0, -1);
  return t + "…";
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderHelp(page, prefix, viewerId) {
  const data = PAGES[page] || { cat: null, rows: [] };
  const rows = data.rows;
  const W = 1920, CX = 52, CY = 52, CW = 1816, L = 156, R = 1764;
  const rowsN = Math.max(rows.length, 1);
  const lastCenter = 390 + (rowsN - 1) * 120;
  const footLine = lastCenter + 97;
  const bottom = footLine + 89;
  const H = bottom + 52;

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");

  // card (with shadow)
  paintCard(ctx, CX, CY, CW, bottom - CY);
  paintBorder(ctx, CX, CY, CW, bottom - CY);

  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  // eyebrow: ● XX • HELP
  ctx.fillStyle = C.pink;
  ctx.beginPath(); ctx.arc(162, 140, 8, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.head;
  ctx.font = F("m", 30);
  ctx.letterSpacing = "6px";
  ctx.fillText("XX • HELP", 190, 141);
  ctx.letterSpacing = "0px";

  // title
  ctx.fillStyle = C.white;
  ctx.font = F("b", 88);
  ctx.textBaseline = "alphabetic";
  ctx.fillText(data.cat || "Help", L, 264);

  // counter  05 / 15
  ctx.font = F("b", 56);
  const [pa, pb] = pageLabel(page, viewerId), a = String(pa).padStart(2, "0"), b = String(pb);
  const wA = ctx.measureText(a).width, wS = ctx.measureText(" / ").width, wB = ctx.measureText(b).width;
  let x = R - (wA + wS + wB);
  ctx.fillStyle = C.pink; ctx.fillText(a, x, 250); x += wA;
  ctx.fillStyle = "#55555c"; ctx.fillText(" / ", x, 250); x += wS;
  ctx.fillStyle = C.desc; ctx.fillText(b, x, 250);

  // dividers
  ctx.fillStyle = C.line;
  ctx.fillRect(L, 307, R - L, 2);
  ctx.fillRect(L, footLine, R - L, 2);

  // rows
  ctx.textBaseline = "middle";
  if (!rows.length) {
    ctx.fillStyle = C.desc; ctx.font = F("r", 40);
    ctx.fillText("no commands listed on this page yet", L, 390);
  }
  rows.forEach(([name, args, desc], i) => {
    const cy = 390 + i * 120;
    ctx.font = F("b", 52);
    ctx.fillStyle = C.white;
    const n = prefix + name;
    ctx.fillText(n, L, cy + 2);
    const nw = ctx.measureText(n).width;
    if (args) {
      ctx.font = F("r", 38);
      ctx.fillStyle = C.pink;
      const ax = L + nw + 28;
      ctx.fillText(fit(ctx, args, 796 - ax), ax, cy + 4);
    }
    ctx.font = F("r", 40);
    ctx.fillStyle = C.desc;
    ctx.fillText(fit(ctx, desc, R - 856), 856, cy + 4);
  });

  // footer
  ctx.font = F("m", 28);
  ctx.fillStyle = C.foot;
  ctx.letterSpacing = "5px";
  ctx.fillText("USE THE MENU TO SWITCH CATEGORIES", L, footLine + 40);
  ctx.letterSpacing = "0px";
  ctx.textAlign = "right";
  ctx.font = F("r", 32);
  ctx.fillText(prefix + "help", R, footLine + 40);

  return canvas.toBuffer("image/png");
}

// ---------------------------------------------------------------------
//  Settings card renderer (antiminor / modconfig / pingonjoin / booster)
// ---------------------------------------------------------------------
const CMD_DESC = {}, CAT_OF = {};
for (const pg of Object.values(PAGES)) for (const [n, , d] of pg.rows) { CMD_DESC[n] = d; CAT_OF[n] = pg.cat; }

const GLYPH_RANGES = [[0,0],[13,13],[32,126],[160,263],[266,283],[286,291],[296,305],[310,311],[313,328],[332,347],[350,357],[360,382],[399,399],[402,402],[508,509],[536,539],[601,601],[700,700],[710,711],[713,713],[728,733],[960,960],[2305,2307],[2309,2317],[2319,2321],[2323,2344],[2346,2355],[2357,2361],[2364,2373],[2375,2377],[2379,2381],[2384,2384],[2392,2398],[2400,2416],[2418,2418],[7808,7813],[7868,7869],[7922,7923],[7928,7929],[8204,8205],[8211,8212],[8216,8218],[8220,8222],[8224,8226],[8230,8230],[8240,8240],[8249,8250],[8260,8260],[8360,8360],[8364,8364],[8377,8378],[8381,8381],[8467,8467],[8482,8482],[8486,8486],[8494,8494],[8706,8706],[8710,8710],[8719,8719],[8721,8722],[8725,8725],[8729,8730],[8734,8734],[8747,8747],[8776,8776],[8800,8800],[8804,8805],[9674,9674],[9676,9676],[64257,64258]];
const inRanges = (cp) => { for (const [a, b] of GLYPH_RANGES) { if (cp < a) return false; if (cp <= b) return true; } return false; };
// keeps only characters Poppins can draw (fancy unicode is normalised, the rest dropped) -> no more tofu boxes
function safe(t) {
  let out = "";
  for (const ch of String(t ?? "").normalize("NFKC")) {
    const cp = ch.codePointAt(0);
    if (cp === 9) { out += " "; continue; }
    if (cp < 32 && cp !== 10) continue;
    if (cp === 10 || inRanges(cp)) out += ch;
  }
  return out.replace(/[ \t]{2,}/g, " ").replace(/ *\n */g, "\n").trim();
}

const ago = (ms) => {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  for (const [n, l] of [[31536000, "y"], [2592000, "mo"], [86400, "d"], [3600, "h"], [60, "m"]]) if (s >= n) return Math.floor(s / n) + l + " ago";
  return "just now";
};
// turns mentions / timestamps / emojis into readable text (canvas can't render them)
async function plain(m, text) {
  const t = String(text ?? "");
  const ids = new Set([...t.matchAll(/<@!?(\d+)>/g)].map((x) => x[1]));
  const names = {};
  await Promise.all([...ids].map(async (id) => {
    const u = await m.client.users.fetch(id).catch(() => null);
    names[id] = u ? u.username : "unknown user";
  }));
  return t
    .replace(/<@!?(\d+)>/g, (_, id) => "@" + names[id])
    .replace(/<@&(\d+)>/g, (_, id) => "@" + (m.guild?.roles.cache.get(id)?.name ?? "unknown role"))
    .replace(/<#(\d+)>/g, (_, id) => "#" + (m.guild?.channels.cache.get(id)?.name ?? "unknown"))
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<t:(\d+):R>/g, (_, x) => ago(x * 1000))
    .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, x) => new Date(x * 1000).toUTCString().slice(5, 22) + " UTC")
    .replace(/`/g, "");
}

// Generic card:  { eyebrow, title, badge, tone, icon, iconUrl, blocks | fields, footL, footR }
// blocks: {label,value} | {row:[left,right]} | {text, white?, maxLines?} | {image,size}
const imgCache = new Map();
async function getImage(url) {
  const hit = imgCache.get(url);
  if (hit && Date.now() - hit.t < 600000) return hit.img;
  const img = await Promise.race([loadImage(url), new Promise((_, rej) => setTimeout(() => rej(new Error("image timeout")), 2500))]);
  imgCache.set(url, { img, t: Date.now() });
  if (imgCache.size > 300) imgCache.delete(imgCache.keys().next().value);
  return img;
}

async function renderCard(o) {
  const W = 1920, CX = 52, CY = 52, CW = 1816, L = 156, R = 1764;
  const sf = (t) => safe(t);
  o = { ...o, eyebrow: sf(o.eyebrow), title: sf(o.title) || "—", subtitle: o.subtitle ? sf(o.subtitle) : "", footL: sf(o.footL), footR: sf(o.footR), badge: o.badge ? sf(o.badge) : o.badge, icon: o.icon ? sf(o.icon) || "?" : o.icon };
  const hasIcon = !!(o.iconUrl || o.icon);
  const blocks = (o.blocks || (o.fields || []).map(([label, value]) => ({ label, value }))).map((b) =>
    b.quote !== undefined ? { ...b, label: sf(b.label), quote: sf(b.quote) || "—" }
    : b.label !== undefined ? { ...b, label: sf(b.label), value: sf(b.value) || "—" }
    : b.row ? { ...b, row: b.row.map(sf) }
    : b.lb ? { ...b, lb: { ...b.lb, name: sf(b.lb.name) || "user", sub: b.lb.sub !== undefined ? sf(b.lb.sub) : undefined, unit: b.lb.unit !== undefined ? sf(b.lb.unit) : undefined } }
    : b.usage ? { ...b, usage: { cmd: sf(b.usage.cmd), args: sf(b.usage.args) } }
    : b.text !== undefined ? { ...b, text: sf(b.text) || "—" } : b);
  // load every image in parallel (cached, 2.5s max each) so slow CDN requests never stack up
  const imgs = {};
  await Promise.all([...new Set([o.iconUrl, o.bannerUrl, ...blocks.map((b) => b.lb?.avatar), ...blocks.map((b) => b.image)].filter(Boolean))]
    .map((u) => getImage(u).then((i) => { imgs[u] = i; }).catch(() => {})));
  // tone: good = green, bad = red, neutral = gray (no tone = default gray badge)
  const TONE = { good: ["#143a29", "#4ade80", "74,222,128"], bad: ["#3f1a23", "#ff6b81", "255,90,110"], neutral: ["#34343a", "#b0b0b8", null] }[o.tone] || ["#3b3b41", "#d0d0d5", null];
  const dotColor = C.pink;
  const meas = createCanvas(10, 10).getContext("2d");

  const wrap = (text, maxW, maxLines, size) => {
    const lines = [];
    for (const para of String(text ?? "").split("\n")) {
      const toks = [];
      let prevSpace = true;
      for (const sg of para.split(/(\*\*[^*]+\*\*)/).filter(Boolean)) {
        const bold = sg.length > 4 && sg.startsWith("**") && sg.endsWith("**");
        for (const part of (bold ? sg.slice(2, -2) : sg).match(/\s+|\S+/g) || []) {
          if (/^\s+$/.test(part)) { prevSpace = true; continue; }
          toks.push({ t: part, bold, sp: prevSpace }); prevSpace = false;
        }
      }
      meas.font = F("r", size);
      const sp = meas.measureText(" ").width;
      let line = [], x = 0;
      for (const tk of toks) {
        meas.font = F(tk.bold ? "b" : "r", size);
        let w = meas.measureText(tk.t).width;
        if (w > maxW) { tk.t = fit(meas, tk.t, maxW); w = meas.measureText(tk.t).width; }
        if (line.length && x + (tk.sp ? sp : 0) + w > maxW) { lines.push(line); line = []; x = 0; }
        if (line.length && tk.sp) x += sp;
        line.push({ ...tk, x, w }); x += w;
      }
      lines.push(line);
    }
    if (lines.length > maxLines) {
      lines.length = maxLines;
      const last = lines[maxLines - 1], e = last[last.length - 1];
      last.push({ t: "…", bold: false, x: e ? e.x + e.w + 4 : 0, w: 20 });
    }
    return lines;
  };

  // ---- layout
  let y = hasIcon ? 525 : o.subtitle ? 489 : blocks[0]?.lb ? 414 : 390, endY = y;
  const placed = [];
  for (const b of blocks) {
    if (b.quote !== undefined) {
      const lines = wrap(b.quote, R - L - 90, 4, 36), bh = lines.length * 52 + 44;
      placed.push({ b, y, lines }); endY = y + 34 + bh - 26; y += 34 + bh + 65;
    } else if (b.label !== undefined) {
      const lines = wrap(b.value, R - L, b.maxLines ?? 3, 40);
      placed.push({ b, y, lines }); endY = y + 49 + (lines.length - 1) * 56; y += 91 + 49 + (lines.length - 1) * 56;
    } else if (b.row) {
      placed.push({ b, y }); endY = y; y += 100;
    } else if (b.lb) {
      placed.push({ b, y }); endY = y; y += 132;
    } else if (b.usage) {
      placed.push({ b, y }); endY = y + 49; y += 140;
    } else if (b.image) {
      const sz = b.size || 900;
      placed.push({ b, y, sz }); endY = y - 20 + sz + 10; y += sz + 40;
    } else {
      const lines = wrap(b.text, R - L, b.maxLines || 8, 44);
      placed.push({ b, y, lines }); endY = y + (lines.length - 1) * 64; y += lines.length * 64 + 36;
    }
  }
  const footLine = endY + 85;
  const bottom = footLine + 89;
  const H = bottom + 52;

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");

  // card + shadow
  paintCard(ctx, CX, CY, CW, bottom - CY);
  // Keep the banner within the existing header and fade it into the card body.
  const banner = o.bannerUrl && imgs[o.bannerUrl];
  if (banner || o.glow) {
    ctx.save();
    roundRect(ctx, CX, CY, CW, bottom - CY, 100); ctx.clip();
    if (banner) {
      // Reference card: full 1816px width, with the banner fading out at y=316.
      const gh = Math.min(Math.round(CW * 264 / 1816), bottom - CY);
      const header = createCanvas(CW, gh), hc = header.getContext("2d");
      const scale = Math.max(CW / banner.width, gh / banner.height);
      const w = banner.width * scale, h = banner.height * scale;
      hc.drawImage(banner, (CW - w) / 2, (gh - h) * 0.59, w, h);
      hc.fillStyle = "rgba(19,19,23,0.52)";
      hc.fillRect(0, 0, CW, gh);
      hc.globalCompositeOperation = "destination-in";
      const fade = hc.createLinearGradient(0, 0, 0, gh);
      fade.addColorStop(0, "rgba(0,0,0,1)");
      fade.addColorStop(0.6, "rgba(0,0,0,0.8)");
      fade.addColorStop(1, "rgba(0,0,0,0)");
      hc.fillStyle = fade; hc.fillRect(0, 0, CW, gh);
      ctx.drawImage(header, CX, CY);
    } else {
      const gh = Math.min(520, bottom - CY);
      const glow = ctx.createLinearGradient(0, CY, 0, CY + gh);
      glow.addColorStop(0, "rgba(255,45,138,0.22)"); glow.addColorStop(1, "rgba(255,45,138,0)");
      ctx.fillStyle = glow; ctx.fillRect(CX, CY, CW, gh);
    }
    ctx.restore();
  }
  paintBorder(ctx, CX, CY, CW, bottom - CY);

  ctx.textAlign = "left"; ctx.textBaseline = "middle";

  // badge
  if (o.badge) {
    ctx.font = F("b", 24); ctx.letterSpacing = "3px";
    const tw = ctx.measureText(o.badge).width, bw = tw + 56, bh = 54, bx = R - bw, by = 96;
    ctx.fillStyle = TONE[0]; roundRect(ctx, bx, by, bw, bh, 27); ctx.fill();
    ctx.fillStyle = TONE[1]; ctx.fillText(o.badge, bx + 28, by + bh / 2 + 2);
    ctx.letterSpacing = "0px";
  }

  let divY;
  if (hasIcon) {
    const IX = L, IY = 227, IS = 174;
    ctx.fillStyle = "#2e2e33"; roundRect(ctx, IX, IY, IS, IS, 42); ctx.fill();
    ctx.strokeStyle = "#3d3d43"; ctx.lineWidth = 2; ctx.stroke();
    let drew = false;
    if (imgs[o.iconUrl]) {
      ctx.save(); roundRect(ctx, IX, IY, IS, IS, 42); ctx.clip(); ctx.drawImage(imgs[o.iconUrl], IX, IY, IS, IS); ctx.restore(); drew = true;
    }
    if (!drew) {
      ctx.fillStyle = "#d6d6db"; ctx.font = F("b", 76); ctx.textAlign = "center";
      ctx.fillText((o.icon || o.title || "?")[0].toUpperCase(), IX + IS / 2, IY + IS / 2 + 4); ctx.textAlign = "left";
    }
    ctx.fillStyle = dotColor; ctx.beginPath(); ctx.arc(372, 281, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = banner ? "#d3d3db" : C.head; ctx.font = F("m", 26); ctx.letterSpacing = "5px";
    ctx.fillText(o.eyebrow.toUpperCase(), 401, 282); ctx.letterSpacing = "0px";
    ctx.fillStyle = C.white; ctx.font = F("b", 68);
    ctx.fillText(fit(ctx, o.title, R - 366), 366, 348);
    if (o.subtitle) { ctx.font = F("r", 28); ctx.fillStyle = C.foot; ctx.fillText(fit(ctx, o.subtitle, R - 366 - 300), 366, 400); }
    divY = 446;
  } else {
    ctx.fillStyle = dotColor; ctx.beginPath(); ctx.arc(162, 140, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = C.head; ctx.font = F("m", 30); ctx.letterSpacing = "4px";
    ctx.fillText(o.eyebrow.toUpperCase(), 190, 141); ctx.letterSpacing = "0px";
    ctx.fillStyle = C.white; ctx.font = F("b", 88); ctx.textBaseline = "alphabetic";
    ctx.fillText(fit(ctx, o.title, o.counter ? R - L - 300 : R - L), L, 264);
    if (o.counter) {
      ctx.font = F("b", 52);
      const ca = String(o.counter[0]).padStart(2, "0"), cb = String(o.counter[1]).padStart(2, "0");
      const wA = ctx.measureText(ca).width, wS = ctx.measureText(" / ").width, wB = ctx.measureText(cb).width;
      let cx = R - (wA + wS + wB);
      ctx.fillStyle = C.pink; ctx.fillText(ca, cx, 249); cx += wA;
      ctx.fillStyle = C.head; ctx.fillText(" / ", cx, 249); cx += wS;
      ctx.fillStyle = C.head; ctx.fillText(cb, cx, 249);
    }
    ctx.textBaseline = "middle";
    if (o.subtitle) {
      ctx.font = F("r", 40); ctx.fillStyle = C.desc;
      ctx.fillText(fit(ctx, o.subtitle, R - L), L, 329);
      divY = 398;
    } else divY = 307;
  }
  ctx.fillStyle = C.line; ctx.fillRect(L, divY, R - L, 2);

  // body
  for (const { b, y: by, lines, sz } of placed) {
    if (b.quote !== undefined) {
      ctx.font = F("m", 24); ctx.letterSpacing = "4px"; ctx.fillStyle = C.foot;
      ctx.fillText(String(b.label).toUpperCase(), L, by); ctx.letterSpacing = "0px";
      const bt = by + 34, bh = lines.length * 52 + 44;
      ctx.fillStyle = "#2c2c31"; roundRect(ctx, L, bt, R - L, bh, 24); ctx.fill();
      ctx.save(); roundRect(ctx, L, bt, R - L, bh, 24); ctx.clip(); ctx.fillStyle = C.pink; ctx.fillRect(L, bt, 8, bh); ctx.restore();
      lines.forEach((ln, i) => { for (const tk of ln) { ctx.font = F("r", 36); ctx.fillStyle = C.white; ctx.fillText(tk.t, L + 44 + tk.x, bt + 48 + i * 52); } });
    } else if (b.label !== undefined) {
      ctx.font = F("m", 24); ctx.letterSpacing = "4px"; ctx.fillStyle = C.foot;
      ctx.fillText(String(b.label).toUpperCase(), L, by); ctx.letterSpacing = "0px";
      lines.forEach((ln, i) => { for (const tk of ln) { ctx.font = F(tk.bold ? "b" : "r", 40); ctx.fillStyle = b.color || C.white; ctx.fillText(tk.t, L + tk.x, by + 49 + i * 56); } });
    } else if (b.row) {
      ctx.font = F("b", 44); ctx.fillStyle = C.white;
      const lt = fit(ctx, b.row[0], 760); ctx.fillText(lt, L, by);
      const lw = ctx.measureText(lt).width;
      ctx.font = F("r", 38); ctx.fillStyle = C.desc; ctx.textAlign = "right";
      ctx.fillText(fit(ctx, b.row[1] || "", R - L - lw - 60), R, by + 2); ctx.textAlign = "left";
    } else if (b.usage) {
      ctx.font = F("m", 24); ctx.letterSpacing = "4px"; ctx.fillStyle = C.foot;
      ctx.fillText("USAGE", L, by); ctx.letterSpacing = "0px";
      ctx.font = F("b", 40); ctx.fillStyle = C.white; ctx.fillText(b.usage.cmd, L, by + 49);
      const cw = ctx.measureText(b.usage.cmd).width;
      if (b.usage.args) { ctx.font = F("r", 34); ctx.fillStyle = C.pink; ctx.fillText(fit(ctx, b.usage.args, R - L - cw - 28), L + cw + 28, by + 50); }
    } else if (b.lb) {
      const d = b.lb, top3 = d.rank <= 3, GREY = "#6c6c75";
      ctx.textBaseline = "middle"; ctx.textAlign = "right";
      ctx.font = F("b", top3 ? 46 : 40); ctx.fillStyle = top3 ? C.pink : GREY;
      ctx.fillText(String(d.rank), 224, by + (top3 ? -0.5 : 0.5));
      ctx.textAlign = "left";
      ctx.save(); ctx.beginPath(); ctx.arc(318, by, 46, 0, Math.PI * 2); ctx.closePath(); ctx.clip();
      ctx.fillStyle = "#2b2b2f"; ctx.fillRect(272, by - 46, 92, 92);
      if (imgs[d.avatar]) ctx.drawImage(imgs[d.avatar], 272, by - 46, 92, 92);
      ctx.restore();
      ctx.beginPath(); ctx.arc(318, by, 46, 0, Math.PI * 2); ctx.lineWidth = 4; ctx.strokeStyle = top3 ? C.pink : "#2b2b2f"; ctx.stroke();
      ctx.font = F("b", 46); ctx.fillStyle = C.white; ctx.fillText(fit(ctx, d.name, 900), 399, by - 22.5);
      // sub line ("BAN 227 · TIMEOUT 125 ...") with wide gaps around the dot
      ctx.font = F("m", 28); ctx.letterSpacing = "0.63px"; ctx.fillStyle = GREY;
      let sx = 399;
      String(d.sub !== undefined ? d.sub : "LEVEL " + d.level).toUpperCase().split(" · ").forEach((t, k) => {
        if (k) { sx += 19; ctx.fillText("·", sx, by + 27); sx += ctx.measureText("·").width + 19; }
        ctx.fillText(t, sx, by + 27); sx += ctx.measureText(t).width;
      });
      ctx.letterSpacing = "0px";
      const unit = (d.unit !== undefined ? d.unit : "XP").toUpperCase();
      ctx.textAlign = "right"; ctx.font = F("m", 28); ctx.letterSpacing = "1.5px"; ctx.fillStyle = GREY;
      ctx.fillText(unit, R + 1, by + 1); const xw = ctx.measureText(unit).width; ctx.letterSpacing = "0px";
      ctx.font = F("b", 42); ctx.fillStyle = C.white; ctx.fillText(String(d.value ?? d.xp), R - xw - 7, by);
      ctx.textAlign = "left";
    } else if (b.image) {
      if (imgs[b.image]) { ctx.save(); roundRect(ctx, L, by - 20, sz, sz, 60); ctx.clip(); ctx.drawImage(imgs[b.image], L, by - 20, sz, sz); ctx.restore(); }
    } else {
      lines.forEach((ln, i) => { for (const tk of ln) {
        ctx.font = F(tk.bold ? "b" : "r", 44);
        ctx.fillStyle = tk.bold || b.white ? C.white : C.desc;
        ctx.fillText(tk.t, L + tk.x, by + i * 64);
      } });
    }
  }

  // footer
  ctx.fillStyle = C.line; ctx.fillRect(L, footLine, R - L, 2);
  ctx.font = F("m", 29); ctx.fillStyle = C.foot; ctx.letterSpacing = "3px";
  ctx.fillText((o.footL || "").toUpperCase(), L, footLine + 40); ctx.letterSpacing = "0px";
  ctx.textAlign = "right"; ctx.font = F("r", 30);
  ctx.fillText(o.footR || "", R, footLine + 40);
  return canvas.toBuffer("image/png");
}

// ---------------------------------------------------------------------
//  Case card (ban / kick / timeout / warn ...): "CASE #2 • BAN"
// ---------------------------------------------------------------------
const CASE_COL = { ban: "#f0425f", kick: "#ff8a3d", timeout: "#ff8a3d", warn: "#f7c948", unban: "#4ade80", untimeout: "#4ade80" };
async function renderCase(o) {
  const W = 1920, CX = 52, CY = 52, CW = 1816, L = 156, R = 1764;
  const col = CASE_COL[o.type] || C.pink;
  const name = safe(o.name) || "user", reason = safe(o.reason) || "—", by = safe(o.by) || "unknown";
  const eyebrow = safe(`case #${o.n} • ${o.type}${o.dur ? " • " + o.dur : ""}`).toUpperCase();
  const chan = safe(o.chan || ""), guild = safe(o.guild || "");
  let img = null;
  if (o.avatarUrl) img = await getImage(o.avatarUrl).catch(() => null);
  const meas = createCanvas(10, 10).getContext("2d");
  meas.font = F("r", 36);
  const words = reason.split(/\s+/); const lines = []; let cur = "";
  for (const w of words) {
    const t = cur ? cur + " " + w : w;
    if (cur && meas.measureText(t).width > R - L - 100) { lines.push(cur); cur = w; } else cur = t;
  }
  lines.push(cur);
  if (lines.length > 4) { lines.length = 4; lines[3] = fit(meas, lines[3] + "…", R - L - 100); }
  const boxTop = 345, bh = lines.length * 52 + 66;
  const footLine = boxTop + bh + 59, bottom = footLine + 87, H = bottom + 52;
  const canvas = createCanvas(W, H), ctx = canvas.getContext("2d");
  paintCard(ctx, CX, CY, CW, bottom - CY, 64); paintBorder(ctx, CX, CY, CW, bottom - CY, 64);
  ctx.textAlign = "left"; ctx.textBaseline = "middle";
  // avatar + coloured ring
  const AX = 218, AY = 153;
  ctx.save(); ctx.beginPath(); ctx.arc(AX, AY, 66, 0, Math.PI * 2); ctx.closePath(); ctx.clip();
  ctx.fillStyle = "#2b2b2f"; ctx.fillRect(AX - 66, AY - 66, 132, 132);
  if (img) ctx.drawImage(img, AX - 66, AY - 66, 132, 132);
  ctx.restore();
  ctx.beginPath(); ctx.arc(AX, AY, 69, 0, Math.PI * 2); ctx.lineWidth = 6; ctx.strokeStyle = col; ctx.stroke();
  // eyebrow / name / id
  ctx.fillStyle = col; ctx.beginPath(); ctx.arc(333, 112, 8, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.head; ctx.font = F("m", 26); ctx.letterSpacing = "5px";
  ctx.fillText(eyebrow, 361, 113); ctx.letterSpacing = "0px";
  ctx.fillStyle = C.white; ctx.font = F("b", 56); ctx.fillText(fit(ctx, name, R - 325), 323, 165);
  ctx.fillStyle = C.head; ctx.font = F("r", 30); ctx.fillText("ID " + safe(o.id), 323, 222);
  ctx.fillStyle = C.line; ctx.fillRect(L, 261, R - L, 2);
  // reason
  ctx.fillStyle = C.foot; ctx.font = F("m", 26); ctx.letterSpacing = "5px"; ctx.fillText("REASON", L, 311); ctx.letterSpacing = "0px";
  ctx.fillStyle = "#2c2c31"; roundRect(ctx, L, boxTop, R - L, bh, 24); ctx.fill();
  ctx.save(); roundRect(ctx, L, boxTop, R - L, bh, 24); ctx.clip(); ctx.fillStyle = col; ctx.fillRect(L, boxTop, 10, bh); ctx.restore();
  ctx.fillStyle = C.white; ctx.font = F("r", 36);
  lines.forEach((ln, i) => ctx.fillText(ln, L + 50, boxTop + bh / 2 - (lines.length - 1) * 26 + i * 52));
  // footer
  ctx.fillStyle = C.line; ctx.fillRect(L, footLine, R - L, 2);
  ctx.fillStyle = C.foot; ctx.font = F("m", 26); ctx.letterSpacing = "4px";
  ctx.fillText(("by " + by).toUpperCase(), L, footLine + 40);
  ctx.textAlign = "right";
  if (chan) ctx.fillText(("# " + chan).toUpperCase(), R, footLine + 40);
  else { ctx.letterSpacing = "0px"; ctx.font = F("r", 30); ctx.fillText(guild, R, footLine + 40); }
  ctx.letterSpacing = "0px";
  return canvas.toBuffer("image/png");
}
// splits a stored case into { dur, reason } (older timeouts stored "10m — reason")
function splitCase(c) {
  if (c.dur) return { dur: c.dur, reason: c.reason };
  if (c.type === "timeout") { const mm = /^(\d+[smhd]) — ([\s\S]*)$/.exec(c.reason || ""); if (mm) return { dur: mm[1], reason: mm[2] }; }
  return { dur: null, reason: c.reason };
}
async function caseReply(m, id, type, user, reason, extra = {}) {
  const mem = extra.mem || await m.guild.members.fetch(user.id).catch(() => null);
  let buf;
  try {
    buf = await renderCase({ n: id, type, dur: extra.dur, name: mem?.displayName ?? user.globalName ?? user.username, id: user.id,
      avatarUrl: (mem ?? user).displayAvatarURL?.({ extension: "png", size: 256 }), reason,
      by: m.member?.displayName ?? m.author.username, chan: m.channel?.name, guild: m.guild.name });
  } catch (e) { console.error("[case card]", e); return null; }
  return m.reply({ files: [new AttachmentBuilder(buf, { name: "case.png" })], allowedMentions: { parse: [], repliedUser: false } }).catch((e) => { console.error("[case send]", e.message); return null; });
}

const {renderLimited,cached:rankCache,clearCache:clearRankCache}=require("./features/leveling/rank-service");
async function rankAvatar(url) {
  if (url.startsWith("data:image/")) return loadImage(url); // local preview
  const hit=imgCache.get(url);if(hit && Date.now()-hit.t<600000)return hit.img;
  const img=await loadImage(await discordAttachment(url,2*1024*1024,2500));
  imgCache.set(url,{img,t:Date.now()});if(imgCache.size>300)imgCache.delete(imgCache.keys().next().value);return img;
}
async function renderRank(o) {
  const W = 1920, CX = 52, CY = 52, CW = 1816, CH = 496, H = CH + 104, R = 1764, X0 = 591;
  const canvas = createCanvas(W, H), ctx = canvas.getContext("2d");
  const printable=v=>String(v||"").replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,"").trim();
  const name = printable(o.name) || printable(o.username) || "user", uname = printable(o.username) || "user";
  paintCard(ctx, CX, CY, CW, CH);
  paintBorder(ctx, CX, CY, CW, CH);

  // avatar with pink ring
  const AX = 328, AY = CY + CH / 2, AR = 160;
  ctx.save(); ctx.shadowColor = "rgba(255,45,138,0.6)"; ctx.shadowBlur = 40;
  ctx.strokeStyle = C.pink; ctx.lineWidth = 8; ctx.beginPath(); ctx.arc(AX, AY, AR + 12, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  ctx.save(); ctx.beginPath(); ctx.arc(AX, AY, AR, 0, Math.PI * 2); ctx.closePath(); ctx.clip();
  ctx.fillStyle = "#3a3a40"; ctx.fillRect(AX - AR, AY - AR, AR * 2, AR * 2);
  try {
    if (!o.avatar) throw new Error("no avatar");
    const img = await rankAvatar(o.avatar);
    ctx.drawImage(img, AX - AR, AY - AR, AR * 2, AR * 2);
  } catch {
    ctx.fillStyle = C.white; ctx.font = F("b", 100); ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText([...name][0].toUpperCase(), AX, AY);
  }
  ctx.restore();

  ctx.textBaseline = "middle"; ctx.textAlign = "left";
  // eyebrow (server) + names
  ctx.fillStyle = C.pink; ctx.beginPath(); ctx.arc(598, 143, 7, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.head; ctx.font = F("m", 26); ctx.letterSpacing = "5px";
  ctx.fillText(fit(ctx, safe(o.guild).toUpperCase() || "SERVER", 700), 623, 144); ctx.letterSpacing = "0px";
  ctx.fillStyle = C.white; ctx.font = F("b", 84); ctx.fillText(fit(ctx, name, 760), X0, 218);
  ctx.fillStyle = C.desc; ctx.font = F("r", 42); ctx.fillText(fit(ctx, "@" + uname, 760), X0, 296);

  // level + rank (top right)
  ctx.textAlign = "right";
  ctx.font = F("b", 100); ctx.fillStyle = C.pink; ctx.fillText(String(o.level), R, 196);
  const lw = ctx.measureText(String(o.level)).width;
  ctx.font = F("m", 30); ctx.letterSpacing = "3px"; ctx.fillStyle = "#8b8b92"; ctx.fillText("LV.", R - lw - 18, 208); ctx.letterSpacing = "0px";
  ctx.font = F("m", 38); ctx.letterSpacing = "2px"; ctx.fillStyle = C.desc;
  ctx.fillText(o.rank === null ? "RANK UNAVAILABLE" : o.rank ? `RANK #${o.rank}` : "UNRANKED", R, 285); ctx.letterSpacing = "0px";

  // progress
  ctx.textAlign = "left"; ctx.font = F("m", 24); ctx.letterSpacing = "4px"; ctx.fillStyle = C.foot;
  ctx.fillText("PROGRESS", X0, 405); ctx.letterSpacing = "0px";
  ctx.textAlign = "right";
  ctx.font = F("r", 32); ctx.fillStyle = C.desc;
  const tail = ` / ${o.need.toLocaleString("en-US")} XP`; ctx.fillText(tail, R, 402);
  const tw = ctx.measureText(tail).width;
  ctx.font = F("b", 38); ctx.fillStyle = C.white; ctx.fillText(o.into.toLocaleString("en-US"), R - tw, 400);
  const BX = X0, BW = R - X0, BY = 448, BH = 36;
  ctx.fillStyle = "#2c2c32"; roundRect(ctx, BX, BY, BW, BH, BH / 2); ctx.fill();
  const frac = Math.max(0, Math.min(1, o.into / o.need));
  if (frac > 0) {
    const width = BW * frac;
    const fill = ctx.createLinearGradient(BX, BY, BX + width, BY);
    fill.addColorStop(0, C.pink); fill.addColorStop(1, "#ff56a0");
    ctx.fillStyle = fill;
    roundRect(ctx, BX, BY, width, BH, Math.min(BH / 2, width / 2));
    ctx.fill();
  }
  return canvas.toBuffer("image/png");
}

async function card(m, o, mode) {
  let buf;
  try { buf = await (o.custom ? o.custom() : renderCard(o)); } catch (e) { console.error("[card]", e); return null; }
  const payload = { files: [new AttachmentBuilder(buf, { name: "card.png" })], allowedMentions: { parse: [], repliedUser: false } };
  try { return await (mode === "send" ? m.channel.send(payload) : m.reply(payload)); }
  catch (e) {
    console.error("[card send]", e.message);
    if (e.code === 50013) m.channel.send({ content: "i need the **attach files** permission in this channel to show cards." }).catch(() => {});
    return null;
  }
}
const cmdOf = (m) => {
  try {
    const pre = G(m.guild.id).prefix;
    const raw = (m.content.startsWith(pre) ? m.content.slice(pre.length).trim().split(/\s+/)[0] : "").toLowerCase();
    return (typeof cmds !== "undefined" && cmds.get(raw)?.name) || raw || "bot";
  } catch { return "bot"; }
};
// commands that answer with plain text instead of a card
const PLAIN = new Set(["history", "afk", "avatar", "clearsnipes", "editsnipe", "prefix", "reactionsnipe", "reload", "setbotbanner", "setbotbio", "setbotpfp",
  "snipe", "stickymessage", "synccategory", "ban", "botclear", "clearwarns", "delwarn", "hide", "kick", "lock", "lockdown", "addxp",
  "levelchannel", "leveling", "levelmessage", "levelreward", "resetxp", "setlevel"]);
async function note(m, good, t, mode, badge, tone) {
  const cmd = cmdOf(m), pre = G(m.guild.id).prefix;
  if (PLAIN.has(cmd)) {
    const payload = { content: String(t), allowedMentions: { parse: [], repliedUser: false } };
    return (mode === "send" ? m.channel.send(payload) : m.reply(payload)).catch(() => null);
  }
  return card(m, {
    eyebrow: `XX • ${CAT_OF[cmd] || "bot"}`, title: cmd.charAt(0).toUpperCase() + cmd.slice(1),
    badge: badge || (good ? "DONE" : "FAILED"), tone: tone || (good ? "good" : "bad"),
    blocks: [{ text: await plain(m, t) }], footL: pre + cmd, footR: m.author.username,
  }, mode);
}
const ok = (m, t, mode) => note(m, true, t, mode);
const info = (m, t) => note(m, true, t, undefined, "INFO", "neutral");
const say = (m, text) => m.reply({ content: text, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
function stateOf(enabled, configured) {
  if (enabled) return { badge: "ENABLED", tone: "good", glow: true };
  if (configured) return { badge: "DISABLED", tone: "bad", glow: true };
  return { badge: "NOT SET UP", tone: "neutral", glow: true };
}
const err = (m, t, mode) => note(m, false, t, mode);

// Only the guild's own Discord banner is used; missing or unavailable banners
// keep the original glow. URLs are refreshed when Discord changes the hash.
const guildBanner = (guild) => {
  try { return guild?.bannerURL?.({ extension: "png", size: 2048 }) || null; }
  catch { return null; }
};
const sendCard = (m, o) => card(m, {
  title: m.guild.name, icon: m.guild.name, iconUrl: m.guild.iconURL({ extension: "png", size: 256 }),
  ...(o.glow ? { bannerUrl: guildBanner(m.guild) } : {}), ...o,
});
const chLabel = (m, id) => (m.guild.channels.cache.get(id) ? "#" + m.guild.channels.cache.get(id).name : "unknown channel");
const roleLabel = (m, id) => (m.guild.roles.cache.get(id) ? "@" + m.guild.roles.cache.get(id).name : "unknown role");
const userName = async (m, id) => (await m.client.users.fetch(id).catch(() => null))?.username ?? "unknown user";
const avatarOf = (u) => u.displayAvatarURL({ extension: "png", size: 256 });

async function lbPayload(guild, client, page, ownerId, all = null) {
  const g = G(guild.id);
  const result=postgres ? await rankCache("page:"+guild.id+":"+page,()=>postgres.page(guild.id,(page-1)*10)) : null;
  all ??= result?.rows ?? await rankingOf(guild);
  const pages = Math.max(1, Math.ceil((result?.total ?? all.length) / 10));
  page = Math.min(Math.max(page || 1, 1), pages);
  const blocks = await Promise.all((result ? all : all.slice((page - 1) * 10, page * 10)).map(async ([id, u], i) => {
    const usr = await client.users.fetch(id).catch(() => null);
    return { lb: { rank: (page - 1) * 10 + i + 1, name: usr?.username ?? "unknown user", level: progression(g).levelOf(u.total).level, xp: u.total,
      avatar: usr ? usr.displayAvatarURL({ extension: "png", size: 128 }) : null } };
  }));
  const buf = await renderCard({ eyebrow: "Leaderboard • top members", title: guild.name, counter: [page, pages], blocks,
    footL: "Ranked by total xp", footR: g.prefix + "rank" });
  const mk = (id) => new ButtonBuilder().setCustomId(`lb:go:${ownerId}:${id}`).setStyle(ButtonStyle.Secondary);
  const row = new ActionRowBuilder();
  if (pages > 1) row.addComponents(mk(page - 1 < 1 ? pages : page - 1).setEmoji("◀️"));
  row.addComponents(mk(page).setEmoji("🔄"));
  if (pages > 1) row.addComponents(mk(page + 1 > pages ? 1 : page + 1).setEmoji("▶️"));
  return { files: [new AttachmentBuilder(buf, { name: "leaderboard.png" })], components: [row] };
}

function helpMessage(page, ownerId, prefix) {
  const vis = pagesFor(ownerId);
  if (!vis.includes(page)) page = GENERAL_PAGE;
  const file = new AttachmentBuilder(renderHelp(page, prefix, ownerId), { name: `help-${page}.png` });
  const cat = PAGES[page]?.cat;
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`help:menu:${ownerId}`)
    .setPlaceholder(cat || "Select a category")
    .addOptions(catsFor(ownerId).map((c) => ({ label: c, value: String(firstPageOf(c)) })));
  const idx = Math.max(vis.indexOf(page), 0);
  const prev = vis[(idx - 1 + vis.length) % vis.length];
  const next = vis[(idx + 1) % vis.length];
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`help:go:${ownerId}:${prev}`).setEmoji("◀️").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("help:noop").setLabel(pageLabel(page, ownerId).join(" / ")).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(`help:go:${ownerId}:${next}`).setEmoji("▶️").setStyle(ButtonStyle.Secondary),
  );
  return { files: [file], components: [new ActionRowBuilder().addComponents(menu), row2] };
}

// ---------------------------------------------------------------------
//  Client
// ---------------------------------------------------------------------
const client = new Client({
  failIfNotExists: false,
  intents: [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
});

// ---------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------
const usage = (m, p, u) => m.reply({
  content: `\`${p}${u}\`\n${CMD_DESC[u.split(" ")[0]] || ""}`.trim(),
  allowedMentions: { parse: [], repliedUser: false },
}).catch(() => {});

const idOf = (s) => { const x = /^(?:<(?:@!?|@&|#)(\d{15,25})>|(\d{15,25}))$/.exec(String(s || "").trim()); return x ? x[1] || x[2] : ""; };
async function getMember(m, arg, {strict=false} = {}) {
  const id = idOf(arg);
  if (id) return m.guild.members.fetch(id).catch(() => null);
  const q = String(arg || "").replace(/^@/, "").trim();
  if (!q) return null;
  const limit = 10;
  const found = await m.guild.members.search({ query: q, limit }).catch(() => null);
  if (!found?.size) return null;
  const matches = [...found.values()].filter(member =>
    [member.user?.username, member.displayName, member.user?.globalName, member.user?.tag]
      .some(name => name?.toLowerCase() === q.toLowerCase()));
  if (matches.length === 1 && found.size < limit) return matches[0];
  return !strict && !matches.length && found.size === 1 ? found.first() : null;
}
async function getUser(m, arg, options) {
  const id = idOf(arg);
  if (id) return client.users.fetch(id).catch(() => null);
  return (await getMember(m, arg, options))?.user ?? null;
}
function checkChannel(m, ch, need = ["ViewChannel", "SendMessages"]) {
  if (!ch) return "couldn't find that channel";
  if (typeof ch.isTextBased === "function" && !ch.isTextBased()) return "that's not a text channel";
  const me = m.guild.members.me, perms = me && ch.permissionsFor?.(me);
  if (perms && !perms.has(need)) return `i can't post in ${ch} — give me **${need.filter((x) => !perms.has(x)).map((x) => x.replace(/([a-z])([A-Z])/g, "$1 $2")).join(", ")}** there`;
  return null;
}
const typing = (m) => Promise.resolve(m.channel.sendTyping?.()).catch(() => {});
const getChannel = (m, arg) => {
  const id = idOf(arg);
  if (id) return m.guild.channels.cache.get(id) ?? null;
  const t = String(arg || "");
  if (t.startsWith("#") && t.length > 1) return m.guild.channels.cache.find((c) => c.name?.toLowerCase() === t.slice(1).toLowerCase()) ?? null;
  return null;
};
function getRole(m, arg) {
  const id = idOf(arg);
  if (id) return m.guild.roles.cache.get(id) ?? null;
  const q = String(arg || "").replace(/^@/, "").trim().toLowerCase();
  return q ? m.guild.roles.cache.find((r) => r.name.toLowerCase() === q) ?? null : null;
}

function dur(s, defUnit = "s") {
  const m = /^(\d+)(s|m|h|d)?$/i.exec(s || "");
  if (!m) return null;
  const u = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || defUnit).toLowerCase()];
  return parseInt(m[1], 10) * u * 1000;
}
const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  if (s % 86400 === 0) return `${s / 86400}d`;
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
};

const ownerOverrides=new WeakSet();
function noteOwnerOverride(m,command) {
  if (ownerOverrides.has(m)) return;
  ownerOverrides.add(m);
  console.info("[owner bypass]",command,m.guild?.id ?? "dm",m.author.id);
}
function canAct(m, target) {
  if (target.id === client.user?.id) return "i can't moderate myself";
  if (target.id === m.author.id) return "you can't do that to yourself";
  if (target.id === m.guild.ownerId) return "you can't moderate the server owner.";
  if(m.author.id===m.guild.ownerId)return null;
  const owner=isBotOwner(m.author.id);
  const immune=G(m.guild.id).immuneRoles.some(r=>target.roles.cache.has(r));
  const position=m.member?.roles?.highest?.position;
  const hierarchy=position==null || target.roles.highest.position>=position;
  if(owner){
    if(immune || hierarchy)noteOwnerOverride(m,cmdOf(m));
    return null;
  }
  if(immune)return "that member has an immune role";
  if(hierarchy)return "that member's role is equal to or higher than yours";
  return null;
}

async function record(m, type, user, reason, dur) {
  const g = G(m.guild.id);
  const id = ++g.caseSeq;
  g.cases.push({ id, type, userId: user.id, modId: m.author.id, reason: ownerOverrides.has(m) ? reason+" (owner override)" : reason, at: Date.now(), ...(dur ? { dur } : {}) });
  save();
  if (g.modlog) {
    const ch = m.guild.channels.cache.get(g.modlog);
    ch?.send({ content: [
      `**Case #${id} · ${type}**`, `Member: <@${user.id}> (${user.id})`,
      `Moderator: <@${m.author.id}>`, `Reason: ${dur ? `${dur} — ` : ""}${reason.slice(0, 1500)}`,
    ].join("\n"), flags: 4, allowedMentions: { parse: [] } }).catch(() => {});
  }
  return id;
}
async function dmUser(m, user, verb, reason) {
  if (!G(m.guild.id).dmOnAction || typeof user.send !== "function") return;
  await user.send({ content: `You were **${verb}** in **${m.guild.name}**.\nReason: ${reason}`.slice(0, 2000),
    flags: 4, allowedMentions: { parse: [] } });
}
async function dmWarning(m, user, id, reason, count) {
  if (!G(m.guild.id).dmOnAction || typeof user.send !== "function") return;
  const server = m.guild.name;
  const warningCount = `${count} warning${count === 1 ? "" : "s"} on this server`;
  try {
    const banner = await renderCard({
      eyebrow: "XX • Moderation", title: "Formal warning", subtitle: server,
      badge: `CASE #${id}`, tone: "bad", blocks: [
        { label: "Reason", value: reason, maxLines: 32 },
        { label: "Issued by", value: m.author.username },
        { text: "Questions? Contact the server's moderation team." },
      ],
      footL: warningCount, footR: server,
    });
    return await user.send({ files: [new AttachmentBuilder(banner, { name: "warning.png" })], allowedMentions: { parse: [] } });
  } catch (e) {
    if (e.code === 50007) return;
    await user.send({ content: `**Formal warning · ${server}**\nCase #${id} · ${warningCount}\nReason: ${reason}`.slice(0, 2000),
      flags: 4, allowedMentions: { parse: [] } }).catch(() => {});
  }
}
function reasonOf(m, args, from) {
  const r = args.slice(from).join(" ").trim();
  if (!r && G(m.guild.id).requireReason) return null;
  return r || "no reason provided";
}

// snipes (memory only)
const stickyTimers = new Map();
const stickySending = new Set();
const snipes = { del: new Map(), edit: new Map(), react: new Map() };
const pushSnipe = (map, ch, v) => {
  const a = map.get(ch) || [];
  a.unshift(v);
  map.set(ch, a.slice(0, 10));
};

// leveling math
const {MAX_LEVEL,need,cumulative,levelOf,xpOf,xpCooldown,xpTotal,xpWait}=require("./features/leveling/levelling");
const {policy,assess,assessActivity,configure,channelChain}=require("./features/leveling/levelling");
const {progression,parseCurve}=require("./features/leveling/level-progression");
const {desiredChanges,nextRetry}=require("./features/leveling/reward-reconcile");
const privilegedRole=role=>[P.Administrator,P.ManageGuild,P.ManageRoles,P.ManageChannels,P.ManageWebhooks,P.BanMembers,P.KickMembers,P.ModerateMembers].some(p=>role?.permissions?.has(p));
async function applyRewards(member, g, level, remove = false, above = 0) {
  const entries = Object.entries(g.levelRewards);
  if (!entries.length) return { added: [], failed: false };
  if (!member) return { added: [], failed: true };
  const added = [];
  let failed = false;
  for (const {id:roleId,add} of desiredChanges(g.levelRewards,level,member.roles.cache,{replace:g.rewardMode==="replace",remove,above})) {
    try {
      const role=member.guild?.roles.cache.get(roleId);
      if (privilegedRole(role) || role?.managed || role?.editable===false || roleId===member.guild?.id) throw Object.assign(new Error(),{code:"ROLE_UNMANAGEABLE"});
      if(add){await member.roles.add(roleId);added.push(roleId);}
      else if(!failed) await member.roles.remove(roleId);
    } catch (e) {
      failed = true;
      console.error("[level reward]", roleId, e.code || e.name);
    }
  }
  return { added, failed };
}

async function reconcileManualRewards(member, g, xp, level) {
  const id=member.id, gid=member.guild.id;
  if (xp.syncedRewardLevel > level) xp.syncedRewardLevel = level;
  const levelTotal=xp.total;
  const { failed } = await applyRewards(member, g, level, true);
  await withXpGuild(gid,async()=>{
    const current=g.xp[id];
    if(!current)return;
    if(failed) current.rewardRetry="reconcile";
    else if(current===xp && xp.total===levelTotal) delete xp.rewardRetry;
    else return;
    save();
    await durable();
  });
  return failed;
}

function levelAnnouncement(g, m, level, total, previous = level - 1) {
  const {need,cumulative}=progression(g);
  const username=m.author.username;
  const mention=`<@${m.author.id}>`;
  const values = { user: mention, username, level, xp: total, server: m.guild.name,
    "user.mention":mention, "user.username":username, "user.name":username, "user.id":m.author.id,
    "user.level":level, "user.previous_level":previous, "level.previous":previous, "user.next_level":level+1,
    "server.name":m.guild.name,
    "user.xp":Math.min(need(level)-1,Math.max(0,total-cumulative(level))),
    "user.required_xp":need(level) };
  const template = typeof g.levelMessage === "string" && g.levelMessage.trim() ? g.levelMessage : DEFAULTS().levelMessage;
  return template.replace(/\{([a-z._]+)\}/gi, (token,key) => Object.hasOwn(values,key.toLowerCase()) ? values[key.toLowerCase()] : token);
}
// leaderboard / rank order: only members still in the server with xp
const rosterRequests = new WeakMap();
async function rankingOf(guild, strict = false) {
  let cache = guild.members.cache;
  const all = Object.entries(G(guild.id).xp).flatMap(([id, u]) => {
    const total = xpTotal(u?.total);
    return total > 0 ? [[id, { ...u, total }]] : [];
  }).sort((x, y) => y[1].total - x[1].total || x[0].localeCompare(y[0]));
  if (all.length && guild.memberCount && (cache?.size ?? 0) < guild.memberCount && all.some(([id]) => !cache?.has(id))) {
    let pending = rosterRequests.get(guild);
    if (!pending) {
      pending = guild.members.fetch().catch(() => null).finally(() => rosterRequests.delete(guild));
      rosterRequests.set(guild, pending);
    }
    const fetched = await pending;
    if (fetched) cache = fetched;
    if (strict && (!fetched || fetched.size < guild.memberCount) && all.some(([id]) => !cache?.has(id))) return null;
  }
  return cache && cache.size ? all.filter(([id]) => cache.has(id)) : all;
}

// anti-minor
const SMALLCAPS = { "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i", "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z" };

function minorNorm(text) {
  return String(text).normalize("NFKC").replace(/(\d)[\uFE0E\uFE0F]?\u20E3/g, "$1").replace(/[\uFE0E\uFE0F]/g, "")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .replace(/[\u2010-\u2015\u2212\uFE63\uFF0D]/g, "-")
    .replace(/[ᴀ-ᴢʙʜɪʟɴʀʏꜰꜱ]/g, (c) => SMALLCAPS[c] || c)
    .replace(/\u{1F1F2}/gu, "m").replace(/\u{1F1E7}/gu, "b").replace(/\u{1F1EE}/gu, "i")
    .replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>/g, " ").replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").toLowerCase();
}

function minorCheck(text, dbg) {
  text = String(text).replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/^\s*>.*$/gm, " ");
  const t = minorNorm(text).replace(/[’‘]/g, "'");
  // Treat an age claim as evidence; ordinary keywords or symbols alone are not.
  const claim = /\b(?:i'?m|im|i am|iam)\s+(?:still\s+)?(?:an?\s+)?(?:under\s?age|minor)\b(?!\s+(?:in|at|enough|key|league|issue|detail|problem|change|bug|chord|degree|role|character|part)\b)/;
  if (claim.test(t)) { if (dbg) dbg.kind = "keyword"; return "minor keyword"; }
  const nowY = new Date().getFullYear();
  // words right before a number that mean the age is NOT about the speaker
  const NOT_SELF = /\b(?:my|his|her|their|our|your|ur|he|she|they|he's|she's|hes|shes|friend|sister|brother|bro|sis|son|daughter|kid|cousin|girlfriend|boyfriend|gf|bf|is|was|are|were|its|it's|level|lvl|rank|size|room|page|chapter|season|episode|part|number|no|version|than|over|under|for|at|about|around|since|until|till|after|before|next|every|each|per)\b[^.!?\n]{0,25}$/;
  const BAD_UNIT = /^\s*(?:cm|kg|lbs?|pounds?|inch(?:es)?|ft|feet|mins?|minutes?|hours?|hrs?|days?|weeks?|months?|years?(?!\s*old)|yrs?(?!\s*old)|gb|tb|mb|kb|fps|hz|mph|kmh|km|mm|meters?|metres?|%|am\b|pm\b|st\b|nd\b|rd\b|th\b|k\b|x\b|\$|€|:\d)/;
  const ages = [];
  const add = (n, kind) => { n = +n; if ((n >= 10 || kind === "young") && n <= 99) ages.push({ n, kind }); };
  const ok = (idx) => !/[.:,\/$€£#\d]/.test(t[idx - 1] || "");
  const notSelf = (idx) => NOT_SELF.test(t.slice(0, idx));
  let r;
  const A = /\b(?:i'?m|im|i am|iam|my age is|aged?|age is|age:|i just turned|just turned|turning)\s*:?\s*(\d{1,2})\b(?![.,]\d)/g;
  while ((r = A.exec(t))) {
    const own = /^(?:i'?m|i am|iam|my age|i just)/.test(r[0]);
    const suffix = t.slice(A.lastIndex);
    if ((own || !notSelf(r.index)) && !BAD_UNIT.test(suffix) && !/^\s+(?:degrees?|points?|places?|goals?|screens?|steps?)\b/.test(suffix)) add(r[1], "self");
  }
  const B = /\b(\d{1,2})\s*(?:yo|y\/o|y\.o\.?|yrs? old|years? old)\b/g;
  while ((r = B.exec(t))) if (ok(r.index) && !notSelf(r.index)) add(r[1], "intro");
  const C = /\b(\d{1,2})\s*[\/|,.\-]?\s*(?:m|f|male|female|boy|girl|guy|nb|trans)\b(?![a-z'])/g;
  while ((r = C.exec(t))) if (ok(r.index) && !notSelf(r.index) && !/^\s*(?:away|long|tall|high|deep|wide|apart|from|per|\/s)/.test(t.slice(C.lastIndex))) add(r[1], "intro");
  const E = /(?:^\s*|\bi (?:was )?)born(?: in)?\s+((?:19|20)\d\d)\b/g;
  while ((r = E.exec(t))) {
    const upperAge = nowY - +r[1];
    if (upperAge <= 17) add(upperAge, "self");
  }
  // (learned from ,study on ~300 mod decisions) -- profile-style intros that never say "im"/"yo":
  const UNIT = "(?!\\s*(?:cm|kg|lbs?|inch|inches|in\\b|ft|feet|mins?|hours?|hrs?|days?|weeks?|months?|gb|tb|mb|fps|hz|mph|km|mm|%|\\$|€|\"|'|:\\d|st\\b|nd\\b|rd\\b|th\\b|k\\b|x\\b))";
  // "16 mp open" / "13 bottom looking for top" / "17" / "14 dms open": the age is the first thing in the message
  const L = new RegExp("^\\W{0,8}(?:(?:dms?|dm's)\\s+open\\s+)?(?:m\\s?)?(1[0-7])(?!\\d|[.,:/-]\\s*\\d)" + UNIT + "\\s*(?:[mf]\\b|male|female|boy|guy|bttm|btm|bottom|top|vers|verse|femboy|twink|dms?\\b|mp\\b|pm\\b|hmu|lf\\b|looking|lookin|horny|here|black|big|chubby|[|,.!~\\-:]|$)").exec(t);
  if (L) add(L[1], "lead");
  // "18-4 m" = 18 minus 4 = 14 (subtraction trick): only when it ends like an intro (m/f/male...) and the result is 10-17
  const MATH = /(?<![\d.:\/$€£#-])(1[89]|[2-4]\d)\s*[-−–]\s*([1-9])(?!\d)\s*(?:[mf]\b|male|female|boy|guy)/g;
  while ((r = MATH.exec(t))) add(+r[1] - +r[2], "math");
  // single digit ages are minors too ("9 year old man ..."): only the explicit "year old" forms (a bare "9m" is just an OCR-clipped "19m")
  const YG = /(?<![\d.])([5-9])\s*(?:yo|y\/o|y\.o\.?|yrs? old|years? old)\b/g;
  while ((r = YG.exec(t))) if (!notSelf(r.index)) add(r[1], "young");
  // "m17" / "M 16" (gender letter BEFORE the age; only m: "f13" is a game)
  const M2 = new RegExp("(?<![a-z0-9'])m\\s?(1[0-7])(?!\\d)" + UNIT, "g");
  while ((r = M2.exec(t))) if (!notSelf(r.index)) add(r[1], "intro");
  // "71🔄" / "61 reversed" / "41 flipped": age written backwards, only when a reverse/flip marker sits next to it
  const RV = /(?<![\d.:\/$€£#])([1-9]\d)(?![\d.])(?:[ \t]*(?:[mf]\b[ \t]*)?)(?=reverse(?:d)?\b|flipped\b|backwards?\b|🔁|🔂|🔄|🔃)/g;
  while ((r = RV.exec(t))) {
    const back = Number(r[1][1] + r[1][0]);
    if (back >= 10 && back <= 17 && !notSelf(r.index)) add(back, "reversed");
  }
  // ---- coded / obfuscated age formats (curated from mod logs: 1 3M, b-13, !7, 10+3, 3teen, si❌teen, 🇲1️⃣3️⃣, -18 ...) ----
  const NOCPU = !/\b(?:intel|cpu|ryzen|core|gen|processor|laptop|ram|gpu|pc|iphone|ipad|nvidia|amd)\b/.test(t);   // "i5/i7" chips
  const ONE = "[i!|l1]";                                            // the "1" of 13-17 written as 1 / i / ! / | / l
  const OBF1 = "(?:[i!|l]\\s?-?\\s?|1(?:\\s-?\\s?|-\\s?))";           // obfuscated "1": i3  !7  1 3  1-3  (a plain "13" is handled elsewhere)
  const GATE = "(?![.,:/]\\s*\\d)(?=\\s*(?:[mf]\\b|male|female|boy|girl|guy|bttm|btm|bottom|top|vers|verse|femboy|twink|dms?\\b|md\\b|bi\\b|lf\\b|looking|lookin|open|hmu|horny|here|and\\b|&|\\+|[|,.!~\\-:)\\]\\/]|$))";
  const NEG = /(?:\b(?:no|not|nor|dont|don't|do not|never|without|ban|if|anyone|anybody|everyone|people|ppl|users?|kids?|those|who|you|u|ur|youre|you're|your)\b)[^.!?\n]{0,25}$/;
  const AWAY = /^\s*(?:away|long|tall|high|deep|wide|apart|from|per)/;
  // raw emoji "🇲7️⃣" / "Ⓜ️5": the leading 1 is dropped
  const rawM = /[\u{1F1F2}\u24C2]\uFE0F?\s?([3-7])(?:\uFE0F?\u20E3)?(?!\d)/u.exec(String(text));
  if (rawM) add(10 + +rawM[1], "coded");
  // lead position, 1 written oddly: "1 4 m" / "i5 bottom" / "!7" / "mi 3" / "m i 3"
  const LC = new RegExp("^\\W{0,8}(?:m\\s?)?" + ONE + "\\s?([3-7])(?!\\d)" + UNIT + GATE).exec(t);
  if (LC && NOCPU) add(10 + +LC[1], "coded");
  // obfuscated 1 + gender/role letter: "1 3M" "1-4b" "I 3M" "i5m"
  const OB = new RegExp("(?<![\\d.:\\/$€£#a-z])" + OBF1 + "([3-7])\\s?-?\\s?(?:m|b|f|dm|md|top|bottom|btm|bttm)(?![a-z0-9'])" + UNIT, "g");
  while ((r = OB.exec(t))) if (NOCPU && !notSelf(r.index) && !AWAY.test(t.slice(OB.lastIndex))) add(10 + +r[1], "coded");
  // role/gender letter BEFORE the age: "b-13" "bottom14" "dm15" "top17" "md16" "b1-5" "m-16" "m1-4" "M1 3" "MI 3"
  const PF = new RegExp("(?<![a-z0-9'])(?:(?:b|bottom|btm|bttm|top|dm|md)-?|m\\s?-?\\s?)(?:(1[3-7])|" + OBF1 + "([3-7]))(?!\\d)" + UNIT, "g");
  while ((r = PF.exec(t))) if (NOCPU && !notSelf(r.index)) add(r[1] ? +r[1] : 10 + +r[2], "coded");
  // role letter AFTER the age: "13b" "14bottom" "15dm" "16md" "17top" "13-b"  (spaced "15 top" only when it ends like an intro)
  const RL = "(?:b|bottom|btm|bttm|top|dm|dms|md|vers)";
  const SF = new RegExp("(?<![\\d.:\\/$€£#a-z])(1[3-7])(?:-?" + RL + "(?![a-z0-9'])|\\s" + RL + "(?![a-z0-9'])" + GATE + ")" + UNIT, "g");
  while ((r = SF.exec(t))) if (!notSelf(r.index)) add(r[1], "coded");
  // age range "13-16" (only when it ends like an intro)
  const RG = new RegExp("(?<![\\d.:\\/$€£#-])(1[3-7])\\s?-\\s?(1[3-8])(?!\\d)" + UNIT + GATE, "g");
  while ((r = RG.exec(t))) if (+r[2] > +r[1] && !notSelf(r.index)) add(r[1], "coded");
  // "10+3" .. "10+7" = 13..17 (not "10+3=13")
  const PL = new RegExp("(?<![\\d.:\\/$€£#+-])10\\s?\\+\\s?([3-7])(?![\\d.]|\\s*[=x*/])" + UNIT + GATE, "g");
  while ((r = PL.exec(t))) if (!notSelf(r.index)) add(10 + +r[1], "coded");
  // "under 18" shorthands: "-18" "-m18" "-18m" / "18-" "18-lower" / "below 18" (not said about others: "no below 18")
  const UN1 = new RegExp("(?<![\\w.:\\/$€£#-])-\\s?m?\\s?18(?![\\d+°])" + UNIT + GATE, "g");
  while ((r = UN1.exec(t))) if (!notSelf(r.index)) add(17, "coded");
  const UN2 = /(?<![\w.:\/$€£#-])18\s?-(?=\s*(?:lower|below|under|minus|[mf]\b|male|female|boy|guy|dms?\b|looking|here|$|[|,.!~:]))/g;
  while ((r = UN2.exec(t))) if (!notSelf(r.index)) add(17, "coded");
  const UN3 = new RegExp("\\bbelow\\s?18(?![\\d+])" + UNIT, "g");
  while ((r = UN3.exec(t))) if (!NEG.test(t.slice(0, r.index))) add(17, "coded");
  // "1M3" .. "1M7" (M written between the digits)
  const IM = new RegExp("(?<![\\d.:\\/$€£#a-z])1\\s?m\\s?([3-7])(?!\\d)" + UNIT + GATE, "g");
  while ((r = IM.exec(t))) if (!notSelf(r.index)) add(10 + +r[1], "coded");
  // "3teen" "4teen" .. "7teen" and "si❌teen"/"si✖teen"/"si×teen" (never real words)
  const TN = /(?<![a-z0-9])([3-7])teen(?![a-z])|(?<![a-z])si[❌✖✕×]teen(?![a-z])/g;
  while ((r = TN.exec(t))) add(r[1] ? 10 + +r[1] : 16, "coded");
  // spelled-out ages (also l33t): only when it's about the speaker ("im sixteen" / "sixteen yo" / "sixteen m" / just "sixteen")
  const WD = /(?<![a-z])(th[i1]rt[e3]{2}n|fou?rt[e3]{2}n|f[i1]ft[e3]{2}n|s[i1]xt[e3]{2}n|sev[e3]nt[e3]{2}n)(?![a-z0-9])/g;
  const WDN = { th: 13, fo: 14, fi: 15, si: 16, s1: 16, se: 17 };
  while ((r = WD.exec(t))) {
    const rest = t.slice(WD.lastIndex), pre = t.slice(0, r.index);
    const self = /\b(?:i'?m|im|i am|iam|am|aged?|age is|turned|turning|just turned)\s*(?:a\s)?$/.test(pre.slice(-16));
    const yo = /^\s*(?:yo\b|y\/o|y\.o|yrs? old|years? old|year-old)/.test(rest);
    const lead = /^\W*$/.test(pre) && /^\s*(?:$|[|,.!~\-:]|(?:m|f|male|female|boy|guy)\b)/.test(rest);
    if (self || yo || lead) add(WDN[r[1].slice(0, 2)], "coded");
  }
  const minors = ages.filter((x) => x.n <= 17);
  if (!minors.length) return null;
  const adultSelf = ages.some((x) => x.n >= 18 && x.kind === "self") || /\b(?:1[89]|[2-9]\d)\s*\+/.test(t);
  // "im 15 jk im 25" -> clean, but "15 m (looks 25)" -> still flagged
  if (adultSelf && /\b(?:jk|just kidding|typo|correction|i meant)\b/.test(t) && minors.every((x) => x.kind === "self")) return null;
  if (dbg) dbg.kind = minors[0].kind;
  return `age ${minors[0].n}`;
}

// ---------------------------------------------------------------------
//  Commands
// ---------------------------------------------------------------------
const cmds = new Map();
const def = (names, perm, fn) => { for (const n of [].concat(names)) cmds.set(n, { perm, fn, name: [].concat(names)[0] }); };
registerMusic(client, { def, card, err, usage, isBotOwner });

function commandCard(m, p, cat, row) {
  const [name, args, desc] = row;
  const c = cmds.get(name);
  const aliases = [...cmds.entries()].filter(([n, x]) => x.name === name && n !== name).map(([n]) => p + n);
  const key = c?.perm ? Object.keys(P).find((k) => P[k] === c.perm) : null;
  return card(m, { eyebrow: `${cat} • command`, title: p + name, subtitle: desc, footL: "<> required · [] optional", blocks: [
    { usage: { cmd: p + name, args: args || "" } },
    { label: "Aliases", value: aliases.join(" ") || "none" },
    { label: "Permissions", value: key ? key.replace(/([a-z])([A-Z])/g, "$1 $2") : "none" },
  ] });
}

// ---- help
async function ownerHelp(m, prefix) {
  if (!isBotOwner(m.author.id)) {
    return say(m, "Owner access is not active for your account. Check the deployed service's BOT_OWNER_ID setting.");
  }
  const payload = { content: [
    "Owner access is active.",
    `• \`${prefix}booster\` — configure and manage booster perks.`,
    `• \`${prefix}antiminor\` — configure Safety and test detection.`,
    `• \`${prefix}study\` — review previous Safety logs.`,
    `• \`${prefix}db export\` — receive a complete backup in DM.`,
    `• \`${prefix}db inspect\` — inspect the live database or an attached backup.`,
    `• \`${prefix}db read\` — replace bot data from a backup attached in DM.`,
  ].join("\n"), allowedMentions: { parse: [], repliedUser: false } };
  if (!m.guild) return say(m, payload.content);
  try { await m.author.send(payload); }
  catch { return say(m, `Open a DM with the bot and run \`${prefix}help owner\` there.`); }
  return say(m, "Owner commands sent by DM.");
}

def("help", null, async (m, a, p) => {
  const q = (a[0] || "").toLowerCase().replace(p, "");
  if (q === "owner") return ownerHelp(m, p);
  const vis = pagesFor(m.author.id);
  const numbered = /^\d+$/.test(q) ? vis[Number(q) - 1] : undefined;
  if (q && numbered == null) {
    const cat = catsFor(m.author.id).find((c) => c.toLowerCase() === q);
    if (cat) return m.reply({ ...helpMessage(firstPageOf(cat), m.author.id, p), allowedMentions: { repliedUser: false } });
    const canon = cmds.get(q)?.name || q;
    for (const pg of Object.values(PAGES)) {
      if (HIDDEN_CATS.has(pg.cat) && !isBotOwner(m.author.id)) continue;
      const row = pg.rows.find((r) => r[0] === canon);
      if (row) return commandCard(m, p, pg.cat, row);
    }
  }
  const page = numbered ?? GENERAL_PAGE;
  await m.reply({ ...helpMessage(page, m.author.id, p), allowedMentions: { repliedUser: false } });
});

// ---- moderation
const BAN_MESSAGE_LOOKBACK_SECONDS = 7 * 24 * 60 * 60;
def("ban", P.BanMembers, async (m, a, p) => {
  if (!a[0]) return usage(m, p, "ban <@user|id> [reason]");
  const user = await getUser(m, a[0], {strict:true});
  if (!user) return err(m, "use a user mention, id, or an exact unambiguous name");
  if (user.id === client.user?.id) return err(m,"i can't moderate myself");
  const reason = reasonOf(m, a, 1);
  if (!reason) return err(m, "a reason is required");
  let mem;
  try {mem=await m.guild.members.fetch({user:user.id,force:true});}
  catch(error){if(Number(error.code)!==10007)return err(m,"couldn't verify the target member; no ban was issued");}
  if (mem) { const e = canAct(m, mem); if (e) return err(m, e); if (!mem.bannable) return err(m, "i can't ban that member"); }
  const done = await m.guild.members.ban(user.id, {
    reason: `${m.author.username}: ${reason}`, deleteMessageSeconds: BAN_MESSAGE_LOOKBACK_SECONDS,
  }).catch(() => null);
  if (!done) return err(m, "failed to ban — check my role hierarchy");
  void dmUser(m, user, "banned", reason).catch(e=>console.error("[moderation DM]",e.code||e.name));
  const id = await record(m, "ban", user, reason);
  (await caseReply(m, id, "ban", user, reason, { mem })) || ok(m, `banned **${user.username}** | ${reason} (case #${id})`);
});

def("unban", P.BanMembers, async (m, a, p) => {
  const id = idOf(a[0]);
  if (!id) return usage(m, p, "unban <id> [reason]");
  const reason = reasonOf(m, a, 1);
  if (!reason) return err(m, "a reason is required");
  const done = await m.guild.bans.remove(id, reason).catch(() => null);
  if (!done) return err(m, "that user isn't banned");
  const user = await client.users.fetch(id).catch(() => ({ id, username: id, toString: () => id }));
  const uid = await record(m, "unban", user, reason);
  (await caseReply(m, uid, "unban", user, reason)) || ok(m, `unbanned **${user.username}**`);
});

def("kick", P.KickMembers, async (m, a, p) => {
  const mem = await getMember(m, a[0], {strict:true});
  if (!mem) return usage(m, p, "kick <@user> [reason]");
  const e = canAct(m, mem); if (e) return err(m, e);
  const reason = reasonOf(m, a, 1);
  if (!reason) return err(m, "a reason is required");
  const done = await mem.kick(`${m.author.username}: ${reason}`).catch(() => null);
  if (!done) return err(m, "failed to kick — check my role hierarchy");
  void dmUser(m, mem.user, "kicked", reason).catch(e=>console.error("[moderation DM]",e.code||e.name));
  const id = await record(m, "kick", mem.user, reason);
  (await caseReply(m, id, "kick", mem.user, reason, { mem })) || ok(m, `kicked **${mem.user.username}** | ${reason} (case #${id})`);
});

def("timeout", P.ModerateMembers, async (m, a, p) => {
  const mem = await getMember(m, a[0], {strict:true});
  const ms = dur(a[1], "m");
  if (!mem || !ms) return usage(m, p, "timeout <@user> <duration> [reason]");
  if (ms > 28 * 86400000) return err(m, "max timeout is 28d");
  const e = canAct(m, mem); if (e) return err(m, e);
  const reason = reasonOf(m, a, 2);
  if (!reason) return err(m, "a reason is required");
  const done = await mem.timeout(ms, `${m.author.username}: ${reason}`).catch(() => null);
  if (!done) return err(m, "failed to timeout — check my role hierarchy");
  void dmUser(m, mem.user, `timed out for ${fmtDur(ms)}`, reason).catch(e=>console.error("[moderation DM]",e.code||e.name));
  const id = await record(m, "timeout", mem.user, reason, fmtDur(ms));
  (await caseReply(m, id, "timeout", mem.user, reason, { mem, dur: fmtDur(ms) })) || ok(m, `timed out **${mem.user.username}** for **${fmtDur(ms)}** | ${reason} (case #${id})`);
});

def("untimeout", P.ModerateMembers, async (m, a, p) => {
  const mem = await getMember(m, a[0], {strict:true});
  if (!mem) return usage(m, p, "untimeout <@user> [reason]");
  if (!mem.isCommunicationDisabled()) return err(m, `**${mem.user.username}** isn't timed out`);
  const reason = reasonOf(m, a, 1);
  if (!reason) return err(m, "a reason is required");
  const blocked = canAct(m, mem); if (blocked) return err(m, blocked);
  const done = await mem.timeout(null, reason).catch(() => null);
  if (!done) return err(m, "failed to remove the timeout — check my role hierarchy");
  const uid = await record(m, "untimeout", mem.user, reason);
  (await caseReply(m, uid, "untimeout", mem.user, reason, { mem })) || ok(m, `removed timeout from **${mem.user.username}**`);
});

def("warn", P.ModerateMembers, async (m, a, p) => {
  if (!a[0]) return usage(m, p, "warn <@user> [reason]");
  const mem = await getMember(m, a[0], {strict:true});
  if (!mem) return err(m, "use a member mention, id, or an exact unambiguous name");
  const e = canAct(m, mem); if (e) return err(m, e);
  const reason = reasonOf(m, a, 1);
  if (!reason) return err(m, "a reason is required");
  const id = await record(m, "warn", mem.user, reason);
  const n = G(m.guild.id).cases.filter((c) => c.type === "warn" && c.userId === mem.id).length;
  void dmWarning(m, mem.user, id, reason, n).catch((e) => console.error("[warning DM]", e.code || e.name));
  return (await caseReply(m, id, "warn", mem.user, reason, { mem })) || ok(m, `warned **${mem.user.username}** (${n} total) | ${reason} (case #${id})`);
});

def("warnings", null, async (m, a, p) => {
  const staff=hasMemberPermission(m,P.ModerateMembers);
  const user = a[0] ? await getUser(m, a[0], {strict:true}) : staff ? null : m.author;
  if (a[0] && !user) return err(m, "couldn't find that user");
  if (!staff && user.id !== m.author.id) return err(m,"you can only view your own warnings");
  const list = G(m.guild.id).cases.filter((c) => c.type === "warn" && (!user || c.userId === user.id)).sort((x, y) => y.id - x.id);
  if (!list.length) return say(m, user ? `**${user.username}** has no warnings` : "no warnings in this server");
  return say(m, await caseText(m, list, user ? `⚠️ warnings for **${user.username}**: ${list.length} total\n` : `⚠️ all warnings: ${list.length} total\n`, false));
});

def("cases", P.ModerateMembers, async (m, a, p) => {
  const user = a[0] ? await getUser(m, a[0]) : null;
  if (a[0] && !user) return err(m, "couldn't find that user");
  const list = G(m.guild.id).cases.filter((c) => !user || c.userId === user.id).sort((x, y) => y.id - x.id);
  if (!list.length) return say(m, "no cases found");
  return say(m, await caseText(m, list, user ? `🗂️ cases for **${user.username}**: ${list.length} total\n` : `🗂️ all cases: ${list.length} total\n`, true));
});

const caseIdOf = (s) => /^#?[1-9]\d*$/.test(s || "") && Number.isSafeInteger(Number(s.replace(/^#/, ""))) ? Number(s.replace(/^#/, "")) : null;
def("case", P.ModerateMembers, async (m, a, p) => {
  const id = caseIdOf(a[0]);
  if (!id) return usage(m, p, "case <id>");
  const c = G(m.guild.id).cases.find((row) => row.id === id);
  if (!c) return err(m, "case not found");
  const { dur, reason } = splitCase(c);
  const [user, mod] = await Promise.all([userName(m, c.userId), userName(m, c.modId)]);
  return card(m, { eyebrow: "XX • Moderation", title: `Case #${id}`, subtitle: [c.type, dur].filter(Boolean).join(" · "),
    blocks: [{ label: "Member", value: `${user} (${c.userId})` }, { label: "Moderator", value: mod },
      { label: "Reason", value: reason || "no reason provided" }], footL: new Date(c.at).toUTCString(), footR: m.guild.name });
});
def("delwarn", P.ManageGuild, async (m, a, p) => {
  const id = caseIdOf(a[0]);
  if (!id) return usage(m, p, "delwarn <id>");
  const g = G(m.guild.id), index = g.cases.findIndex((c) => c.id === id);
  if (index < 0) return err(m, "case not found");
  const [removed] = g.cases.splice(index, 1);
  save();
  return ok(m, `removed ${removed.type} case #${id}`);
});
def("clearwarns", P.ManageGuild, async (m, a, p) => {
  if (!a[0]) return usage(m, p, "clearwarns <@user>");
  const user = await getUser(m, a[0], {strict:true});
  if (!user) return err(m, "use a user mention, id, or an exact unambiguous name");
  const g = G(m.guild.id), kept = g.cases.filter((c) => c.type !== "warn" || c.userId !== user.id);
  const n = g.cases.length - kept.length;
  if (!n) return info(m, `${user.username} has no warnings`);
  g.cases = kept; save();
  return ok(m, `removed ${n} warning${n === 1 ? "" : "s"} for ${user.username}`);
});

// plain-text case list shared by history / cases / warnings (newest first, trimmed to Discord's 2000 chars)
async function caseText(m, list, head, withType) {
  const names = {};
  await Promise.all([...new Set(list.slice(0, 90).map((c) => c.modId))].map(async (id) => {
    names[id] = m.guild.members.cache.get(id)?.user.username ?? await userName(m, id);
  }));
  const esc = (t) => String(t).replace(/\n+/g, " ").slice(0, 150);
  let out = head, shown = 0;
  for (const c of list.slice(0, 90)) {
    const { dur, reason } = splitCase(c);
    const hasReason = reason && reason !== "no reason provided";
    const lead = withType ? ` **${c.type}**${dur ? ` \`${dur}\`` : ""} ·` : "";
    const line = `\n\`#${c.id}\`${lead} <@${c.userId}>${hasReason ? `: ${esc(reason)}` : ""} · by ${names[c.modId]} · <t:${Math.floor(c.at / 1000)}:R>`;
    if (out.length + line.length > 1900) break;
    out += line; shown++;
  }
  if (shown < list.length) out += `\n… and ${list.length - shown} more`;
  return out;
}
// ,history <@user|id> -> every case of a member
def(["history", "hist"], P.ModerateMembers, async (m, a, p) => {
  if (!a[0]) return usage(m, p, "history <@user|id>");
  const user = await getUser(m, a[0]);
  if (!user) return err(m, "couldn't find that user");
  const list = G(m.guild.id).cases.filter((c) => c.userId === user.id).sort((x, y) => y.id - x.id);
  if (!list.length) return say(m, `no cases for **${user.username}**`);
  return say(m, await caseText(m, list, `🗂️ cases for **${user.username}**: ${list.length} total\n`, true));
});

// ---- ,modstats read  — import the moderator leaderboard of ANOTHER bot into this bot's DB
//  reply to the other bot's modstats message (or pass a message link / id; with no argument the newest bot message with an embed/image is used)
//  embeds are parsed as text, image cards are OCR'd. Counts are stored per moderator in guild.modImport (overwrites a previous import of the same mod,
//  so re-reading the same message never double counts) and are merged into ,modstats.
const MS_KIND_A = new RegExp(`\\b(${MS_KINDS})s?\\b\\s*[:=x×]?\\s*(\\d{1,6})\\b`, "gi");
// name from the other bot's card -> user id (mention / id wins; otherwise a unique exact match, tolerant to OCR mixing up spaces, "_" and "." )
const nz = (s) => String(s || "").toLowerCase().replace(/[\s_.]+/g, "");
const nzc = (s) => nz(s).replace(/[1l|!]/g, "i").replace(/0/g, "o");   // OCR confuses I / l / 1 and O / 0
async function msResolve(m, name, fuzzy) {
  const mid = /^@id_(\d+)$/.exec(name);
  if (mid) return mid[1];
  const cut = /[….]{1,3}$/.test(name), q = name.replace(/[….]+$/, "").trim();
  if (nz(q).length < 2) return null;
  const norm = fuzzy ? nzc : nz;
  const same = (x) => [x.user.username, x.displayName, x.user.globalName, x.user.tag].some((v) => v && (cut ? norm(v).startsWith(norm(q)) : norm(v) === norm(q)));
  const hit = m.guild.members.cache.filter(same);
  if (hit.size === 1) return hit.first().id;
  if (hit.size > 1 || fuzzy) return null;
  const found = await m.guild.members.search({ query: q.split(/[\s_.]+/)[0].slice(0, 32), limit: 20 }).catch(() => null);
  const ok2 = found?.filter(same);
  return ok2?.size === 1 ? ok2.first().id : null;
}
async function leaderboardSource(m, arg, { recent = false, attachments = false } = {}) {
  if (arg) {
    const id = idOf(arg);
    if (id) return m.channel.messages.fetch(id).catch(() => null);
    const link = /^<?https:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)>?$/.exec(arg);
    if (!link || link[1] !== m.guild.id) return null;
    const ch = m.guild.channels.cache.get(link[2]);
    if (!ch?.messages || (!isBotOwner(m.author.id) && !ch.permissionsFor(m.member)?.has([P.ViewChannel, P.ReadMessageHistory]))) return null;
    return ch.messages.fetch(link[3]).catch(() => null);
  }
  if (attachments && msgImages(m, 10).length) return m;
  if (m.reference?.messageId) return m.fetchReference().catch(() => null);
  if (!recent) return null;
  const list = await m.channel.messages.fetch({ limit: 30 }).catch(() => null);
  return list?.find((x) => x.author.bot && x.author.id !== m.client.user.id && (x.embeds.length || msgImages(x).length)) ?? null;
}
// ---- reads a mod-stats CARD image row by row.
//  the card layout is fixed (1920px wide, first row centre y=414, one row every 132px): the name, the breakdown line and the white total
//  of every row are cropped and OCR'd on their own -> no avatar noise and no merged rows (reading the whole image at once was the bug)
const MS_ROW0 = 414, MS_STEP = 132, MS_BASE_W = 1920;
function msKinds(sub) {
  let t = String(sub || "").replace(/[|\\\/]/g, " ");
  t = t.replace(new RegExp(`\\b(${MS_KINDS})s?\\s*[\\]\\|!lI](?![A-Za-z0-9])`, "gi"), "$1 1");   // "WARN]" is a misread "WARN 1"
  const out = {};
  for (const x of t.matchAll(MS_KIND_A)) { const k = x[1].toLowerCase(); out[k] = (out[k] || 0) + Number(x[2]); }
  return out;
}
function msRow(name, sub, total) {
  name = String(name || "").replace(/\s+/g, " ").trim().replace(/^[^\w.@]+/, "").replace(/[^\w.…]+$/, "");
  const types = msKinds(sub), sum = Object.values(types).reduce((x, y) => x + y, 0);
  let n = parseInt(String(total || "").replace(/\D/g, ""), 10) || 0, check = false;
  if (sum && n !== sum) { check = true; if (n < sum) n = sum; else types.other = n - sum; }   // the breakdown is more reliable than a misread total
  if (!n) n = sum;
  if (name.length < 2 || !n) return null;
  return { rank: 0, name, n, types, check };
}
async function readLeaderboardCard(worker, T, url) {
  const img = await loadImage(await discordAttachment(url));
  const s = img.width / MS_BASE_W;
  const rows = Math.max(1, Math.min(15, Math.round((img.height / s - 640) / MS_STEP) + 1));
  const crop = (x, y, w, h, bright) => {
    const cw = Math.round(w * 2), ch = Math.round(h * 2), tmp = createCanvas(cw, ch), tx = tmp.getContext("2d");
    tx.drawImage(img, x * s, y * s, w * s, h * s, 0, 0, cw, ch);
    const id = tx.getImageData(0, 0, cw, ch), px = id.data;
    for (let i = 0; i < px.length; i += 4) {
      const l = px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114;
      const v = bright ? (l > 200 ? 0 : 255) : Math.max(0, Math.min(255, (255 - l) * 1.12));   // bright = only the white total survives
      px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
    }
    tx.putImageData(id, 0, 0);
    const out = createCanvas(cw + 32, ch + 32), ox = out.getContext("2d");
    ox.fillStyle = "#fff"; ox.fillRect(0, 0, out.width, out.height); ox.drawImage(tmp, 16, 16);
    return out.toBuffer("image/png");
  };
  const setP = async (o) => { try { await worker.setParameters(o); } catch {} };
  const ys = Array.from({ length: rows }, (_, i) => MS_ROW0 + MS_STEP * i);
  const recognize = async (buf) => ((await worker.recognize(buf, {}, { text: true })).data.text || "").trim();
  const read = async (fn) => { const out = []; for (const by of ys) out.push(await recognize(fn(by))); return out; };
  await setP({ tessedit_pageseg_mode: String(T.PSM?.SINGLE_LINE ?? 7), tessedit_char_whitelist: "" });
  const names = await read((by) => crop(390, by - 62, 960, 74, false));
  const subs = await read((by) => crop(390, by + 10, 960, 40, false));
  await setP({ tessedit_char_whitelist: "0123456789" });
  const nums = await read((by) => crop(1250, by - 34, 520, 68, true));
  // Single-line segmentation can miss short names in a very wide crop.
  await setP({ tessedit_pageseg_mode: String(T.PSM.SPARSE_TEXT), tessedit_char_whitelist: "" });
  for (let i = 0; i < names.length; i++) {
    if (!names[i] && nums[i]) names[i] = await recognize(crop(385, ys[i] - 55, 750, 62, true));
  }
  await setP({ tessedit_pageseg_mode: String(T.PSM.AUTO), tessedit_char_whitelist: "" });
  return names.map((name, i) => {
    let sig = null;
    try { sig = avSig(img, (318 - 32) * s, (ys[i] - 32) * s, 64 * s, 64 * s); } catch {}
    return { name, sub: subs[i], total: nums[i], sig };
  });
}

async function readModCard(worker, T, url) {
  return (await readLeaderboardCard(worker, T, url)).flatMap(({ name, sub, total, sig }) => {
    const row = msRow(name, sub, total);
    return row ? [{ ...row, sig }] : [];
  });
}
// ---- avatars: the little 16x16 fingerprint of the avatar circle on the card is compared with the avatars of the server's moderators
function avSig(src, sx, sy, sw, sh) {
  const cv = createCanvas(16, 16), cx = cv.getContext("2d");
  cx.fillStyle = "#2b2b2f"; cx.fillRect(0, 0, 16, 16);
  cx.drawImage(src, sx, sy, sw, sh, 0, 0, 16, 16);
  const d = cx.getImageData(0, 0, 16, 16).data, out = [], gr = [];
  for (let i = 0; i < d.length; i += 4) { out.push(d[i], d[i + 1], d[i + 2]); gr.push((d[i] + d[i + 1] + d[i + 2]) / 3); }
  const mean = gr.reduce((x, y) => x + y, 0) / gr.length, sd = Math.sqrt(gr.reduce((x, y) => x + (y - mean) ** 2, 0) / gr.length);
  return sd < 5 ? null : out;   // an empty circle (avatar failed to load on the card) says nothing
}
const sigDiff = (a, b) => { let t = 0; for (let i = 0; i < 768; i++) t += Math.abs(a[i] - b[i]); return t / 768; };
const avCache = new Map();
async function userSig(u) {
  const key = u.id + ":" + (u.avatar || "default");
  if (avCache.has(key)) return avCache.get(key);
  let sig = null;
  try {
    const res = await fetch(u.displayAvatarURL({ extension: "png", size: 128, forceStatic: true }));
    if (res.ok) { const im = await loadImage(Buffer.from(await res.arrayBuffer())); sig = avSig(im, im.width * 0.152, im.height * 0.152, im.width * 0.696, im.height * 0.696); }
  } catch {}
  if (sig) {
    if (avCache.size >= 600) avCache.delete(avCache.keys().next().value);
    avCache.set(key, sig);
  }
  return sig;
}
// rows (with .sig) -> Map(row -> user id) for the rows whose avatar clearly matches ONE moderator
async function msAvatarMatch(m, list, skipIds) {
  const g = G(m.guild.id), ids = new Set();
  for (const mem of m.guild.members.cache.values()) if (!mem.user.bot && (mem.permissions.has(P.ModerateMembers) || mem.permissions.has(P.BanMembers) || mem.permissions.has(P.KickMembers))) ids.add(mem.id);
  for (const c of g.cases) ids.add(c.modId);
  for (const k of Object.keys(g.modImport || {})) if (!k.startsWith("n:")) ids.add(k);
  for (const k of Object.keys(g.modLive || {})) ids.add(k);
  for (const id of skipIds) ids.delete(id);
  const users = [];
  for (const id of [...ids].slice(0, 300)) { const u = m.guild.members.cache.get(id)?.user || (await m.client.users.fetch(id).catch(() => null)); if (u && !u.bot) users.push(u); }
  const cand = [];
  for (let i = 0; i < users.length; i += 8) await Promise.all(users.slice(i, i + 8).map(async (u) => { const sig = await userSig(u); if (sig) cand.push({ id: u.id, sig }); }));
  const res = new Map(), used = {};
  for (const r of list) {
    if (!r.sig) continue;
    const sc = cand.map((c) => ({ id: c.id, d: sigDiff(r.sig, c.sig) })).sort((x, y) => x.d - y.d);
    if (sc[0] && sc[0].d <= 20 && (!sc[1] || sc[1].d - sc[0].d >= 6)) { res.set(r, sc[0].id); used[sc[0].id] = (used[sc[0].id] || 0) + 1; }
  }
  for (const [r, id] of [...res]) if (used[id] > 1) res.delete(r);   // two rows can't be the same person
  return res;
}
// stats saved under a bare name ("n:<name>") are moved to the real user as soon as that user can be identified
function migrateImport(g, fromKey, toId) {
  const sv = g.modImport[fromKey]; if (!sv) return;
  if (!g.modImport[toId] || g.modImport[toId].n < sv.n) g.modImport[toId] = sv;
  delete g.modImport[fromKey]; save();
}
function bindNamedKeys(guild) {
  const g = G(guild.id); let n = 0;
  for (const key of Object.keys(g.modImport || {})) {
    if (!key.startsWith("n:")) continue;
    const q = nz(key.slice(2)); if (q.length < 2 || /[.…]$/.test(key)) continue;
    const hit = guild.members.cache.filter((x) => !x.user.bot && [x.user.username, x.displayName, x.user.globalName].some((v) => v && nz(v) === q));
    if (hit.size === 1) { migrateImport(g, key, hit.first().id); n++; }
  }
  return n;
}
const modImportsInFlight = new Set();
async function modstatsRead(m, a, p) {
  if (!hasMemberPermission(m, P.ManageGuild)) return err(m, "you need **manage server** to import mod stats");
  if (modImportsInFlight.has(m.guild.id)) return info(m, "another mod stats import is in progress");
  modImportsInFlight.add(m.guild.id);
  try { return await runModstatsRead(m, a, p); }
  finally { modImportsInFlight.delete(m.guild.id); }
}
async function runModstatsRead(m, a, p) {
  const g = G(m.guild.id), sub = (a[1] || "").toLowerCase();
  const nameOf = async (id) => (await userName(m, id)) || id;
  if (sub === "clear") {
    if ((a[2] || "").toLowerCase() === "live") {
      const n = Object.keys(g.modLive).length;
      g.modLive = {}; save();
      return ok(m, `reset the live (audit log) counters of **${n}** moderator${n === 1 ? "" : "s"}`);
    }
    if (a[2] && /^n:/i.test(a[2])) {
      const k = "n:" + a.slice(2).join(" ").slice(2);
      if (!g.modImport[k]) return err(m, "no imported stats under that name");
      delete g.modImport[k]; save();
      return ok(m, `removed the imported stats of **${k.slice(2)}**`);
    }
    if (a[2]) {
      const id = idOf(a[2]) || (await getMember(m, a[2]))?.id;
      if (!id || !g.modImport[id]) return err(m, "no imported stats for that moderator");
      delete g.modImport[id]; save();
      return ok(m, `removed the imported stats of **${await nameOf(id)}**`);
    }
    const n = Object.keys(g.modImport).length;
    if (!n) return info(m, "nothing imported yet");
    g.modImport = {}; save();
    return ok(m, `removed the imported stats of **${n}** moderator${n === 1 ? "" : "s"}`);
  }
  if (sub === "link") {   // ,modstats read link <name> <@mod|id>  -> attach stats saved under a bare name to a real user
    const name = a.slice(2, -1).join(" ").replace(/^n:/i, "");
    const id = idOf(a.at(-1)) || (await getMember(m, a.at(-1)))?.id;
    const key = Object.keys(g.modImport).find((k) => k.toLowerCase() === "n:" + name.toLowerCase());
    if (!name || !id) return usage(m, p, "modstats read link <name> <@mod|id>");
    if (!key) return err(m, "no imported stats saved under that name");
    migrateImport(g, key, id);
    return ok(m, `linked **${key.slice(2)}** to **${await nameOf(id)}** — their next actions will add up on the same row`);
  }
  if (sub === "set") {
    const id = idOf(a[2]) || (await getMember(m, a[2]))?.id, n = count(a[3], 1_000_000_000);
    if (!id || n === null || a.length !== 4) return usage(m, p, "modstats read set <@mod|id> <actions>");
    g.modImport[id] = { n, types: {}, at: Date.now(), by: m.author.id, src: "manual" }; save();
    return ok(m, `**${await nameOf(id)}** now has **${n}** imported action${n === 1 ? "" : "s"}`);
  }
  const msg = await leaderboardSource(m, a[1], { recent: true, attachments: true });
  if (!msg) return err(m, `reply to the other bot's modstats message with \`${p}modstats read\` (or give its message link / id)`);
  if (msg.author.id === m.client.user.id) return err(m, "that's my own modstats — reply to the **other** bot's message");
  const wait = await m.reply({ content: "reading the mod stats…", allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
  // button labels ("[button] 1 / 2") are not stats; if the text gives no usable moderator, fall back to OCR of the image card
  const resolveRows = async (list, fuzzy) => {
    const done = [], bad = [];
    for (const r of list) {
      const id = await msResolve(m, r.name, fuzzy);
      if (!id) { bad.push(r); continue; }
      done.push({ id, ...r });
    }
    return { done, bad };
  };
  let rows = parseModStats(msgTexts(msg, false)), worker = null, ocrErr = "", ocrRaw = "";
  if (rows.some((r) => !r.name.startsWith("@id_")) && m.guild.members.cache.size < m.guild.memberCount) {
    await m.guild.members.fetch({ time: 10_000 }).catch(() => {});
  }
  let { done, bad } = await resolveRows(rows);
  let fromOcr = false;
  try {
    const imgs = msgImages(msg, 10);
    if (!done.length && imgs.length) {
      try {
        worker = await makeOcr();
        const T = require("tesseract.js"), cardRows = [];
        for (const u of imgs) { try { cardRows.push(...(await readModCard(worker, T, u))); } catch (e) { console.error("[modstats card]", e.message); } }
        if (cardRows.length) { fromOcr = true; rows = cardRows; ({ done, bad } = await resolveRows(rows)); }
        else {   // not a standard card: old whole-image reading
          const texts = [];
          for (const u of imgs) texts.push(await ocrUrl(worker, u));
          ocrRaw = texts.join(" | ");
          const ocrRows = parseModStats(texts);
          if (ocrRows.length) { fromOcr = true; rows = ocrRows; ({ done, bad } = await resolveRows(rows)); }
        }
      } catch (e) { ocrErr = e.message; console.error("[modstats read]", e.message); }
    }
  } finally { worker?.terminate?.().catch?.(() => {}); }
  if (bad.length) {   // not found by name: look at the avatars, then retry the names tolerantly (OCR confuses I/l/1, O/0)
    if (bad.some((r) => r.sig)) await m.guild.members.fetch().catch(() => {});
    try {
      const hit = bad.some((r) => r.sig) ? await msAvatarMatch(m, bad, new Set(done.map((r) => r.id))) : new Map(), left = [];
      for (const r of bad) { const id = hit.get(r); if (id) done.push({ id, ...r, how: "avatar" }); else left.push(r); }
      bad = left;
    } catch (e) { console.error("[modstats avatar]", e.message); }
    if (fromOcr && bad.length) { const again = await resolveRows(bad, true); done.push(...again.done); bad = again.bad; }
  }
  await wait?.delete().catch(() => {});
  const seen = ocrRaw ? ` — OCR saw: ${clip(ocrRaw, 160)}` : "";
  if (!rows.length) return err(m, ocrErr ? `couldn't read the image: ${ocrErr}` : `couldn't find any moderator stats in that message${seen}`);
  // names that match no member (deleted users, left the server, OCR typos) are still saved, by name, so the card looks like the original
  let byName = bad.filter((r) => /^[\p{L}\p{N}_. …-]{2,60}$/u.test(r.name)).map((r) => ({ ...r, id: "n:" + r.name }));
  bad = bad.filter((r) => !byName.includes(r) && !byName.some((x) => x.name === r.name));
  const unique = new Map(), conflicts = new Set();
  for (const row of [...done, ...byName]) {
    const key = row.id.startsWith("n:") ? row.id.toLowerCase() : row.id;
    const old = unique.get(key);
    if (old && (old.n !== row.n || Object.keys({ ...old.types, ...row.types }).some((k) => old.types[k] !== row.types[k]))) conflicts.add(key);
    else if (!old) unique.set(key, row);
  }
  bad.push(...[...conflicts].map((k) => unique.get(k)));
  done = [...unique].filter(([k]) => !conflicts.has(k)).map(([, r]) => r);
  byName = done.filter((r) => r.id.startsWith("n:"));
  if (!done.length) return err(m, `read ${rows.length} row${rows.length === 1 ? "" : "s"} but couldn't match any name to a member (${rows.slice(0, 5).map((r) => r.name).join(", ")}) — use \`${p}modstats read set <@mod> <actions>\``);
  for (const r of done) {
    const key = r.id.startsWith("n:") ? Object.keys(g.modImport).find((k) => k.toLowerCase() === r.id.toLowerCase()) || r.id : r.id;
    g.modImport[key] = { n: r.n, types: r.types, at: Date.now(), by: m.author.id, src: msg.url };
    if (!r.id.startsWith("n:")) for (const k of Object.keys(g.modImport)) if (k.startsWith("n:") && nz(k.slice(2)) === nz(r.name)) delete g.modImport[k];   // old bare-name copy of the same mod
  }
  save();
  const kinds = (t) => Object.entries(t).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
  let out = `📥 imported mod stats for **${done.length}** moderator${done.length === 1 ? "" : "s"} (**${done.reduce((s, r) => s + r.n, 0)}** actions) from ${msg.author.username}'s message`;
  for (const r of done.slice(0, 12)) out += `\n${r.id.startsWith("n:") ? `**${r.name}**` : `<@${r.id}>`} — **${r.n}**${Object.keys(r.types).length ? ` (${kinds(r.types)})` : ""}`;
  if (done.length > 12) out += `\n… and ${done.length - 12} more`;
  if (bad.length) out += `\n⚠ couldn't match: ${bad.slice(0, 8).map((r) => `${r.name} (${r.n})`).join(", ")} — add them with \`${p}modstats read set <@mod> <actions>\``;
  const byAv = done.filter((r) => r.how === "avatar");
  if (byAv.length) out += `\n🖼️ recognised by avatar: ${byAv.slice(0, 8).map((r) => `${r.name} → <@${r.id}>`).join(", ")}`;
  if (byName.length) out += `\n🔗 no matching member for: ${byName.slice(0, 8).map((r) => r.name).join(", ")} — attach them with \`${p}modstats read link <name> <@mod>\` (they also attach by themselves the first time that user acts)`;
  const chk = rows.filter((r) => r.check).map((r) => r.name);
  if (chk.length) out += `\n🔎 double-check the totals of: ${chk.slice(0, 8).join(", ")} (breakdown and total didn't match)`;
  out += `\nreading again overwrites (never doubles) • other pages: reply to each page • see it with \`${p}modstats\``;
  return say(m, out.slice(0, 1990));
}

async function msPayload(guild, client, page, ownerId, prefix) {
  try { bindNamedKeys(guild); } catch {}
  const PER = 15;
  const by = Object.create(null);
  const gd = G(guild.id), cases = gd.cases;
  for (const c of cases) { (by[c.modId] ||= { n: 0 }).n++; by[c.modId][c.type] = (by[c.modId][c.type] || 0) + 1; }
  let impTotal = 0; // stats imported from another bot with ,modstats read
  for (const [id, s] of Object.entries(gd.modImport || {})) {
    const e = (by[id] ||= { n: 0 }); e.n += s.n; impTotal += s.n;
    for (const [k, v] of Object.entries(s.types || {})) e[k] = (e[k] || 0) + v;
  }
  let liveTotal = 0; // actions counted live from the audit log
  for (const [id, s] of Object.entries(gd.modLive || {})) {
    const e = (by[id] ||= { n: 0 }); e.n += s.n; liveTotal += s.n;
    for (const [k, v] of Object.entries(s.types || {})) e[k] = (e[k] || 0) + v;
  }
  const all = Object.entries(by).sort((x, y) => y[1].n - x[1].n);
  const pages = Math.max(1, Math.ceil(all.length / PER));
  page = Math.min(Math.max(page || 1, 1), pages);
  const blocks = await Promise.all(all.slice((page - 1) * PER, page * PER).map(async ([id, st], i) => {
    const byName = id.startsWith("n:");
    const usr = byName ? null : await client.users.fetch(id).catch(() => null);
    const kinds = Object.entries(st).filter(([k]) => k !== "n").sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
    return { lb: { rank: (page - 1) * PER + i + 1, name: usr?.username ?? (byName ? id.slice(2) : "unknown user"), sub: kinds, value: st.n, unit: "actions",
      avatar: usr ? usr.displayAvatarURL({ extension: "png", size: 128 }) : null } };
  }));
  const buf = await renderCard({ eyebrow: "Moderation • mod stats", title: guild.name, counter: [page, pages], blocks,
    footL: `${cases.length + impTotal + liveTotal} total cases`, footR: "ranked by actions" });
  const payload = { files: [new AttachmentBuilder(buf, { name: "modstats.png" })], components: [] };
  if (pages > 1) {
    const mk = (id, tag) => new ButtonBuilder().setCustomId(`ms:go:${ownerId}:${id}:${tag}`).setStyle(ButtonStyle.Secondary);
    payload.components = [new ActionRowBuilder().addComponents(
      mk(page - 1 < 1 ? pages : page - 1, "prev").setEmoji("◀️"),
      mk(page, "cur").setLabel(`${page} / ${pages}`),
      mk(page + 1 > pages ? 1 : page + 1, "next").setEmoji("▶️"))];
  }
  return payload;
}
def("modread", P.ModerateMembers, (m, a, p) => modstatsRead(m, ["read", ...a], p));
def(["modstats", "mods", "mod"], P.ModerateMembers, async (m, a, p) => {
  if ((a[0] || "").toLowerCase() === "read") return modstatsRead(m, a, p);
  if (!G(m.guild.id).cases.length && !Object.keys(G(m.guild.id).modImport || {}).length && !Object.keys(G(m.guild.id).modLive || {}).length) return info(m, "no moderation actions recorded yet");
  const payload = await msPayload(m.guild, m.client, 1, m.author.id, p);
  return m.reply({ ...payload, allowedMentions: { parse: [], repliedUser: false } }).catch((e) => console.error("[modstats]", e.message));
});

def(["modconfig", "modset", "modsetup"], P.ManageGuild, async (m, a, p) => {
  const g = G(m.guild.id);
  const sub = (a[0] || "status").toLowerCase();
  const onoff = (v) => ({ on: true, off: false, enable: true, disable: false }[(v || "").toLowerCase()]);
  if (sub === "status") {
    return sendCard(m, { eyebrow: "Moderation settings", badge: g.modlog ? "LOGGING" : "NO LOG", tone: g.modlog ? "good" : "neutral", glow: true,
      footL: p + "modconfig", footR: g.modlog ? "logging" : "not logging", fields: [
      ["Mod-log channel", g.modlog ? chLabel(m, g.modlog) : "not set"],
      ["DM on action", g.dmOnAction ? "on" : "off"],
      ["Require reason", g.requireReason ? "on" : "off"],
      ["Immune roles", g.immuneRoles.length ? g.immuneRoles.map((r) => roleLabel(m, r)).join(", ") : "none"],
    ] });
  }
  if (sub === "log") {
    if ((a[1] || "").toLowerCase() === "off") { g.modlog = null; save(); return ok(m, "mod log disabled"); }
    const ch = getChannel(m, a[1]);
    if (!ch) return usage(m, p, "modconfig log <#channel|off>");
    const bad = checkChannel(m, ch, ["ViewChannel", "SendMessages"]);
    if (bad) return err(m, bad);
    g.modlog = ch.id; save(); return ok(m, `mod log → ${ch}`);
  }
  if (sub === "dm" || sub === "reason") {
    const v = onoff(a[1]);
    if (v === undefined) return usage(m, p, `modconfig ${sub} <on|off>`);
    if (sub === "dm") g.dmOnAction = v; else g.requireReason = v;
    save(); return ok(m, `${sub === "dm" ? "dm on action" : "require reason"}: **${v ? "on" : "off"}**`);
  }
  if (sub === "immune") {
    const act = (a[1] || "").toLowerCase();
    const role = getRole(m, a.slice(2).join(" "));
    if (!["add", "remove"].includes(act) || !role) return usage(m, p, "modconfig immune <add|remove> <@role>");
    g.immuneRoles = act === "add" ? [...new Set([...g.immuneRoles, role.id])] : g.immuneRoles.filter((x) => x !== role.id);
    save(); return ok(m, `**${role.name}** ${act === "add" ? "is now" : "is no longer"} immune to moderation`);
  }
  usage(m, p, "modconfig [status|log|dm|reason|immune]");
});

// ---- channel control
const {lockPermissions,protect:protectChannel,restore:restoreChannel}=require("./features/moderation/channel-protection");
const channelJobs=new Map(), lockdownConfirmations=new Map();
function channelJob(id, action) {
  const job=(channelJobs.get(id)||Promise.resolve()).catch(()=>{}).then(action);
  channelJobs.set(id,job);
  return job.finally(()=>{if(channelJobs.get(id)===job)channelJobs.delete(id);});
}
const persistProtection=()=>{save();return durable();};
async function freshProtectionChannel(guild,channel) {
  if (!guild.channels.fetch) return guild.channels.cache.get(channel.id) ?? channel;
  try { return await guild.channels.fetch(channel.id,{force:true}); }
  catch(e) { if (Number(e.code)===10003) return {id:channel.id,gone:true}; throw e; }
}
function logChannelChange(m,label,details) {
  const ch=m.guild.channels.cache.get(G(m.guild.id).modlog);
  void ch?.send({content:`${label} · <@${m.author.id}> · ${details}`,allowedMentions:{parse:[]}}).catch(()=>{});
}
async function channelProtection(m,a,hide,remove) {
  const target=getChannel(m,a[0]);
  if ((remove || hide || /^#|^<#/.test(a[0] || "") || /^\d{15,25}$/.test(a[0] || "")) && a[0] && !target && !(remove && /^\d{15,20}$/.test(idOf(a[0]))))
    return err(m,"couldn't find that channel");
  const selected=target || (remove && a[0] ? {id:idOf(a[0])} : m.channel);
  return channelJob(m.guild.id,async()=>{
    const g=G(m.guild.id), records=hide?g.channelHides:g.channelLocks;
    const ch=await freshProtectionChannel(m.guild,selected).catch(()=>null);
    if (!ch || (!remove && ch.gone)) return err(m,"couldn't verify the channel permissions");
    const role=m.guild.roles.everyone, reason=a.slice(target?1:0).join(" ").slice(0,400) || "no reason provided";
    const flags=hide?["ViewChannel"]:lockPermissions(ch);
    const result=remove ? await restoreChannel(ch,role,records,ch.id,"manual",persistProtection)
      : await protectChannel(ch,role,records,ch.id,flags,"manual",persistProtection,reason);
    if (result==="missing" || result==="busy") return err(m,"no saved permissions for this action; use lockdown off for a server lockdown, or check the channel settings");
    if (result==="failed") return err(m,"couldn't update the channel permissions; check my permissions");
    if (result==="gone") return ok(m,"channel no longer exists; removed saved permissions");
    const label=remove?(hide?"unhidden":"unlocked"):(hide?"hidden":"locked");
    if(result!=="already")logChannelChange(m,label,`<#${ch.id}> · ${reason}`);
    return ok(m,`${label} <#${ch.id}>${result==="skipped"?" · kept permissions changed since the lock":""}`);
  });
}
for(const [name,hide,remove] of [["lock",false,false],["unlock",false,true],["hide",true,false],["unhide",true,true]]) {
  def(name,P.ManageChannels,(m,a)=>channelProtection(m,a,hide,remove));
}
def("lockdown", P.Administrator, async (m, a) => channelJob(m.guild.id,async()=>{
  const g=G(m.guild.id), role=m.guild.roles.everyone;
  const active=Object.entries(g.channelLocks).filter(([,r])=>r.scope==="lockdown");
  const channels=[...m.guild.channels.cache.values()].filter(ch=>lockPermissions(ch).length && !g.channelLocks[ch.id]);
  const mode=a[0]?.toLowerCase();
  if (!mode || mode==="on") {
    if (active.length) return info(m,"a lockdown is active; use \`,lockdown off\`");
    lockdownConfirmations.set(m.guild.id,{user:m.author.id,until:Date.now()+60000,ids:channels.map(ch=>ch.id).sort().join(",")});
    return say(m,`this will lock ${channels.length} text, forum and voice channels. run \`,lockdown confirm\` within 60 seconds.`);
  }
  if (mode==="off") {
    lockdownConfirmations.delete(m.guild.id);
    let restored=0,skipped=0,gone=0,failed=0;
    for (const [id] of active) {
      if (draining) break;
      const ch=await freshProtectionChannel(m.guild,{id}).catch(()=>null);
      const result=await restoreChannel(ch,role,g.channelLocks,id,"lockdown",persistProtection);
      if(result==="restored")restored++;
      else if(result==="skipped")skipped++;
      else if(result==="gone")gone++;
      else failed++;
    }
    if (active.length) logChannelChange(m,"lockdown off",`${restored} restored, ${skipped} edited, ${failed} pending`);
    return ok(m,`lockdown: ${restored} restored, ${skipped} kept manual edits, ${gone} deleted channels, ${failed} pending retry`);
  }
  const saved=lockdownConfirmations.get(m.guild.id);
  if (mode!=="confirm" || !saved || saved.user!==m.author.id || saved.until<=Date.now() ||
      active.length || saved.ids!==channels.map(ch=>ch.id).sort().join(",")) return err(m,"run lockdown again to preview and confirm");
  lockdownConfirmations.delete(m.guild.id);
  let applied=0,failed=0;
  const reason=a.slice(1).join(" ").slice(0,400) || "server lockdown";
  for (const selected of channels) {
    if (draining) break;
    const ch=await freshProtectionChannel(m.guild,selected).catch(()=>null);
    if(ch && await protectChannel(ch,role,g.channelLocks,ch.id,lockPermissions(ch),"lockdown",persistProtection,reason)==="applied")applied++;
    else failed++;
  }
  logChannelChange(m,"lockdown",`${applied} locked, ${failed} failed · ${reason}`);
  return ok(m,`locked ${applied} / ${channels.length} channels · ${failed} failed`);
}));
def("slowmode", P.ManageChannels, async (m, a, p) => {
  if (!a[0]) return usage(m, p, "slowmode <seconds|duration|off>");
  const ms = a[0].toLowerCase() === "off" ? 0 : dur(a[0], "s");
  if (ms === null || ms > 21600000) return err(m, "invalid value (0 – 6h)");
  const done = await m.channel.setRateLimitPerUser(ms / 1000).catch(() => null);
  if (!done) return err(m, "i can't change the slowmode here — check my permissions");
  ok(m, ms === 0 ? "slowmode disabled" : `slowmode set to **${fmtDur(ms)}**`);
});
def("botclear", P.ManageMessages, async (m) => {
  const msgs = await m.channel.messages.fetch({ limit: 100 });
  const bots = msgs.filter((x) => x.author.bot);
  const del = await m.channel.bulkDelete(bots, true).catch(() => null);
  if (!del) return err(m, "couldn't delete bot messages; check my Manage Messages permission");
  const r = await ok(m, `deleted **${del.size}** bot messages`, "send");
  setTimeout(() => r?.delete().catch(() => {}), 3000);
});

// ---- leveling
const levelSyncs = new Map();
const levelSyncCount = (n) => n.toLocaleString("en-US");
const LEVEL_SYNC_USAGE = "levelling sync [#channel <bot ID>] [preview] | cancel";
function canReadLevelHistory(m, channel) {
  const needed = [P.ViewChannel, P.ReadMessageHistory];
  return m.guild.members.me && (isBotOwner(m.author.id) || channel.permissionsFor(m.member)?.has(needed)) &&
    channel.permissionsFor(m.guild.members.me)?.has(needed);
}

async function runLevelSync(m, p, preview, source) {
  const id = m.guild.id;
  if (levelSyncs.has(id)) return info(m, "a level sync is already running in this server");
  const controller = new AbortController();
  const job = { controller, cancellable: true };
  levelSyncs.set(id, job);
  try {
    const status = await m.reply({
      content: source ? "Reading the channel history from newest to oldest…" : "Reading existing level roles…",
      allowedMentions: { parse: [], repliedUser: false },
    }).catch(() => null);
    let result, history, lastUpdate = Date.now();
    const curve = JSON.stringify(G(id).xpCurve ?? null);
    const signal = source ? controller.signal : AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
    const request = (route, query) => m.client.rest.get(route, { query: new URLSearchParams(query), signal });
    const exampleLinks = () => history?.invalidMessages.map((messageId) =>
      `https://discord.com/channels/${id}/${source.channel.id}/${messageId}`).join("\n");
    try {
      if (source) {
        history = await readLevelHistory({
          publisher: source.publisher, signal, listPage: (query) => request(Routes.channelMessages(source.channel.id), query),
          progress: async (scanned) => {
            if (!status || Date.now() - lastUpdate < 25_000) return;
            lastUpdate = Date.now();
            await status.edit({ content: `Reading channel history… ${levelSyncCount(scanned)} messages scanned. Use \`${p}levelling sync cancel\` to stop.`,
              allowedMentions: { parse: [] } }).catch(() => {});
          },
        });
        if (!preview && (!history.levels.size || history.invalid || history.unreadable)) {
          throw new LevelSyncError(
            `No sync changes were saved. Read ${levelSyncCount(history.scanned)} messages: ${levelSyncCount(history.announcements)} recognized announcements, ${levelSyncCount(history.invalid)} ambiguous lines, ${levelSyncCount(history.unreadable)} messages without readable text. Check the bot ID, Message Content Intent, and announce format; run preview first.`
            + (exampleLinks() ? `\nExamples:\n${exampleLinks()}` : ""),
          );
        }
      }
      result = await syncLevelRoles({
        guild: m.guild, getState: () => G(id), cumulative: progression(G(id)).cumulative, preview, history, signal,
        listPage: (query) => request(Routes.guildMembers(id), query),
        commit: (state, next) => {
          if (source && (!hasMemberPermission(m, P.ManageGuild) || !m.guild.channels.cache.has(source.channel.id) || !canReadLevelHistory(m, source.channel))) {
            throw new LevelSyncError("Access to the source channel changed. No sync changes were saved.");
          }
          job.cancellable = false;
          const changes=Object.entries(next).filter(([uid,row])=>row!==state.xp[uid]);
          return withXpGuild(id, () => {
            if (curve !== JSON.stringify(state.xpCurve ?? null)) throw new LevelSyncError("XP curve changed during the scan; run sync again.");
            const merged={...state.xp};
            for(const [uid,row] of changes){const live=merged[uid]; merged[uid]={...row,...live,total:Math.max(row.total,live?.total??0),syncedRewardLevel:Math.max(row.syncedRewardLevel??0,live?.syncedRewardLevel??0)};}
            return commitXp(id,state,merged,{source:"sync",actor:m.author.id});
          });
        },
      });
    } catch (e) {
      const message = controller.signal.aborted ? "Level sync cancelled. No sync changes were saved."
        : e instanceof LevelSyncError ? e.message
        : source ? "Couldn't complete the scan. Check channel permissions, Message Content Intent, and Server Members Intent. No sync changes were saved."
        : "Couldn't complete the member scan. Check the Server Members Intent and try again. No sync changes were saved.";
      if (!controller.signal.aborted && !(e instanceof LevelSyncError)) console.error("[level sync]", e.code || e.name);
      if (status) await status.edit({ content: message, allowedMentions: { parse: [] } }).catch(() => say(m, message));
      else await say(m, message);
      return;
    }
    job.cancellable = false;
    const n = levelSyncCount;
    const title = preview ? "Level sync preview" : "Level sync complete";
    const summary = [
      ...(history ? [
        `${n(history.scanned)} messages scanned · ${n(history.announcements)} announcements recognized`,
        `${n(result.matchedLogs)} current members from the log · ${n(result.rolesOnly)} from roles only`,
        `${n(result.unmatchedLogs)} log IDs outside current members`,
      ] : [`${n(result.scanned)} members scanned · ${n(result.matched)} with level roles`]),
      `${n(result.raised)} XP totals ${preview ? "to increase" : "increased"}`,
      `${n(result.rewardHistory)} reward histories ${preview ? "to record" : "recorded"}`,
    ];
    if (!preview && !G(id).leveling) summary.push(`New messages are not earning XP. Run ${p}levelling on to enable it.`);
    if (history && preview) {
      if (!result.matchedLogs || history.invalid || history.unreadable) {
        summary.push(`Apply blocked: ${n(history.invalid)} ambiguous lines · ${n(history.unreadable)} unreadable messages`);
        if (!result.matchedLogs) summary.push("No recognized announcements for current members");
      }
    }
    const rendered = await card(m, {
      eyebrow: "XX • Leveling", title, badge: preview ? "PREVIEW" : "SYNCED", tone: preview ? "neutral" : "good",
      blocks: summary.map((text) => ({ text })), footL: p + "levelling sync", footR: m.guild.name,
    });
    if (rendered) await status?.delete().catch(() => {});
    else if (status) await status.edit({ content: [title, ...summary].join("\n"), allowedMentions: { parse: [] } }).catch(() => say(m, [title, ...summary].join("\n")));
    else await say(m, [title, ...summary].join("\n"));
    if (preview && exampleLinks()) await say(m, `Announcements to check:\n${exampleLinks()}`);
  } finally { levelSyncs.delete(id); }
}

def(["leveling", "levelling"], P.ManageGuild, async (m, a, p) => {
  const g = G(m.guild.id);
  const v = (a[0] || "").toLowerCase();
  if(v==="history"||v==="undo"){
    const mem=await getMember(m,a[1],{strict:v==="undo"});if(!mem)return usage(m,p,"levelling "+v+" <@member|id>");
    const gid=m.guild.id,uid=mem.id,rows=()=> (db.xpLedger||[]).filter(e=>e.guild_id===gid&&e.user_id===uid).reverse();
    if(v==="history"){
      const entries=postgres?await postgres.history(gid,uid):rows().slice(0,10);
      return say(m,entries.map(e=>`${new Date(e.at).toISOString()} · ${e.source} · ${e.delta} XP → ${e.total} · ${e.actor||"system"} · ${String(e.reason||e.source).slice(0,50)}`).join("\n")||"No XP history recorded.");
    }
    return withRewardMember(gid,uid,async()=>{
      const result=await withXpGuild(gid,async()=>{
        const all=postgres?[]:rows(), e=postgres?await postgres.lastManual(gid,uid):all.find(x=>["addxp","setlevel","resetxp"].includes(x.source)&&!all.some(r=>r.undo_of===x.id));
        if(!e)return {error:"No manual change left to undo"};
        const record=g.xp[uid]||{last:0,total:0}, total=xpTotal(record.total)-Number(e.delta);
        if(xpTotal(record.total)===null||!Number.isSafeInteger(total)||total<0)return {error:"cannot reverse this change without invalid XP"};
        const updated={...record,total,rewardRetry:"reconcile"};
        await commitXp(gid,g,{...g.xp,[uid]:updated},{source:"undo",actor:m.author.id,undo:e.id,reason:"reverse last manual change"});
        return {updated,total};
      });
      if(result.error)return info(m,result.error);
      await reconcileManualRewards(mem,g,result.updated,progression(g).levelOf(result.total).level);
      return ok(m,"Reversed manual change; total XP: "+result.total);
    });
  }
  if(v==="purge"){
    if(a.length!==2 || !/^(?:0|[1-9]\d{0,2})$/.test(a[1]))return usage(m,p,"levelling purge <0–999 days; 0 disables>");
    g.purgeDays=Number(a[1]);save();return ok(m,"Confirmed former members: purge after "+g.purgeDays+" days (0 = retain)");
  }
  if(v==="config"){
    if(a.length===1){
      const config={curve:g.xpCurve ?? {name:"legacy",percent:100},...policy(g)};
      const json=JSON.stringify(config);
      if(json.length<=1900)return say(m,json);
      return m.reply({content:"full leveling config attached",files:[new AttachmentBuilder(
        Buffer.from(JSON.stringify(config,null,2)),{name:"levelling-config.json"})],allowedMentions:{parse:[],repliedUser:false}});
    }
    if (a[1] === "arcane" && a.length === 2) {
      return withXpGuild(m.guild.id,async()=>{
        const beforePolicy=g.xpPolicy,beforeCurve=g.xpCurve;
        const hasXP=Object.values(g.xp).some(row=>xpTotal(row?.total)!==0);
        if (!hasXP && !g.xpCurve) g.xpCurve=parseCurve("linear");
        g.xpPolicy={duplicate:0,boosters:"highest",...g.xpPolicy};
        save();
        try { await durable(); }
        catch (e) { g.xpPolicy=beforePolicy;g.xpCurve=beforeCurve;save();throw e; }
        return ok(m,hasXP ? "Arcane-style XP defaults enabled. The existing XP curve and progress were retained."
          : `Arcane-style XP defaults enabled. XP curve: ${g.xpCurve.name}.`);
      });
    }
    if (a[1] === "curve") {
      const curve = parseCurve(a[2],a[3]);
      if (!curve || a.length > 4) return usage(m,p,"levelling config curve <linear|exponential|constant|flat|legacy> [multiplier]");
      return withXpGuild(m.guild.id,async()=>{
        if (curve.name === (g.xpCurve?.name ?? "legacy") && curve.percent === (g.xpCurve?.percent ?? 100))
          return info(m,"That XP curve is already selected.");
        if (Object.values(g.xp).some(row => xpTotal(row?.total) !== 0))
          return err(m,"This server already has XP. Changing the curve would change existing progress.");
        const previous=g.xpCurve;
        g.xpCurve=curve;save();
        try { await durable(); }
        catch (e) { g.xpCurve=previous;save();throw e; }
        return ok(m,`XP curve: ${curve.name} × ${curve.percent/100}`);
      });
    }
    const next=configure(policy(g),a.slice(1));if(!next)return usage(m,p,"levelling config <setting> — see README");
    g.xpPolicy=next;save();await durable();return ok(m,"XP configuration saved");
  }
  if(v==="doctor") {
    const channel = g.levelChannel && (m.guild.channels.cache.get(g.levelChannel) ||
      await m.guild.channels.fetch?.(g.levelChannel).catch(() => null));
    const status = g.levelAnnouncements === false ? "paused" : !g.levelChannel ? "activity channel" :
      `<#${g.levelChannel}> · ${channel ? joinChannelError(m, channel) ?? "send permissions available" : "channel unavailable"}`;
    return say(m,["Storage: "+(postgres?"PostgreSQL":"local file"),"XP enabled: "+g.leveling,
      "Maximum organic level: "+(policy(g).maxLevel || "unlimited"),"Announcements: "+status,
      "Manage Roles: "+!!m.guild.members.me?.permissions?.has(P.ManageRoles),"Unmanageable reward levels: "+(Object.entries(g.levelRewards).filter(([,id])=>!m.guild.roles.cache.get(id)?.editable).map(([n])=>n).join(", ")||"none"),
      "Pending role retries: "+Object.values(g.xp).filter(u=>u.rewardRetry).length].join("\n"));
  }
  if (v === "sync") {
    const args = a.slice(1);
    if (args.length === 1 && args[0].toLowerCase() === "cancel") {
      const running = levelSyncs.get(m.guild.id);
      if (!running) return say(m, "No level sync is running.");
      if (!running.cancellable) return say(m, "Level sync is already finishing.");
      running.controller.abort();
      return say(m, "Level sync cancellation requested.");
    }
    const preview = args.at(-1)?.toLowerCase() === "preview";
    if (preview) args.pop();
    if (!args.length) return runLevelSync(m, p, preview);
    if (args.length !== 2) return usage(m, p, LEVEL_SYNC_USAGE);
    const channel = getChannel(m, args[0]);
    const user = /^(?:<@!?(\d{15,20})>|(\d{15,20}))$/.exec(args[1]);
    const publisher = user?.[1] || user?.[2];
    if (!publisher || publisher === m.client.user?.id) return say(m, "Provide the user ID of the original leveling bot (DJK).");
    if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel?.type)) {
      return say(m, "Choose a text or announcement channel in this server.");
    }
    if (!canReadLevelHistory(m, channel)) {
      return say(m, "You and the bot both need View Channel and Read Message History in the source channel.");
    }
    return runLevelSync(m, p, preview, { channel, publisher });
  }
  if (!v || v === "status") {
    const target = a[1] ? await getMember(m, a[1]) : m.author;
    if (!target) return err(m, "couldn't find that member");
    const current = g.xp[target.id];
    const total = current ? xpTotal(current.total) : 0;
    const {levelOf,need}=progression(g);
    const progress = total === null ? null : levelOf(total);
    const settings = policy(g);
    const roles = target.roles?.cache ?? (target.id === m.author.id ? m.member?.roles?.cache : null);
    const channelIds = channelChain(m.channel);
    const excluded = channelIds.some(id => settings.channels.includes(id)) ||
      (settings.allowChannels.length > 0 && !channelIds.some(id => settings.allowChannels.includes(id)));
    const roleExcluded = settings.roles.some(id => roles?.has(id));
    const stats = progress ? `**${total} XP** • level **${progress.level}** • ${need(progress.level) - progress.into} XP to level ${progress.level + 1}`
      : "the stored XP value is invalid";
    const wait = Math.ceil(xpWait(g, current, Date.now()) / 1000);
    return say(m, [
      `Leveling is **${g.leveling ? "on" : "off"}**. Base award: ${settings.min}–${settings.max} XP per eligible message every **${xpCooldown(g)}s** per member.`,
      `<@${target.id}>: ${stats}.`,
      `Last XP: ${current?.last > 0 ? `<t:${Math.floor(current.last / 1000)}:R>` : "no chat award recorded"}.`,
      !g.leveling ? `Use \`${p}levelling on\` to start earning XP.`
        : !settings.messages ? "Chat XP is disabled."
        : settings.maxLevel && progress?.level >= settings.maxLevel ? "Maximum organic level reached."
        : excluded ? "This channel is excluded from XP."
        : roleExcluded ? "This member has a role excluded from XP."
        : wait ? `Next XP in **${wait}s**.` : "Ready to earn XP on the next eligible message.",
    ].join("\n"));
  }
  if (v === "cooldown") {
    const seconds = Number(a[1]);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300 || a.length !== 2) return usage(m, p, "levelling cooldown <5–300 seconds>");
    g.levelCooldown = seconds;
    save();
    return ok(m, `XP cooldown set to **${seconds}s** per member`);
  }
  if (v !== "on" && v !== "off") return usage(m, p, "levelling <status|on|off|cooldown|sync>");
  g.leveling = v === "on";
  save();
  return ok(m, g.leveling ? `leveling **enabled** — ${policy(g).min}–${policy(g).max} XP per eligible message every **${xpCooldown(g)}s**` : "leveling **disabled**");
});
def("levelchannel", P.ManageGuild, async (m, a, p) => {
  const g = G(m.guild.id);
  const mode=a[0]?.toLowerCase();
  if (mode === "off") { g.levelAnnouncements=false;save();return ok(m,"level-up announcements disabled"); }
  if (mode === "here") { g.levelAnnouncements=true;g.levelChannel=null;save();return ok(m,"level-ups will be sent in the channel where the member levels up"); }
  const ch = getChannel(m, a[0]);
  if (!ch) return usage(m, p, "levelchannel <#channel | here | off>");
  const bad = joinChannelError(m, ch);
  if (bad) return err(m, bad);
  g.levelChannel = ch.id; g.levelAnnouncements=true; save();
  levelAnnouncementRetry.delete(m.guild.id);
  void deliverLevelAnnouncements(m.guild);
  ok(m, `level-up messages will now be sent in ${ch}.`);
});
def("levelmessage", P.ManageGuild, async (m, a) => {
  const g = G(m.guild.id);
  if (!a.length) return info(m, `current: ${g.levelMessage}`);
  g.levelMessage = a[0].toLowerCase() === "reset" ? DEFAULTS().levelMessage : a.join(" ");
  save();
  const u = g.xp[m.author.id] || { total: 0 };
  const {levelOf,cumulative}=progression(g), level=levelOf(xpTotal(u.total)??0).level+1;
  const preview = levelAnnouncement(g,m,level,cumulative(level));
  say(m, `level-up message set: preview:\n${preview.split("\n").map((l) => "> " + l).join("\n")}`);
});
def("levelreward", P.ManageGuild, async (m, a, p) => {
  const g = G(m.guild.id);
  const sub = (a[0] || "list").toLowerCase();
  if(sub==="mode"){
    if(!["stack","replace"].includes(a[1])) return usage(m,p,"levelreward mode <stack|replace>");
    g.rewardMode=a[1]; save(); return ok(m,"Reward mode: "+a[1]);
  }
  if (sub === "add" || sub === "map") {
    const lvl = /^[1-9]\d*$/.test(a[1] || "") ? Number(a[1]) : NaN;
    const role = getRole(m, a.slice(2).join(" "));
    if (!lvl || lvl < 1 || lvl > MAX_LEVEL || !role) return usage(m, p, `levelreward ${sub} <level 1–${MAX_LEVEL}> <@role>`);
    if(privilegedRole(role))return err(m,"privileged roles cannot be level rewards");
    if (role.id === m.guild.id) return err(m, "the everyone role cannot represent a level");
    if (Object.entries(g.levelRewards).some(([level, id]) => id === role.id && Number(level) !== lvl)) {
      return err(m, "that role is already mapped to a different level");
    }
    if (sub === "map") {
      if (g.levelRewards[lvl] && g.levelRewards[lvl] !== role.id) {
        return err(m, "this level already has a different reward role; remove that mapping first");
      }
      g.levelRewards[lvl] = role.id; save();
      return ok(m, `mapped **${role.name}** to level **${lvl}**; member roles were left unchanged`);
    }
    const me = m.guild.members.me;
    if (role.managed || (me && role.position >= me.roles.highest.position)) return err(m, "i can't give that role — it's managed or above my highest role");
    g.levelRewards[lvl] = role.id; save();
    if (g.rewardMode === "replace") {
      void reconcileRewards(m.guild).catch(e => console.error("[level reward]", e.code || e.name));
      return ok(m, `level **${lvl}** → **${role.name}** · checking members' highest eligible rewards`);
    }
    let n = 0;
    for (const [uid, u] of Object.entries(g.xp)) {
      if (progression(g).levelOf(xpTotal(u.total)).level < lvl) continue;
      const mm = await m.guild.members.fetch(uid).catch(() => null);
      if (mm && !mm.roles.cache.has(role.id) && (await mm.roles.add(role).then(() => true).catch(() => false))) n++;
    }
    return ok(m, `level **${lvl}** → **${role.name}**${n ? ` • gave it to **${n}** member${n > 1 ? "s" : ""} already at that level` : ""}`);
  }
  if (sub === "remove") {
    const lvl = parseInt(a[1], 10);
    if (!g.levelRewards[lvl]) return err(m, "no reward at that level");
    delete g.levelRewards[lvl]; save(); return ok(m, `removed reward for level **${lvl}**`);
  }
  const rewards = Object.entries(g.levelRewards).sort((x, y) => x[0] - y[0]);
  if (!rewards.length) return say(m, `no level rewards set — add one with \`${p}levelreward add <level> <@role>\``);
  return say(m, rewards.map(([l, r]) => `level **${l}** → ${roleLabel(m, r)}`).join("\n"));
});
def(["rank", "level", "xp"], null, async (m, a) => {
  const mem = a[0] ? await getMember(m, a.join(" ")) : m.member;
  const user = a[0] ? mem?.user : m.author;
  if (!user || user.bot) return err(m, "choose a human member of this server");
  const g=G(m.guild.id), {levelOf,need}=progression(g);
  const total = xpTotal(g.xp[user.id]?.total) ?? 0;
  const { level, into } = levelOf(total), next = need(level);
  const ranking = !postgres && total > 0 ? await rankingOf(m.guild, true) : [];
  const rank = postgres ? (rosterReady.has(m.guild.id) ? await rankCache("rank:"+m.guild.id+":"+user.id,()=>postgres.rank(m.guild.id,user.id)) : null) : ranking === null ? null : ranking.findIndex(([id]) => id === user.id) + 1;
  try {
    const png = await renderLimited(m.author.id,()=>renderRank({ guild: m.guild.name, name: mem?.displayName ?? user.globalName ?? user.username,
      username: user.username, avatar: mem?.displayAvatarURL?.({ extension: "png", size: 256 }) ??
        user.displayAvatarURL?.({ extension: "png", size: 256 }), level, into, need: next, rank }));
    return await m.reply({ files: [new AttachmentBuilder(png, { name: "rank.png" })],
      allowedMentions: { parse: [], repliedUser: false } });
  } catch {
    return say(m, `<@${user.id}> · Level **${level}** · ${into}/${next} XP · ${rank === null ? "Rank unavailable" : rank ? `Rank #${rank}` : "Unranked"}`);
  }
});
def(["leaderboard", "lb"], null, async (m) => {
  if(postgres && !rosterReady.has(m.guild.id)) return info(m,"member roster is being verified; retry shortly");
  const ranking = postgres ? null : await rankingOf(m.guild);
  if (ranking && !ranking.length) return info(m, "no xp data yet");
  const payload = await lbPayload(m.guild, m.client, 1, m.author.id, ranking);
  return m.reply({ ...payload, allowedMentions: { parse: [], repliedUser: false } }).catch((e) => console.error("[lb]", e.message));
});
function currentLevelRole(mem, g) {
  return Object.entries(g.levelRewards)
    .map(([lvl, roleId]) => ({ level: Number(lvl), role: mem.roles.cache.get(roleId) }))
    .filter(({ level, role }) => Number.isInteger(level) && level > 0 && level <= MAX_LEVEL && role)
    .sort((a, b) => b.level - a.level)[0];
}

function xpMember(members, key) {
  const id = idOf(key);
  if (id) return members.get(id) ?? null;
  const q = key.replace(/^@/, "").toLowerCase();
  const matches = members.filter((mem) => [mem.user.username, mem.displayName, mem.user.globalName, mem.user.tag]
    .some((name) => name?.toLowerCase() === q));
  return matches.size === 1 ? matches.first() : null;
}

function xpFromRow(row,g) {
  const {levelOf,need,cumulative}=progression(g);
  if (row.total !== undefined) {
    return row.level !== undefined && levelOf(row.total).level !== row.level ? null : row.total;
  }
  if ((row.progress ?? 0) >= need(row.level)) return null;
  return cumulative(row.level) + (row.progress ?? 0);
}

function xpSourceTexts(msg) {
  const texts = msgTexts({ content: msg.content, components: msg.components });
  for (const embed of msg.embeds || []) {
    const d = embed.data || embed;
    if (d.description) texts.push(d.description);
    for (const f of d.fields || []) texts.push(`${f.name} | ${f.value.replace(/\r?\n/g, " | ")}`);
  }
  return texts;
}

function xpExport(members, g) {
  const escape = (v) => csvCell(/^[\s]*[=+@-]/.test(String(v ?? "")) ? "'" + v : v);
  const rows = [["user_id", "display_name", "total_xp", "level", "level_role", "role_level"]];
  for (const mem of members.values()) {
    if (mem.user.bot) continue;
    const { level, role } = currentLevelRole(mem, g) || {};
    const total = g.xp[mem.id]?.total;
    rows.push([mem.id, mem.displayName, total, total == null ? "" : progression(g).levelOf(total).level, role?.name, level]);
  }
  return rows.map((row) => row.map(escape).join(",")).join("\r\n") + "\r\n";
}

def("lbread", P.ManageGuild, async (m, a, p) => {
  const U = "lbread [preview|apply] [message link|id] | roles [apply] | export";
  const mode = a[0]?.toLowerCase();
  const roles = mode === "roles", exporting = mode === "export";
  const apply = mode === "apply" || (roles && a[1]?.toLowerCase() === "apply");
  const arg = ["preview", "apply"].includes(mode) ? a[1] : a[0];
  if ((exporting && a.length !== 1) || (roles && a.length > (apply ? 2 : 1)) ||
      (!roles && !exporting && a.length > (["preview", "apply"].includes(mode) ? 2 : 1))) return usage(m, p, U);
  const g = G(m.guild.id);
  let parsed, fromImage = false;
  let fileCurve;
  if (!roles && !exporting) {
    const ownAttachment = !arg && m.attachments.some((file) => /\.(txt|csv|json)$/i.test(file.name || "") || isImg(file));
    const source = ownAttachment ? m : await leaderboardSource(m, arg);
    if (!source) return err(m, "reply to a text leaderboard or give its message link. Format: <@user> | total XP 450");
    const texts = xpSourceTexts(source);
    for (const file of [...source.attachments.values()].filter((f) => /\.txt$/i.test(f.name || "")).slice(0, 3)) {
      try { texts.push((await discordAttachment(file.url, 256 * 1024)).toString("utf8")); }
      catch (e) { return err(m, `couldn't read the text attachment: ${e.message}`); }
    }
    const files=[...source.attachments.values()].filter(f=>/\.(csv|json)$/i.test(f.name || ""));
    if (files.length > 1) return err(m,"attach one CSV or JSON export at a time");
    if (files.length) {
      try {
        const input=await discordAttachment(files[0].url,2*1024*1024);
        fileCurve=JSON.stringify(g.xpCurve ?? null);
        parsed=require("./features/leveling/level-import-file").parseLevelFile(input.toString("utf8"),files[0].name,progression(g).cumulative);
      } catch {
        return err(m,"invalid CSV or JSON export; include a Discord user ID and XP or level");
      }
    } else parsed = parseXpRows(texts);
    const images = msgImages(source, 3);
    if (!files.length && !parsed.rows.length && images.length) {
      if (apply) return err(m, "review the screenshot first, then upload the checked .txt export with lbread apply");
      typing(m);
      let worker;
      try {
        worker = await makeOcr();
        const T = require("tesseract.js");
        for (const url of images) {
          const lines = await readLeaderboardCard(worker, T, url);
          for (const line of lines) {
            const level = /\bLEVEL\s+(\d+)\b/i.exec(line.sub)?.[1];
            const total = count(line.total);
            if (level == null || total == null || !line.name) { parsed.invalid.push("unreadable screenshot row"); continue; }
            parsed.rows.push({ name: line.name, total, level: Number(level) });
          }
        }
        fromImage = true;
      } catch (e) { console.error("[lbread OCR]", e.message); return err(m, "couldn't read the screenshot. Try a text leaderboard."); }
      finally { await worker?.terminate().catch(() => {}); }
    }
    if (!parsed.rows.length) return err(m, "no readable XP rows. Use: <@user> | total XP 450, or <@user> | level 2 | progress 30");
  }
  typing(m);
  const members = await m.guild.members.fetch({ time: 15_000 }).catch(() => null);
  if (!members) return err(m, "couldn't load the member list. Check the Server Members Intent and try again.");
  if (exporting) {
    const csv = Buffer.from(xpExport(members, g), "utf8");
    if (csv.length > (m.guild.maximumUploadLimit || 10 * 1024 * 1024)) return err(m, "the CSV exceeds the server’s upload limit");
    try {await m.author.send({files:[new AttachmentBuilder(csv,{name:"leaderboard.csv"})],allowedMentions:{parse:[]}});}
    catch{return err(m,"could not send the CSV; enable DMs and retry");}
    return say(m,"Sent the XP roster privately.");
  }
  const xpCurve = JSON.stringify(g.xpCurve ?? null);
  if (fileCurve !== undefined && fileCurve !== xpCurve) return err(m,"XP curve changed; run the import again");
  const rows = new Map(), conflicts = new Set(), skipped = parsed?.invalid.map(() => "invalid format") || [];
  if (roles) {
    for (const mem of members.values()) {
      if (mem.user.bot || Object.hasOwn(g.xp, mem.id)) continue;
      const held = currentLevelRole(mem, g);
      if (held) rows.set(mem.id, { mem, total: progression(g).cumulative(held.level), held, estimated: true, roleLevel: held.level });
    }
  } else {
    for (const r of parsed.rows) {
      const mem = xpMember(members, r.name), total = fileCurve === undefined ? xpFromRow(r,g) : r.total;
      if (!mem || mem.user.bot || total === null) { skipped.push(r.name); continue; }
      const previous = rows.get(mem.id);
      const estimated = r.roleLevel !== undefined || (r.total === undefined && r.progress === undefined);
      if (previous && previous.total !== total) conflicts.add(mem.id);
      if (!previous || !estimated) rows.set(mem.id, { mem, total, held: currentLevelRole(mem, g), estimated, roleLevel: r.roleLevel });
    }
    for (const id of conflicts) { skipped.push(rows.get(id).mem.displayName); rows.delete(id); }
  }
  for (const [id, r] of rows) {
    if (r.estimated && Object.hasOwn(g.xp, id)) { rows.delete(id); skipped.push(r.mem.displayName); }
  }
  if (!rows.size) return info(m, skipped.length ? `no XP to import; ${skipped.length} invalid, ambiguous, or conflicting rows` : "no members with a level role and missing XP");
  if (apply) {
    const invalid=await withXpGuild(m.guild.id,async()=>{
      if (xpCurve !== JSON.stringify(g.xpCurve ?? null)) return "curve";
      const next = {...g.xp};
      for (const [id,r] of rows) {
        const old=g.xp[id], total=xpTotal(old?.total ?? 0);
        if (total===null) return true;
        if (r.estimated && old) {
          rows.delete(id); skipped.push(r.mem.displayName); continue;
        }
        r.total=Math.max(total,r.total);
        if (r.total>total || !old) next[id]={last:0,...old,total:r.total,...(r.roleLevel ? {syncedRewardLevel:r.roleLevel} : {})};
      }
      if (rows.size) await commitXp(m.guild.id,g,next,{source:"import",actor:m.author.id});
      return false;
    });
    if(invalid)return err(m,invalid==="curve" ? "XP curve changed; run the import again" : "invalid stored XP; import cancelled");
    if(!rows.size)return info(m,"no XP to import; existing member progress was preserved");
  }
  const entries = [...rows.values()];
  const details = entries.slice(0, 5).map(({ mem, total, held, estimated }) => ({
    label: mem.displayName, value: `${total.toLocaleString("en-US")} XP${estimated ? " (estimated minimum)" : ""} · level ${progression(g).levelOf(total).level}${held ? ` · role: ${held.role.name}` : ""}`,
  }));
  const payload = await card(m, { eyebrow: "XX • Leveling", title: apply ? "Leaderboard updated" : "Leaderboard import",
    badge: apply ? "SAVED" : "PREVIEW", tone: apply ? "good" : "neutral",
    subtitle: `${entries.length} ${apply ? "saved" : "ready"} · ${skipped.length} skipped`,
    blocks: [...details, ...(entries.length > 5 ? [{ text: `and ${entries.length - 5} more` }] : []),
      ...(skipped.length ? [{ label: "Skipped", value: skipped.slice(0, 5).join(", ") }] : [])],
    footL: apply ? p + "leaderboard" : fromImage ? "Review the text export before importing" : roles ? p + "lbread roles apply" : p + "lbread apply",
    footR: m.guild.name,
  });
  if (fromImage) {
    const data = [...rows].map(([id, r]) => `<@${id}> | total XP ${r.total}`).join("\n") + "\n";
    return m.reply({ content: `Check the recognized XP, then upload this text file with \`${p}lbread apply\`.`,
      files: [new AttachmentBuilder(Buffer.from(data, "utf8"), { name: "leaderboard-review.txt" })],
      allowedMentions: { parse: [], repliedUser: false } });
  }
  return payload;
});

def("addxp", P.ManageGuild, async (m, a, p) => {
  const mem = await getMember(m, a[0], {strict:true});
  const amt = /^-?\d+$/.test(a[1]) ? Number(a[1]) : NaN;
  if (!mem || isNaN(amt)) return usage(m, p, "addxp <@user> <amount>");
  if (Math.abs(amt) > 10_000_000) return err(m, "that amount is too big (max 10,000,000)");
  if (mem.user.bot) return err(m,"bots cannot receive xp");
  return withRewardMember(m.guild.id,mem.id,async()=>{
    const g=G(m.guild.id);
    const result=await withXpGuild(m.guild.id,async()=>{
      const u=g.xp[mem.id]||{total:0,last:0}, previous=xpTotal(u.total);
      if(previous===null)return null;
      const updated={...u,total:Math.max(0,Math.min(Number.MAX_SAFE_INTEGER,previous+amt)),rewardRetry:"reconcile"};
      await commitXp(m.guild.id,g,{...g.xp,[mem.id]:updated},{source:"addxp",actor:m.author.id,reason:a.slice(2).join(" ").slice(0,200)||"addxp"});
      return updated;
    });
    if(!result)return err(m,"stored XP is invalid; use setlevel to repair it");
    const {level,into}=progression(g).levelOf(result.total);
    const failed=await reconcileManualRewards(mem,g,result,level);
    return ok(m,`${mem} is now **level ${level}** with ${into} xp.${failed ? " Some roles could not be updated; I’ll retry on their next XP gain." : ""}`);
  });
});
def("setlevel", P.ManageGuild, async (m, a, p) => {
  const mem = await getMember(m, a[0], {strict:true});
  const lvl = /^\d+$/.test(a[1]) ? Number(a[1]) : NaN;
  if (!mem || isNaN(lvl) || lvl < 0) return usage(m, p, "setlevel <@user> <level>");
  if (lvl > MAX_LEVEL) return err(m, `max level is ${MAX_LEVEL}`);
  if (mem.user.bot) return err(m,"bots cannot receive xp");
  return withRewardMember(m.guild.id,mem.id,async()=>{
    const g=G(m.guild.id);
    const u=await withXpGuild(m.guild.id,async()=>{
      const updated={...(g.xp[mem.id]||{total:0,last:0}),total:progression(g).cumulative(lvl),rewardRetry:"reconcile"};
      await commitXp(m.guild.id,g,{...g.xp,[mem.id]:updated},{source:"setlevel",actor:m.author.id,reason:a.slice(2).join(" ").slice(0,200)||"setlevel"});
      return updated;
    });
    const failed=await reconcileManualRewards(mem,g,u,lvl);
    return ok(m,`${mem} is now **level ${lvl}** with 0 xp.${failed ? " Some roles could not be updated; I’ll retry on their next XP gain." : ""}`);
  });
});
const resetConfirmations=new Map();
async function sendResetBackup(m,g) {
  const files=await inspectionAttachments({guilds:{[m.guild.id]:g}});
  let timer;
  try {
    await Promise.race([
      (async()=>{
        for(const file of files) await m.author.send({files:[file],allowedMentions:{parse:[]}});
      })(),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("reset backup timed out")),10000);}),
    ]);
  } finally { clearTimeout(timer); }
}
function cleanupPatch(g,ids) {
  const pendingRewardCleanup={...g.pendingRewardCleanup};
  if (Object.keys(g.levelRewards).length)
    for(const id of ids) pendingRewardCleanup[id]=true;
  return {pendingRewardCleanup};
}
def("resetxp", P.ManageGuild, async (m,a,p)=>{
  const gid=m.guild.id, g=G(gid), meta={source:"resetxp",actor:m.author.id};
  if(a[0]?.toLowerCase()==="all"){
    if(a.length===1){
      const code=require("node:crypto").randomBytes(3).toString("hex");
      resetConfirmations.set(gid,{code,user:m.author.id,until:Date.now()+60000});
      return say(m,`this erases ${Object.keys(g.xp).length} XP records. run \`${p}resetxp all confirm ${code}\` within 60 seconds. i will DM you a backup first.`);
    }
    const token=resetConfirmations.get(gid);
    if(a.length!==3 || a[1]!=="confirm" || token?.user!==m.author.id || token.code!==a[2] || token.until<=Date.now())
      return err(m,"invalid confirmation; run resetxp all again for a new code");
    resetConfirmations.delete(gid);
    const count=await withXpGuild(gid,async()=>{
      const ids=Object.keys(g.xp);
      if (!ids.length) return 0;
      try {await sendResetBackup(m,g);}
      catch {return null;}
      await commitXp(gid,g,{},meta,cleanupPatch(g,ids));
      return ids.length;
    });
    if(count===null)return err(m,"couldn't send the backup by DM; no XP was reset");
    void reconcileRewards(m.guild).catch(e=>console.error("[reset reward cleanup]",e.code||e.name));
    return ok(m,`reset xp for ${count} members · ${Object.keys(g.pendingRewardCleanup).length} role checks pending`);
  }
  const mem=await getMember(m,a[0],{strict:true});
  if(!mem)return usage(m,p,"resetxp <@user | all>");
  await withRewardMember(gid,mem.id,()=>withXpGuild(gid,async()=>{
    const next={...g.xp};delete next[mem.id];
    await commitXp(gid,g,next,meta,cleanupPatch(g,[mem.id]));
  }));
  await reconcileRewardMember(m.guild,mem.id,mem);
  return ok(m,`reset xp for **${mem.user.username}** (${mem.id})${g.pendingRewardCleanup[mem.id]?" · role cleanup pending retry":""}`);
});

// ---- safety
def("antiminor", P.Administrator, async (m, a, p) => {
  const g = G(m.guild.id), cfg = g.antiminor;
  if ((a[0] || "").toLowerCase() === "status" && a[1]) a = a.slice(1);
  const sub0 = (a[0] || "status").toLowerCase();
  const sub = { on: "enable", off: "disable", channel: "watch", media: "attach" }[sub0] || sub0;
  const U = "antiminor [status|enable|disable|log|modrole|watch|attach|test]";
  if (sub === "enable") {
    cfg.enabled = true; save();
    return ok(m, cfg.channels.length || cfg.mediaChannels.length ? "anti-minor **enabled**" : `anti-minor **enabled** — no channels yet, add one with ${p}antiminor watch #channel`);
  }
  if (sub === "disable") { cfg.enabled = false; save(); return ok(m, "anti-minor **disabled**"); }
  if (sub === "watch" || sub === "attach") {
    const key = sub === "watch" ? "channels" : "mediaChannels";
    const act = ["add", "remove"].includes((a[1] || "").toLowerCase()) ? a[1].toLowerCase() : null;
    const ch = getChannel(m, act ? a[2] : a[1]);
    if (!ch) return usage(m, p, `antiminor ${sub} [add|remove] <#channel>`);
    const has = cfg[key].includes(ch.id);
    const add = act ? act === "add" : !has;
    cfg[key] = add ? [...new Set([...cfg[key], ch.id])] : cfg[key].filter((x) => x !== ch.id);
    save();
    return ok(m, sub === "watch"
      ? `${add ? "now watching" : "stopped watching"} ${ch}`
      : `${ch} is ${add ? "now" : "no longer"} a **media-only** channel${add ? " (text-only messages get removed, captions are checked)" : ""}`);
  }
  if (sub === "log") {
    if ((a[1] || "").toLowerCase() === "off") { cfg.logChannel = null; save(); return ok(m, "log channel removed"); }
    const ch = getChannel(m, a[1]);
    if (!ch) return usage(m, p, "antiminor log <#channel|off>");
    const bad = checkChannel(m, ch, ["ViewChannel", "SendMessages"]);
    if (bad) return err(m, bad);
    cfg.logChannel = ch.id; save(); return ok(m, `detections will be logged in ${ch}`);
  }
  if (sub === "modrole") {
    if ((a[1] || "").toLowerCase() === "off") { cfg.modRole = null; save(); return ok(m, "mod ping removed"); }
    const r = getRole(m, a.slice(1).join(" "));
    if (!r) return usage(m, p, "antiminor modrole <@role|off>");
    cfg.modRole = r.id; save(); return ok(m, `mod ping set to **${r.name}**`);
  }
  if (sub === "test") {
    const text = a.slice(1).join(" ");
    if (!text) return usage(m, p, "antiminor test <text>");
    const why = minorCheck(text);
    return why ? note(m, false, `would be **removed** — ${why}`, undefined, "FLAGGED", "bad") : note(m, true, "looks **clean**, it would not be flagged", undefined, "CLEAN", "good");
  }
  if (sub !== "status") return usage(m, p, U);
  const configured = !!(cfg.logChannel || cfg.modRole || cfg.channels.length || cfg.mediaChannels.length);
  const list = (arr) => arr.map((c) => chLabel(m, c)).join(", ") || "none";
  return sendCard(m, { eyebrow: "Anti-minor settings", ...stateOf(cfg.enabled, configured),
    footL: p + "antiminor", footR: cfg.enabled ? "active" : configured ? "paused" : "not set up", fields: [
    ["Log channel", cfg.logChannel ? chLabel(m, cfg.logChannel) : "not set"],
    ["Mod ping", cfg.modRole ? roleLabel(m, cfg.modRole) : "none"],
    ["Watched channels", list(cfg.channels)],
    ["Media-only channels", list(cfg.mediaChannels)],
  ] });
});

// ---- Unlisted database tools. Only the bot owner can access all servers.
const DB_EXPORT_BYTES = 8 * 1024 * 1024;
const DB_READ_BYTES = 128 * 1024 * 1024;
const DB_READ_PARTS = 49;
const zipDb = promisify(gzip), unzipDb = promisify(gunzip);
const backupPart = /^xx-db\.json\.gz\.part-(\d{3})-of-(\d{3})$/;

class DatabaseReadError extends Error {}
class DatabaseRestoreError extends Error {}

// Exports are delivered as consecutive DM messages. A reply to any part can
// identify the other parts without copying a large backup into a new message.
async function referencedBackupFiles(message, source) {
  const files = [...(source.attachments?.values() ?? [])];
  const part = files.length === 1 && backupPart.exec(files[0].name || "");
  if (!part) return files;
  const number = Number(part[1]), total = Number(part[2]);
  if (!Number.isInteger(number) || number < 1 || number > total || total > DB_READ_PARTS)
    throw new DatabaseReadError(`Backup has an invalid part number or exceeds ${DB_READ_PARTS} parts.`);
  if (!message.client?.user?.id || source.author?.id !== message.client.user.id || !source.id)
    return files;
  const nearby = await message.channel.messages.fetch({ around: source.id, limit: total * 2 + 1 });
  const messages = [...nearby.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  const index = messages.findIndex(item => item.id === source.id);
  const ordered = messages.slice(index - number + 1, index - number + 1 + total);
  if (index < 0 || index - number + 1 < 0 || ordered.length !== total || ordered.some((item, i) => {
    const attachments = [...(item.attachments?.values() ?? [])];
    const match = attachments.length === 1 && backupPart.exec(attachments[0].name || "");
    return item.author?.id !== message.client.user.id || !match ||
      Number(match[1]) !== i + 1 || Number(match[2]) !== total ||
      item.content !== `Database backup part ${i + 1}/${total}. Keep all parts together.`;
  })) throw new DatabaseReadError("Backup messages are missing or interrupted. Upload the complete set in DM.");
  return ordered.map(item => [...item.attachments.values()][0]);
}

async function readDatabaseBackup(files) {
  if (!files.length) throw new DatabaseReadError("Attach a JSON or gzip backup, or reply to its message.");
  if (files.length > DB_READ_PARTS || files.some((f) => f.size > DB_EXPORT_BYTES))
    throw new DatabaseReadError(`Use up to ${DB_READ_PARTS} parts of at most 8 MiB each.`);
  let compressed = false, ordered = files;
  if (files.length === 1 && /\.json(?:\.gz)?$/i.test(files[0].name || "")) {
    compressed = /\.gz$/i.test(files[0].name);
  } else {
    const parts = files.map((file) => ({ file, match: backupPart.exec(file.name || "") }));
    if (parts.some(({ match }) => !match || Number(match[2]) !== files.length))
      throw new DatabaseReadError("Backup parts are missing or the file format is not recognized.");
    parts.sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
    if (parts.some(({ match }, i) => Number(match[1]) !== i + 1))
      throw new DatabaseReadError("Backup parts are duplicated or out of sequence.");
    ordered = parts.map(({ file }) => file);
    compressed = true;
  }
  const chunks = [];
  try {
    let downloaded = 0;
    for (const file of ordered) {
      const chunk = await discordAttachment(file.url, DB_EXPORT_BYTES);
      downloaded += chunk.length;
      if (downloaded > DB_READ_BYTES + 1024 * 1024)
        throw new DatabaseReadError("The compressed backup exceeds the supported size.");
      chunks.push(chunk);
    }
  } catch (e) {
    if (e instanceof DatabaseReadError) throw e;
    throw new DatabaseReadError("Couldn't download the attachment. Upload it again in DM and retry.");
  }
  let bytes = Buffer.concat(chunks);
  if (compressed) {
    try { bytes = await unzipDb(bytes, { maxOutputLength: DB_READ_BYTES }); }
    catch { throw new DatabaseReadError("The gzip file is damaged or exceeds 128 MiB when decompressed."); }
  }
  let content;
  try { content = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")); }
  catch { throw new DatabaseReadError("The backup is not valid JSON."); }
  if (content?.schemaVersion === 1 && /^\d{15,20}$/.test(content.guildId) && recordObject(content.data?.guild) &&
      recordObject(content.data?.afk)) {
    return { state: normalizeDb({ guilds: { [content.guildId]: content.data.guild }, afk: content.data.afk }), extras: { sourceBackup: content } };
  }
  const state = content?.schemaVersion === 2 ? content.data : content;
  if (!recordObject(state?.guilds) || !recordObject(state?.afk) || !Object.values(state.guilds).every(recordObject)) {
    throw new DatabaseReadError("This is not a recognized bot backup.");
  }
  const extras = content?.schemaVersion === 2
    ? Object.fromEntries(Object.entries(content).filter(([key]) => key !== "schemaVersion" && key !== "data"))
    : {};
  return { state, extras };
}

async function databaseAttachments(state, extras = {}, requireReadable = false) {
  const bytes = Buffer.from(JSON.stringify({ ...extras, schemaVersion: 2, exportedAt: extras.exportedAt ?? new Date().toISOString(), data: state }));
  if (requireReadable && bytes.length > DB_READ_BYTES)
    throw new DatabaseRestoreError("The safety backup exceeds the restore size limit. No data was changed.");
  if (bytes.length <= DB_EXPORT_BYTES) return [new AttachmentBuilder(bytes, { name: "xx-db.json" })];
  const compressed = await zipDb(bytes);
  const parts = Math.ceil(compressed.length / DB_EXPORT_BYTES);
  if (requireReadable && (parts > DB_READ_PARTS || compressed.length > DB_READ_BYTES + 1024 * 1024))
    throw new DatabaseRestoreError("The safety backup exceeds the restore size limit. No data was changed.");
  if (parts === 1) return [new AttachmentBuilder(compressed, { name: "xx-db.json.gz" })];
  const pad = (i) => String(i).padStart(3, "0");
  return Array.from({ length: parts }, (_, i) => new AttachmentBuilder(
    compressed.subarray(i * DB_EXPORT_BYTES, (i + 1) * DB_EXPORT_BYTES),
    { name: `xx-db.json.gz.part-${pad(i + 1)}-of-${pad(parts)}` },
  ));
}

// A spreadsheet-friendly index of all XP entries. The JSON file contains the
// original values; never resolve names through Discord while reading a backup.
function xpReadCsv(state) {
  const csvCell = (value) => {
    let text = String(value ?? "");
    if (/^\s*[=+@-]|^[\t\r]/.test(text)) text = "'" + text;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = [["guild_id", "user_id", "total_xp", "level", "progress_xp", "next_level_xp", "last_xp_timestamp_ms"].join(",")];
  for (const [guildId, guild] of Object.entries(state.guilds)) {
    if (!recordObject(guild.xp)) continue;
    const {levelOf,need}=progression(guild);
    for (const [userId, record] of Object.entries(guild.xp)) {
      const total = xpTotal(record?.total);
      const calculated = total === null ? null : levelOf(total);
      lines.push([guildId, userId, record?.total, calculated?.level, calculated?.into,
        calculated ? need(calculated.level) : "", record?.last].map(csvCell).join(","));
    }
  }
  return Buffer.from(lines.join("\r\n") + "\r\n", "utf8");
}

async function inspectionAttachments(state) {
  const input = xpReadCsv(state);
  const compressed = input.length > DB_EXPORT_BYTES ? await zipDb(input) : input;
  const suffix = input.length > DB_EXPORT_BYTES ? ".csv.gz" : ".csv";
  const total = Math.ceil(compressed.length / DB_EXPORT_BYTES);
  const pad = (n) => String(n).padStart(3, "0");
  return Array.from({ length: total }, (_, i) => new AttachmentBuilder(
    compressed.subarray(i * DB_EXPORT_BYTES, (i + 1) * DB_EXPORT_BYTES),
    { name: `xx-db-xp${suffix}${total > 1 ? `.part-${pad(i + 1)}-of-${pad(total)}` : ""}` },
  ));
}

// Database data is keyed by Discord server ID. Report positive XP separately:
// zero and invalid totals do not appear on the leaderboard.
function databaseXpSummary(state) {
  return Object.entries(state.guilds).map(([id, guild]) => {
    const rows = recordObject(guild.xp) ? Object.values(guild.xp) : [];
    let positive = 0, invalid = 0;
    for (const row of rows) {
      const total = xpTotal(row?.total);
      if (total === null) invalid++;
      else if (total > 0) positive++;
    }
    return { id, records: rows.length, positive, invalid };
  });
}

function restoredXpMatches(expected, actual) {
  const expectedIds = Object.keys(expected.guilds).sort(), actualIds = Object.keys(actual.guilds).sort();
  if (!require("node:util").isDeepStrictEqual(expectedIds, actualIds)) return false;
  for (const id of expectedIds) {
    const left = expected.guilds[id].xp ?? {}, right = actual.guilds[id].xp ?? {};
    if (!recordObject(left) || !recordObject(right)) return false;
    const leftIds = Object.keys(left).sort(), rightIds = Object.keys(right).sort();
    if (!require("node:util").isDeepStrictEqual(leftIds, rightIds)) return false;
    for (const userId of leftIds) {
      const a = xpTotal(left[userId]?.total), b = xpTotal(right[userId]?.total);
      if (a !== b || (a === null && !require("node:util").isDeepStrictEqual(left[userId]?.total, right[userId]?.total))) return false;
    }
  }
  return true;
}

async function currentDatabaseBackup() {
  if (!postgres) return { state: structuredClone(db), extras: {} };
  return queueDb(async () => {
    const logical = structuredClone(db), storage = await postgres.exportSnapshot();
    logical.xpLedger = [...(logical.xpLedger || []), ...storage.tables.xp_ledger];
    for (const { guild_id, payload } of storage.tables.level_announcement_outbox) {
      const g = (logical.guilds[guild_id] ??= {});
      (g.pendingLevelAnnouncements ??= []).push(typeof payload === "string" ? JSON.parse(payload) : payload);
    }
    return { state: logical, extras: { postgresSnapshot: { version: 1, jsonColumns: "text", ...storage } } };
  });
}

async function sendDatabaseBackup(author, state, extras, allow, requireReadable = false) {
  const files = await databaseAttachments(state, extras, requireReadable);
  for (let i = 0; i < files.length; i++) await author.send({
    content: files.length === 1 ? "Complete bot database backup." :
      `Database backup part ${i + 1}/${files.length}. Keep all parts together.`,
    files: [files[i]], allowedMentions: allow,
  });
}

function matchingSnapshot(state, snapshot) {
  const logical = structuredClone(state), physical = snapshotState(snapshot);
  for (const value of [logical, physical]) {
    value.xpLedger ??= [];
    for (const guild of Object.values(value.guilds)) initializeGuild(guild);
  }
  return require("node:util").isDeepStrictEqual(logical, physical);
}

async function restoreDatabase(message, state, extras, allow) {
  if (draining) throw new DatabaseRestoreError("The bot is already stopping or restoring.");
  if (Object.keys(state.guilds).some(id => !/^\d{1,20}$/.test(id)))
    throw new DatabaseRestoreError("The backup contains an invalid server ID. No data was changed.");
  if (extras.postgresSnapshot && (!postgres || !matchingSnapshot(state, extras.postgresSnapshot)))
    throw new DatabaseRestoreError("The backup's logical data and PostgreSQL snapshot do not match, or the storage type is different. No data was changed.");
  draining = true;
  let committed = false, available = true;
  try {
    for (const timer of stickyTimers.values()) clearTimeout(timer);
    stickyTimers.clear();
    let timeout;
    try {
      await Promise.race([
        (async () => {
          await Promise.allSettled([voiceWork, ...[...inflight].filter(([, original]) => original !== message).map(([job]) => job),
            ...xpJobs.values(), ...rewardMemberJobs.values(), ...levelAnnouncementJobs.values(), ...boostUpdates.values()]);
          while (boosterJobs.size || rosterRuns.size || rewardRuns.size || stickySending.size)
            await new Promise(resolve => setTimeout(resolve, 50));
          await durable();
        })(),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new DatabaseRestoreError("Ongoing activity did not finish; retry later. No data was changed.")), 120000); }),
      ]);
    } finally { clearTimeout(timeout); }
    if (postgres && await postgres.hasUnmanagedTables())
      throw new DatabaseRestoreError("This database contains tables absent from the bot backup. No data was changed; use a complete PostgreSQL backup to restore the whole database.");
    const before = await currentDatabaseBackup();
    if (before.extras.postgresSnapshot && !matchingSnapshot(before.state, before.extras.postgresSnapshot))
      throw new DatabaseRestoreError("Current logical state and PostgreSQL snapshot differ; no data was changed. Retry after saving ongoing changes.");
    // A failed or partial DM delivery always prevents the restore.
    try { await sendDatabaseBackup(message.author, before.state, before.extras, allow, true); }
    catch (error) {
      if (error instanceof DatabaseRestoreError) throw error;
      throw new DatabaseRestoreError("Couldn't send the safety backup by DM. No data was changed.");
    }
    if (postgres) {
      // A lost connection during COMMIT can leave the result unknown. Reopen
      // the store even on failure so old in-memory data cannot overwrite it.
      committed = true;
      available = false;
      let restoreError;
      try {
        if (extras.postgresSnapshot) await postgres.restoreSnapshot(extras.postgresSnapshot);
        else await postgres.restoreLogical(state);
      } catch (error) { restoreError = error; console.error("[db restore transaction]", error.code || error.name); }
      try {
        await postgres.close();
        postgres = await openPostgres(process.env.DATABASE_URL, readFileDb, { onLost: () => { client.destroy(); process.exit(1); } });
        db = normalizeDb(postgres.data);
      } catch (error) {
        console.error("[db restore reconnect]", error.code || error.name);
        throw new DatabaseRestoreError("The restore outcome is uncertain and the bot could not reload the database; it will restart. Keep the safety backup.");
      }
      available = true;
      dirty = false;
      rosterReady.clear();
      rosterVersion.clear();
      clearRankCache();
      if (restoreError) throw new DatabaseRestoreError("The restore could not be confirmed. The bot reloaded the database; check its state and keep the safety backup.");
    } else {
      const tmp = DB_PATH + ".tmp";
      try {
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flush: true });
        fs.renameSync(tmp, DB_PATH);
      } catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
      db = structuredClone(state);
      committed = true;
    }
    dirty = false;
    resetConfirmations.clear();
    clearRankCache();
    if (!restoredXpMatches(state, db))
      throw new DatabaseRestoreError("The backup was applied, but XP verification failed. Keep the safety backup and check the database before retrying.");
    return databaseXpSummary(db);
  } finally {
    if (!committed || available) {
      draining = false;
      if (committed && postgres) for (const guild of client.guilds.cache.values())
        void refreshRoster(guild).catch(error => console.error("[restore roster]", error.code || error.name));
    }
    else if (IS_ENTRYPOINT) setTimeout(() => process.exit(1), 1000);
  }
}

def("db", null, async (m, args, prefix) => {
  const app=m.client?.application ?? client.application;
  if (!isBotOwner(m.author.id,app) && !isBotOwner(m.author.id,await resolveOwnerApplication(app)))
    return say(m, "Only the bot owner can use this command.");
  const action = args[0]?.toLowerCase();
  if (args.length !== 1 || !["export", "read", "inspect"].includes(action)) {
    return say(m, `Use \`${prefix}db export\`, \`${prefix}db inspect\` or \`${prefix}db read\` with a backup in DM.`);
  }
  const allow = { parse: [], repliedUser: false };
  let state = db, extras = {};
  const attached = action !== "export" && Boolean(m.attachments?.size || m.reference?.messageId);
  if (action === "read" && !attached) return say(m, "Attach the backup in DM to replace the bot database.");
  if (attached) {
    if (m.guild) return say(m, `Upload the backup and run \`${prefix}db ${action}\` in a DM with the bot; backups can contain private data from multiple servers.`);
    try {
      const source = m.attachments?.size ? m : await m.fetchReference();
      const files = m.attachments?.size ? [...source.attachments.values()] : await referencedBackupFiles(m, source);
      ({ state, extras } = await readDatabaseBackup(files));
    } catch (e) {
      const detail = e instanceof DatabaseReadError ? e.message : "Couldn't access the referenced message. Attach the backup directly in DM.";
      return say(m, `Couldn't read that backup. ${detail}`);
    }
  }
  if (action === "read") {
    try {
      const summary = await restoreDatabase(m, state, extras, allow);
      const count = summary.reduce((sum, guild) => sum + guild.records, 0);
      return say(m, `Database replaced. The previous database backup was sent above. Restored ${count} XP records across ${summary.length} servers. Use \`${prefix}db inspect\` to see server IDs and XP counts.`);
    } catch (e) {
      console.error("[db restore]", e.code || e.name);
      if (e instanceof DatabaseRestoreError) return say(m, e.message);
      return say(m, "Couldn't complete the restore. Check the backup and the bot logs; keep the backup sent above if present.");
    }
  }
  let preparing = true;
  try {
    if (postgres && !attached) ({ state, extras } = await currentDatabaseBackup());
    if (action === "export") {
      preparing = false;
      await sendDatabaseBackup(m.author, state, extras, allow);
    } else {
      // The files and counts must describe the same point in time even if XP
      // arrives while compression or DM delivery is in progress.
      state = structuredClone(state);
      const guilds = Object.values(state.guilds), xp = databaseXpSummary(state);
      const count = (key) => guilds.reduce((sum, g) => sum + Object.keys(g?.[key] ?? {}).length, 0);
      const serverLines = xp.filter(guild => guild.records).sort((a, b) => b.positive - a.positive || a.id.localeCompare(b.id));
      const serverSummary = serverLines.slice(0, 10).map(guild =>
        `${/^\d{1,20}$/.test(guild.id) ? guild.id : "Invalid server ID"}: ${guild.positive} with XP / ${guild.records} records${guild.invalid ? ` (${guild.invalid} invalid)` : ""}`);
      if (serverLines.length > 10) serverSummary.push(`…and ${serverLines.length - 10} other servers with XP records.`);
      const report = await inspectionAttachments(state);
      // Include the complete data, including fields unknown to the XP report.
      const json = await databaseAttachments(state, extras);
      preparing = false;
      await m.author.send({ content: [
        attached ? "Database backup summary" : `Current bot database · ${postgres ? "PostgreSQL" : "JSON file"}`,
        `Servers: ${guilds.length}`, `XP records: ${xp.reduce((sum, guild) => sum + guild.records, 0)}`, `Moderation cases: ${count("cases")}`,
        `AFK records: ${Object.keys(state.afk).length}`,
        ...(serverSummary.length ? ["XP by server (server ID: positive / records):", ...serverSummary] : ["No server has XP records."]),
        "Next: XP report and complete data. Levels are calculated using this bot's formula. No database changes made.",
      ].join("\n"), allowedMentions: allow });
      for (const file of [...report, ...json]) {
        await m.author.send({ content: `Read-only inspection: ${file.name}`, files: [file], allowedMentions: allow });
      }
    }
  } catch (e) {
    console.error("[db delivery]", e.code || e.name);
    if (preparing) return say(m, "Couldn't prepare the database report. Check the bot's Railway logs and retry. No database changes were made.");
    return say(m, "Couldn't complete DM delivery. Enable DMs and retry. Any partial export is incomplete.");
  }
  if (m.guild) return say(m, "Sent by DM.");
});

// ---- utility
// "56s", "5m 12s", "2h 3m", "1d 4h"
function afkFor(ms) {
  const s = Math.max(1, Math.floor(ms / 1000));
  const u = [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];
  const i = u.findIndex(([, n]) => s >= n);
  const [l, n] = u[i], a = Math.floor(s / n), nx = u[i + 1];
  const b = nx ? Math.floor((s % n) / nx[1]) : 0;
  return `${a}${l}` + (b ? ` ${b}${nx[0]}` : "");
}
def("afk", null, async (m, a) => {
  const reason = a.join(" ").slice(0, 100) || "afk";
  db.afk[`${m.guild.id}-${m.author.id}`] = { reason, at: Date.now() };
  save();
  return say(m, "you're now afk.");
});
// Cache by the CDN URL, so changing the avatar naturally changes its color.
const avatarColors = new Map();
async function avatarEmbedColor(url) {
  const cached = avatarColors.get(url);
  if (cached && Date.now() - cached.at < 600_000) return cached.value;
  const entry = { at: Date.now() };
  entry.value = (async () => {
    try {
      const image = await loadImage(await discordAttachment(url, 2 * 1024 * 1024, 2500));
      const canvas = createCanvas(32, 32), ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0, 32, 32);
      const pixels = ctx.getImageData(0, 0, 32, 32).data;
      const buckets = new Map();
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b, a] = pixels.subarray(i, i + 4);
        if (a < 128) continue;
        const key = (r >> 4) << 8 | (g >> 4) << 4 | (b >> 4);
        const bucket = buckets.get(key) || { weight: 0, r: 0, g: 0, b: 0 };
        bucket.weight += a; bucket.r += r * a; bucket.g += g * a; bucket.b += b * a;
        buckets.set(key, bucket);
      }
      let best;
      for (const bucket of buckets.values()) if (!best || bucket.weight > best.weight) best = bucket;
      if (!best) return null;
      return Math.round(best.r / best.weight) << 16 |
        Math.round(best.g / best.weight) << 8 | Math.round(best.b / best.weight);
    } catch {
      return null;
    }
  })();
  avatarColors.set(url, entry);
  if (avatarColors.size > 300) avatarColors.delete(avatarColors.keys().next().value);
  const color = await entry.value;
  if (color === null && avatarColors.get(url) === entry) avatarColors.delete(url);
  return color;
}
def(["avatar", "av"], null, async (m, a) => {
  const user = a[0] ? await getUser(m, a[0]) : m.author;
  if (!user) return say(m, "couldn't find that user");
  const url = (ext) => user.displayAvatarURL({ extension: ext, size: 1024, forceStatic: true });
  const link = (label, ext) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url(ext));
  const row = new ActionRowBuilder().addComponents(...(user.avatar ? [link("PNG", "png"), link("JPG", "jpg"), link("WEBP", "webp")] : [link("PNG", "png")]));
  const options = { components: [row], allowedMentions: { parse: [], repliedUser: false } };
  const me = m.guild.members.me;
  if (me && m.channel.permissionsFor?.(me)?.has(P.EmbedLinks) === false) {
    return m.reply({ ...options, content: `<${url("png")}>` });
  }
  const colorUrl = user.displayAvatarURL({ extension: "png", size: 128, forceStatic: true });
  const color = await avatarEmbedColor(colorUrl) ?? 0xd6c7b5;
  return m.reply({ ...options, embeds: [{ color, image: { url: url("png") } }] });
});
function replySnipe(m, name, body, at, suffix = "") {
  return m.reply({ content: `**${name}** · <t:${Math.floor(at / 1000)}:R>${suffix}\n${body}`.slice(0, 2000),
    flags: 4, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
}
def(["snipe", "s"], null, async (m, a) => {
  if (safetyMode(m.channel,G(m.guild.id).antiminor)) return say(m,"nothing to snipe");
  const n = Math.max(parseInt(a[0], 10) || 1, 1);
  const s = snipes.del.get(m.channel.id)?.[n - 1];
  if (!s) return say(m, "nothing to snipe");
  return replySnipe(m, s.author, s.content, s.at);
});
def(["reactionsnipe", "rsnipe", "rs"], null, async (m, a) => {
  const n = Math.max(parseInt(a[0], 10) || 1, 1);
  const s = snipes.react.get(m.channel.id)?.[n - 1];
  if (!s) return say(m, "nothing to snipe");
  return replySnipe(m, s.user, `${s.emoji} removed from [a message](${s.url})`, s.at);
});
def(["editsnipe", "esnipe", "es"], null, async (m, a) => {
  if (safetyMode(m.channel,G(m.guild.id).antiminor)) return say(m,"nothing to snipe");
  const n = Math.max(parseInt(a[0], 10) || 1, 1);
  const s = snipes.edit.get(m.channel.id)?.[n - 1];
  if (!s) return say(m, "nothing to snipe");
  return replySnipe(m, s.author, s.before, s.at, ` · original text ${n}/${snipes.edit.get(m.channel.id).length}`);
});
def(["clearsnipes", "cs"], P.ManageMessages, async (m) => {
  for (const map of Object.values(snipes)) map.delete(m.channel.id);
  say(m, "cleared all snipes in this channel");
});
function joinText(cfg, mem) {
  const vars = { user: `<@${mem.id}>`, username: mem.user.username, server: mem.guild.name, count: String(mem.guild.memberCount ?? "") };
  return String(cfg.message).replace(/\{(user|username|server|count)\}/g, (_, key) => vars[key]);
}

function joinChannelError(m, ch) {
  if (!ch?.isSendable?.()) return "choose a channel that can receive messages";
  return checkChannel(m, ch, ["ViewChannel", ch.isThread?.() ? "SendMessagesInThreads" : "SendMessages"]);
}
async function fetchJoinChannel(guild, id) {
  return guild.channels.cache.get(id) ?? await guild.channels.fetch?.(id);
}
// migrates the old single `channelId` into the new `channelIds` list
function pjCfg(gid) {
  const c = G(gid).pingOnJoin;
  if (!Array.isArray(c.channelIds)) c.channelIds = [];
  if (c.channelId) { if (!c.channelIds.includes(c.channelId)) c.channelIds.push(c.channelId); delete c.channelId; save(); }
  if (typeof c.card !== "boolean") c.card = true;
  if (typeof c.ghost !== "boolean") c.ghost = false;
  return c;
}
async function welcomeImage(mem) {
  const n = mem.guild.memberCount ?? 0;
  return renderCard({
    eyebrow: "Welcome", title: mem.displayName || mem.user.username, icon: mem.user.username,
    iconUrl: mem.user.displayAvatarURL({ extension: "png", size: 256 }),
    badge: "NEW MEMBER", tone: "good", glow: true, bannerUrl: guildBanner(mem.guild),
    blocks: [{ label: "Server", value: mem.guild.name }, { label: "Member", value: "#" + n }],
    footL: mem.guild.name, footR: "member #" + n,
  });
}
// Ghost mode deletes the welcome itself after it pings the new member.
async function runPingOnJoin(mem, cfg) {
  const ids = [...new Set(cfg.channelIds)];
  const res = { sent: [], failed: [], plain: [], ghostLeft: [] };
  if (!ids.length) return res;
  const mention = `<@${mem.id}>`;
  const text = joinText(cfg, mem).slice(0, 2000);
  const plainPing = text.includes(mention) || text.includes(`<@!${mem.id}>`) ? text : `${mention} ${text}`.slice(0, 2000);
  const allowedMentions = { parse: [], users: [mem.id] };
  let card;
  await Promise.all(ids.map(async (id) => {
    try {
      const ch = await fetchJoinChannel(mem.guild, id);
      if (!ch?.isSendable?.()) {
        console.warn("[pingonjoin]", id, "channel unavailable");
        res.failed.push(id);
        return;
      }
      const me = mem.guild.members.me;
      const needsCard = cfg.card && (!me || ch.permissionsFor?.(me)?.has(P.AttachFiles));
      const buf = needsCard ? await (card ??= welcomeImage(mem).catch((e) => {
        console.error("[pingonjoin card]", e.code || e.name);
        return null;
      })) : null;
      const payload = { content: plainPing, allowedMentions };
      let welcome;
      if (buf) {
        try { welcome = await ch.send({ ...payload, files: [new AttachmentBuilder(buf, { name: "welcome.png" })] }); }
        catch (e) {
          // Discord declined the attachment. Retry as text, preserving the ping.
          if (![50013, 40005].includes(e.code)) throw e;
          welcome = await ch.send(payload);
          res.plain.push(id);
        }
      } else {
        welcome = await ch.send(payload);
        if (cfg.card) res.plain.push(id);
      }
      res.sent.push(id);
      if (cfg.ghost) {
        try { await welcome.delete(); }
        catch (e) {
          if (e.code === 10008) return;
          console.warn("[pingonjoin ghost cleanup]", id, e.code || e.name);
          res.ghostLeft.push(id);
        }
      }
    } catch (e) { console.error("[pingonjoin]", id, e.code || e.name); res.failed.push(id); }
  }));
  return res;
}
const pjToggle = (s) => {
  const v = String(s || "").toLowerCase();
  if (["on", "enable", "enabled", "yes", "true"].includes(v)) return true;
  if (["off", "disable", "disabled", "no", "false"].includes(v)) return false;
};
def(["pingonjoin", "joinping", "welcomeping"], P.ManageGuild, async (m, a, p) => {
  const cfg = pjCfg(m.guild.id);
  if ((a[0] || "").toLowerCase() === "status" && a[1]) a = a.slice(1);
  const sub = (a[0] || "status").toLowerCase();
  const U = "pingonjoin [on|off|channel #ch…|channel remove #ch|message <text|reset>|card <on|off>|ghost <on|off>|test]";
  if (sub === "on" || sub === "enable") {
    if (!cfg.channelIds.length) return err(m, `set a channel first: ${p}pingonjoin channel #channel`);
    const channels = await Promise.all(cfg.channelIds.map((id) => fetchJoinChannel(m.guild, id).catch(() => null)));
    if (!channels.some((ch) => !joinChannelError(m, ch))) {
      return err(m, "i can't post in any configured welcome channel. Check the channels and permissions first.");
    }
    cfg.enabled = true; save(); return ok(m, "ping on join **enabled**");
  }
  if (sub === "off" || sub === "disable") { cfg.enabled = false; save(); return ok(m, "ping on join **disabled**"); }
  if (sub === "channel" || sub === "channels") {
    let rest = a.slice(1), mode = "add";
    const w = (rest[0] || "").toLowerCase();
    if (["remove", "delete", "del", "rm"].includes(w)) { mode = "remove"; rest = rest.slice(1); }
    else if (w === "add") rest = rest.slice(1);
    else if (w === "clear" || w === "reset") { cfg.channelIds = []; cfg.enabled = false; save(); return ok(m, "all channels removed — ping on join **disabled**"); }
    if (!rest.length) return usage(m, p, mode === "remove" ? "pingonjoin channel remove <#channel>" : "pingonjoin channel <#channel…>");
    const picked = new Set();
    for (const tok of rest) {
      const inputId = idOf(tok);
      const ch = mode === "add" && inputId ? await fetchJoinChannel(m.guild, inputId).catch(() => null) : getChannel(m, tok);
      const id = ch?.id || (mode === "remove" ? inputId : "");
      if (!id) return err(m, `couldn't find ${tok}`);
      if (mode === "add") { const bad = joinChannelError(m, ch); if (bad) return err(m, bad); }
      picked.add(id);
    }
    if (mode === "remove") {
      const gone = cfg.channelIds.filter((id) => picked.has(id));
      if (!gone.length) return err(m, "that channel isn't in the list");
      cfg.channelIds = cfg.channelIds.filter((id) => !picked.has(id));
      if (!cfg.channelIds.length) cfg.enabled = false;
      save(); return ok(m, `removed ${gone.map((id) => `<#${id}>`).join(" ")}${cfg.channelIds.length ? "" : " — no channels left, ping on join **disabled**"}`);
    }
    const next = [...new Set([...cfg.channelIds, ...picked])];
    if (next.length > 10) return err(m, "you can set up to 10 channels");
    cfg.channelIds = next;
    save(); return ok(m, `new members will be pinged in ${cfg.channelIds.map((id) => `<#${id}>`).join(" ")}`);
  }
  if (sub === "message") {
    const t = a.slice(1).join(" ").slice(0, 500);
    if (!t) return usage(m, p, "pingonjoin message <text|reset>");
    cfg.message = t.toLowerCase() === "reset" ? DEFAULTS().pingOnJoin.message : t; save();
    return ok(m, "welcome message updated — variables: {user} {username} {server} {count}");
  }
  if (sub === "card" || sub === "ghost") {
    const v = pjToggle(a[1]);
    if (v === undefined) return usage(m, p, `pingonjoin ${sub} <on|off>`);
    cfg[sub] = v; save();
    return ok(m, sub === "card" ? `image card **${v ? "on" : "off"}**` : `ghost ping **${v ? "on" : "off"}** — ${v ? "the entire welcome is deleted after sending" : "the welcome stays in the channel"}`);
  }
  if (sub === "test") {
    if (!cfg.channelIds.length) return err(m, `set a channel first: ${p}pingonjoin channel #channel`);
    const r = await runPingOnJoin(m.member, cfg);
    const channels = (ids) => ids.map((id) => m.guild.channels.cache.has(id) ? `<#${id}>` : `channel ${id}`).join(" ");
    if (!r.sent.length) return err(m, `couldn't send in ${channels(r.failed) || "any channel"} — check my permissions there`);
    const removed = cfg.ghost ? r.sent.filter((id) => !r.ghostLeft.includes(id)) : [];
    return ok(m, [`sent a test welcome in ${channels(r.sent)}`,
      removed.length && `test welcome deleted in ${channels(removed)}`,
      r.failed.length && `unavailable: ${channels(r.failed)}`,
      r.plain.length && `text only (card unavailable): ${channels(r.plain)}`,
      r.ghostLeft.length && `couldn't delete the test welcome in ${channels(r.ghostLeft)}`,
    ].filter(Boolean).join("\n"));
  }
  if (sub !== "status") return usage(m, p, U);
  const prev = joinText(cfg, m.member).replaceAll(`<@${m.author.id}>`, () => m.author.username);
  return sendCard(m, { eyebrow: "Ping on join", badge: cfg.enabled ? "ENABLED" : "DISABLED", tone: cfg.enabled ? "good" : "bad", glow: true,
    footL: p + "pingonjoin", footR: cfg.enabled ? "active" : "paused", blocks: [
    { label: "Channels", value: cfg.channelIds.length ? cfg.channelIds.map((id) => chLabel(m, id)).join(" ") : "not set" },
    { label: "Image card", value: cfg.card ? "on" : "off" },
    { label: "Ghost ping", value: cfg.ghost ? "on" : "off" },
    { label: "Message", value: await plain(m, prev) },
  ] });
});
// ---- study: learn from the minor-detection logs of ANY bot (embeds or image cards)
//  ,study [#log-channel ...] [limit] [sample] [noocr]
//  - reads the log channel history, extracts flagged text / rule / user (OCR for image cards, needs: npm i tesseract.js)
//  - the outcome (banned / ignored) is read from the log message itself (footer, status line, OCR of the card) — NOT from the audit log, which is wrong for old cases
//  - replays your current minorCheck() on every logged text to show what it would still flag / miss
const STUDY_MINORISH = /minor|under\s?-?age|too young|\bage\b|\b1[0-7]\s?(?:y\.?o\.?|yo|yrs?|years?)\b|csam|\bchild\b/i;
const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""').replace(/\r?\n/g, " | ")}"`;
const clip = (s, n) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
// reads the mod's decision from the log message (what the mod pressed), ignoring the flagged text itself
const VERDICT_BAN = /\b(?:banned|bannat[oa]|ban applied|already banned)\b(?:\s+(?:by|da)\s+(\S+))?/gi;
const VERDICT_IGN = /\b(?:ignored|ignorat[oa]|dismissed|false positive|marked (?:as )?safe|cleared)\b(?:\s+(?:by|da)\s+(\S+))?/gi;
const VERDICT_LAB = /\b(?:status|action|outcome|result|verdict|decision|azione|stato|esito)\s*[:\-–]\s*(ban\w*|ignor\w*|dismiss\w*)(?:\s+(?:by|da)\s+(\S+))?/gi;
function parseVerdict(raw, flagged) {
  let t = String(raw || "");
  if (flagged && flagged.length > 3) t = t.split(flagged).join(" "); // the user's own words must never count
  t = t.replace(/```[\s\S]*?```/g, " ");
  const hits = [];
  for (const [re, kind] of [[VERDICT_BAN, "banned"], [VERDICT_IGN, "ignored"]])
    for (const x of t.matchAll(re)) hits.push({ i: x.index, kind, by: (x[1] || "").replace(/[.,;:!)]+$/, "") });
  for (const x of t.matchAll(VERDICT_LAB)) hits.push({ i: x.index, kind: /^ban/i.test(x[1]) ? "banned" : "ignored", by: (x[2] || "").replace(/[.,;:!)]+$/, "") });
  if (!hits.length) return { verdict: "", verdictBy: "", logAction: "" };
  hits.sort((a, b) => a.i - b.i);
  const h = hits[hits.length - 1]; // the footer / final status is the last thing written on the card
  return { verdict: h.kind, verdictBy: h.by, logAction: h.kind + (h.by ? " by " + h.by : "") };
}
// card images have no code block / "message:" label: rebuild the flagged text from the OCR lines, dropping the card chrome
const OCR_CHROME = /^\W*(?:minor|detected|alert|user|channel|reason|rule|trigger|matched|pattern|filter|motivo|id\b|banned|ignored|ban\b|ignore\b|status|action|today|yesterday|\d{1,2}[:\/]\d{2}|[\d\s]{17,})/i;
function ocrFlagged(ocr) {
  return String(ocr || "").split(/\n+/).map((l) => l.trim()).filter((l) => l.length > 3 && !OCR_CHROME.test(l)).join(" ").slice(0, 800);
}
// the "ANTI-MINOR • DETECTION" card: header (name + ID) / FLAGGED MESSAGE <text> / REASON <value on next line> / footer (#channel  # guild)
function parseCardOcr(ocr) {
  const lines = String(ocr || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const iF = lines.findIndex((l) => /flagg?ed\s*mess/i.test(l));
  if (iF < 0) return null;
  const iR = lines.findIndex((l, i) => i > iF && /^r[e3]ason\b/i.test(l));
  const footer = (l) => /^[#H]\s?[A-Z]/.test(l) && l.length < 40 && /^#/.test(l);
  const text = lines.slice(iF + 1, iR < 0 ? undefined : iR).filter((l) => !footer(l)).join(" ").trim();
  let rule = "";
  if (iR >= 0) {
    const inline = lines[iR].replace(/^r[e3]ason\b[\s:\-–]*/i, "").trim();
    const after = [];
    for (const l of lines.slice(iR + 1)) { if (footer(l)) break; after.push(l); if (after.length >= 2) break; }
    rule = [inline, ...after].filter(Boolean).join(" ").trim();
  }
  const idm = /\b[I1l]D\s*[:\-]?\s*(\d{15,20})/.exec(lines.join("\n")) || /\b(\d{17,20})\b/.exec(lines.join("\n"));
  const iId = idm ? lines.findIndex((l) => l.includes(idm[1])) : -1;
  const name = iId > 0 ? lines[iId - 1].replace(/^[^\w]+/, "").trim() : "";
  return { text, rule, uid: idm?.[1] || "", name, sev: /\b(HIGH|MEDIUM|LOW)\b/.exec(lines.join(" "))?.[1] || "" };
}
// verdict (banned/ignored) comes from the message TEXT only. the card image is never used for it when we recognise the card
// layout, because the flagged text / "Banned keyword: …" reason inside it would trigger false verdicts.
function parseLog(raw, desc, ocr) {
  const card = ocr ? parseCardOcr(ocr) : null;
  const t = String(raw || "") + (ocr && !card ? "\n" + ocr : "");
  const code = /```(?:\w+\n)?([\s\S]*?)```/.exec(t)?.[1];
  const lab = /(?:^|\n)\s*(?:flagged\s+)?(?:message|content|text|msg|messaggio)\s*[:\-–]\s*([^\n][\s\S]{0,800}?)(?:\n\s*\n|\n[A-Za-z][A-Za-z ]{1,20}\s*[:\-–]|$)/i.exec(t)?.[1];
  let text = (code || lab || desc || "").trim();
  let conf = code || lab ? "high" : desc ? "medium" : "low";
  let rule = /(?:reason|rule|trigger(?:ed)?|matched|pattern|detected|filter|motivo)\s*[:\-–]\s*([^\n]{1,120})/i.exec(t)?.[1]?.trim() || "";
  if (card) { if (card.text) { text = card.text; conf = "high"; } if (card.rule) rule = card.rule; }
  else if (!text && ocr) { text = ocrFlagged(ocr); if (text) conf = "medium"; }
  return { text, conf, rule, card, ...parseVerdict(t, text) };
}
// walks buttons AND Components V2 (containers / text displays / media galleries) — cards are often V2 messages
function walkComps(list, texts, imgs, depth = 0) {
  for (const c of list || []) {
    if (!c || depth > 6) continue;
    const d = c.data || c;
    if (typeof d.content === "string" && d.content) texts.push(d.content);
    if (d.label) texts.push(`[button${d.disabled ? " disabled" : ""}] ${d.label}`);
    if (d.type === 12 || c.type === 12) for (const it of c.items || d.items || []) {
      const media = it?.media || it?.data?.media; const u = media?.proxyURL || media?.proxy_url || media?.url; if (u) imgs.push(u);
      const ds = it?.description || it?.data?.description; if (ds) texts.push(ds);
    }
    walkComps(c.components || d.components, texts, imgs, depth + 1);
    if (c.accessory || d.accessory) walkComps([c.accessory || d.accessory], texts, imgs, depth + 1);
  }
}
function msgTexts(msg, includeFooter = true) {
  const out = [];
  if (msg.content) out.push(msg.content);
  for (const e of msg.embeds || []) {
    const d = e.data || e;
    if (d.author?.name) out.push(d.author.name);
    if (d.title) out.push(d.title);
    if (d.description) out.push(d.description);
    for (const f of d.fields || []) out.push(`${f.name}: ${f.value}`);
    if (includeFooter && d.footer?.text) out.push(d.footer.text);
  }
  try { walkComps(msg.components, out, []); } catch {}
  return out;
}
const isImg = (x) => /^image\//.test(x.contentType || "") || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(x.name || x.url || "") || !!x.width;
function msgImages(msg, max = 3) {
  const urls = [...msg.attachments.values()].filter(isImg).map((x) => x.url);
  for (const e of msg.embeds || []) { const u = e.image?.proxyURL || e.data?.image?.proxy_url || e.image?.url || e.data?.image?.url; if (u) urls.push(u); }
  try { walkComps(msg.components, [], urls); } catch {}
  return [...new Set(urls)].slice(0, max);
}
// OCR: upscale + grayscale + invert dark cards (light text on dark bg is where tesseract fails) using the canvas lib already in use
async function cardForOcr(buf) {
  try {
    const img = await loadImage(buf);
    const sc = Math.min(3, Math.max(1, 1800 / img.width));
    const W = Math.round(img.width * sc), H = Math.round(img.height * sc);
    if (W * H > 24e6) return buf;
    const cv = createCanvas(W, H), cx = cv.getContext("2d");
    cx.drawImage(img, 0, 0, W, H);
    const id = cx.getImageData(0, 0, W, H), px = id.data;
    let sum = 0; const g = new Uint8Array(W * H);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) { g[j] = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) | 0; sum += g[j]; }
    const dark = sum / g.length < 128;
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      let v = dark ? 255 - g[j] : g[j];
      v = Math.max(0, Math.min(255, (v - 70) * 1.7));
      px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
    }
    cx.putImageData(id, 0, 0);
    return cv.toBuffer("image/png");
  } catch { return buf; }
}
async function makeOcr(say) {
  let T;
  try { T = require("tesseract.js"); }
  catch (e) {
    if (e.code !== "MODULE_NOT_FOUND") throw e;
    throw new Error('tesseract.js is not installed — add "tesseract.js": "^5.1.1" to dependencies in package.json and redeploy');
  }
  say?.("loading OCR…");
  const { code, langPath, gzip } = require("@tesseract.js-data/eng");
  return T.createWorker(code, T.OEM.LSTM_ONLY, {
    langPath: path.resolve(langPath, "../4.0.0_best_int"),
    gzip, cacheMethod: "none",
    errorHandler: (e) => console.error("[OCR]", String(e)),
  });
}
async function discordAttachment(url, max = 12 * 1024 * 1024, timeout = 10000) {
  const target = new URL(url);
  const hosts = /^(?:cdn\.discordapp\.com|media\.discordapp\.net|images-ext-[12]\.discordapp\.net)$/i;
  if (target.protocol !== "https:" || target.port || target.username || target.password || !hosts.test(target.hostname)) {
    throw new Error("attach the file directly in Discord");
  }
  const res = await fetch(target, { redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error(res.ok ? "attachment is too large" : `attachment HTTP ${res.status}`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    if (bytes > max) throw new Error("attachment is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}
async function ocrUrl(worker, url) {
  const buf = await discordAttachment(url);
  let text = (await worker.recognize(await cardForOcr(buf))).data.text || "";
  if (text.trim().length < 20) text += "\n" + ((await worker.recognize(buf)).data.text || ""); // fallback: untouched image
  return text;
}
async function pullHistory(ch, limit) {
  const out = []; let before;
  while (out.length < limit) {
    const batch = await ch.messages.fetch({ limit: Math.min(100, limit - out.length), before });
    if (!batch.size) break;
    out.push(...batch.values()); before = batch.last().id;
    if (batch.size < 100) break;
  }
  return out.reverse();
}
async function allBans(guild) {
  const map = new Map(); let after;
  for (let i = 0; i < 30; i++) {
    const page = await guild.bans.fetch({ limit: 1000, after, cache: false });
    if (!page.size) break;
    let max = 0n;
    for (const [id, b] of page) { map.set(id, b.reason || ""); if (BigInt(id) > max) max = BigInt(id); }
    after = String(max);
    if (page.size < 1000) break;
  }
  return map;
}
// other bot's rule -> is it already in this bot? banned cases we catch / miss, ignored cases we falsely flag
const ruleFam = (r) => String(r.ruleKey || r.rule || "").replace(/[“”„'"]/g, "").replace(/→/g, "->").replace(/\s+/g, " ").trim() || "(unknown rule)";
function ruleCoverage(rows) {
  const by = {};
  for (const r of rows) {
    if (r.outcome !== "banned" && r.outcome !== "ignored") continue;
    const s = (by[ruleFam(r)] ||= { banned: 0, caught: 0, ignored: 0, falseFlag: 0, laterBan: 0, disputed: 0 });
    if (r.outcome === "banned") { s.banned++; if (r.now) s.caught++; }
    else { s.ignored++; if (r.now) r.laterBan ? s.laterBan++ : r.disputed ? s.disputed++ : s.falseFlag++; }
  }
  return Object.entries(by).map(([rule, s]) => {
    const n = s.banned + s.ignored, prec = s.banned / n, missed = s.banned - s.caught, tags = [];
    if (s.falseFlag) tags.push(`FIX: we falsely flag ${s.falseFlag}`);
    if (s.disputed) tags.push(`regex valid (${s.disputed} ignored by some mods, others ban the same)`);
    if (missed >= 3 && prec >= 0.5) tags.push(`ADD: we miss ${missed} bans`);
    else if (prec < 0.25 && n >= 5) tags.push("skip: mods ignore it, don't add");
    if (!tags.length) tags.push(s.banned && s.caught >= 0.8 * s.banned ? "covered" : "-");
    return { rule, ...s, n, prec, label: tags.join(" • ") };
  }).sort((a, b) => b.n - a.n);
}
// mods that ignore (or ban) almost everything make "ignored" a weak signal
function modBias(rows) {
  const by = {};
  for (const r of rows) { if (!r.verdictBy || (r.outcome !== "banned" && r.outcome !== "ignored")) continue; const m = (by[r.verdictBy] ||= { banned: 0, ignored: 0 }); m[r.outcome]++; }
  return Object.entries(by).map(([mod, m]) => ({ mod, ...m, n: m.banned + m.ignored, rate: m.banned / (m.banned + m.ignored) })).filter((m) => m.n >= 5).sort((a, b) => a.rate - b.rate);
}
function studyStats(rows) {
  const by = {};
  for (const r of rows) {
    if (r.outcome !== "banned" && r.outcome !== "ignored") continue;
    const k = r.ruleKey || r.rule || "(unknown rule)";
    const s = (by[k] ||= { banned: 0, ignored: 0 });
    s[r.outcome]++;
  }
  return Object.entries(by).map(([rule, s]) => ({ rule, ...s, precision: s.banned / (s.banned + s.ignored) }))
    .sort((a, b) => b.ignored - a.ignored || a.precision - b.precision);
}
const studying = new Set();
def("study", P.Administrator, async (m, a, p) => {
  const gid = m.guild.id;
  if (studying.has(gid)) return err(m, "a study is already running here");
  const chans = []; let limit = 300, sample = false, useOcr = true;
  for (const t of a) {
    const low = t.toLowerCase();
    if (low === "sample") sample = true;
    else if (low === "noocr") useOcr = false;
    else if (/^\d+$/.test(t)) limit = Math.min(3000, Math.max(10, parseInt(t, 10)));
    else { const ch = getChannel(m, t); if (!ch) return err(m, `couldn't find ${t}`); chans.push(ch); }
  }
  if (!chans.length) { const lc = m.guild.channels.cache.get(G(gid).antiminor.logChannel); if (lc) chans.push(lc); }
  if (!chans.length) return usage(m, p, "study [#log-channel …] [limit] [sample] [noocr]");
  const me = m.guild.members.me;
  for (const ch of chans) if (!ch.isTextBased?.() || !ch.permissionsFor(me)?.has(["ViewChannel", "ReadMessageHistory"])) return err(m, `i need **View Channel** + **Read Message History** in ${ch}`);
  if (sample) limit = 25;
  studying.add(gid);
  const wait = await m.reply({ content: `reading ${sample ? "a sample of " : ""}${chans.map((c) => "#" + c.name).join(", ")}…`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
  const edit = (t) => wait?.edit({ content: t }).catch(() => {});
  let worker = null;
  try {
    // 1) collect log messages
    const msgs = [];
    for (const ch of chans) for (const x of await pullHistory(ch, limit)) {
      const fromBot = x.author?.bot || x.webhookId;
      const mine = x.author?.id === client.user.id && !x.embeds.some((e) => /minor detected/i.test(e.data?.title || "")) && !x.attachments.some((a) => a.name === "minor.png");
      if (fromBot && !mine) msgs.push(x);
    }
    // 2) extract
    const imgMsgs = msgs.filter((x) => msgImages(x).length).length;
    let ocrErr = "";
    if (useOcr && imgMsgs) { try { edit("starting OCR…"); worker = await makeOcr(edit); } catch (e) { worker = null; ocrErr = e.message; console.error("[study ocr init]", e.message); } }
    let ocrDone = 0, ocrSkipped = 0, ocrEmpty = 0, needOcr = false;
    const rows = [], userCache = new Map();
    const resolveUser = async (cands) => {
      for (const id of cands) {
        if (!userCache.has(id)) userCache.set(id, await client.users.fetch(id).catch(() => null));
        if (userCache.get(id)) return userCache.get(id);
      }
      return null;
    };
    for (const x of msgs) {
      const texts = msgTexts(x), urls = msgImages(x);
      const embedDesc = (x.embeds || []).map((e) => (e.data || e).description).find(Boolean) || "";
      let ocrText = "";
      const pre = parseLog(texts.join("\n"), embedDesc);
      // OCR whenever the text alone doesn't give us the flagged message or the verdict (the card image has them)
      if (urls.length && (pre.conf === "low" || !pre.verdict)) {
        if (!worker) needOcr = true;
        else if (ocrDone >= 200) ocrSkipped++;
        else {
          for (const u of urls) { try { ocrText += "\n" + await ocrUrl(worker, u); } catch (e) { ocrErr = e.message; console.error("[study ocr]", e.message); } }
          ocrDone++;
          if (!ocrText.trim()) ocrEmpty++;
          if (ocrDone % 10 === 0) edit(`reading cards… ${ocrDone}`);
        }
      }
      const raw = [...texts, ocrText].join("\n").trim();
      if (!raw) continue;
      const pr = parseLog(texts.join("\n"), embedDesc, ocrText);
      // user id: the card's own "ID …" first, then the <@user> in "<@user> banned by <@mod>". never the mod after "by".
      const modIds = new Set([...raw.matchAll(/\b(?:by|da)\s+<@!?(\d{17,20})>/gi)].map((q) => q[1]));
      const bannedId = /<@!?(\d{17,20})>\s*banned\s+by/i.exec(raw)?.[1];
      const ids = [...new Set([pr.card?.uid, bannedId, ...(raw.match(/\b\d{17,20}\b/g) || [])].filter(Boolean))]
        .filter((id) => !modIds.has(id) && ![x.id, x.channelId, gid, client.user.id].includes(id));
      const u = await resolveUser(ids);
      // "ignored by <@123>" -> readable mod name
      const mm = /^<@!?(\d{17,20})>$/.exec(pr.verdictBy || "");
      if (mm) { pr.verdictBy = x.guild?.members.cache.get(mm[1])?.displayName || (await resolveUser([mm[1]]))?.username || mm[1]; pr.logAction = pr.verdict + " by " + pr.verdictBy; }
      const ruleKey = (pr.rule || "").toLowerCase().replace(/\b\d+\b/g, "N").trim();
      rows.push({ at: x.createdTimestamp, msgId: x.id, channel: x.channel.name, uid: u?.id || ids[0] || "", name: u?.username || pr.card?.name || "", ...pr, ruleKey, ocr: !!ocrText.trim(), raw });
    }
    if (sample) {
      const lines = rows.slice(0, 3).map((r, i) => `#${i + 1} user=${r.uid || "?"} conf=${r.conf} rule="${clip(r.rule, 40)}" verdict="${r.verdict || "none"}${r.verdictBy ? " by " + r.verdictBy : ""}"\ntext="${clip(r.text, 150)}"\nraw="${clip(r.raw, 300)}"`);
      await wait?.delete().catch(() => {});
      return m.reply({ content: `**sample** — ${rows.length} usable of ${msgs.length} bot messages\nimages: ${imgMsgs} • OCR'd ${ocrDone} (${ocrEmpty} empty)${ocrErr ? `\n⚠ OCR error: ${clip(ocrErr, 150)}` : ""}${needOcr && !worker ? "\n⚠ image cards: run `npm i tesseract.js`" : ""}\n\`\`\`\n${lines.join("\n\n").slice(0, 1700).replace(/`/g, "'")}\n\`\`\``, allowedMentions: { parse: [], repliedUser: false } });
    }
    if (!rows.length) { await wait?.delete().catch(() => {}); return err(m, `no usable bot logs found — ${msgs.length} bot messages, ${imgMsgs} with images, ${ocrDone} OCR'd (${ocrEmpty} empty)${useOcr ? "" : " (noocr on)"}${ocrErr ? `\nOCR error: \`${clip(ocrErr, 150)}\`` : ""}${needOcr && !worker ? "\nrun `npm i tesseract.js` for OCR" : ""}`); }
    // 3) outcome = what the log message says (ban / ignore). The audit log is NOT used: on old cases it's wrong.
    //    current bans are only used to show the ban reason and to find bans the bot never flagged.
    edit("checking bans…");
    let bans = null;
    try { bans = await allBans(m.guild); } catch (e) { console.error("[study bans]", e.message); }
    for (const r of rows) {
      r.outcome = r.verdict || "pending"; // pending = nobody pressed ban/ignore on that card
      r.bannedBy = r.verdict === "banned" ? r.verdictBy : "";
      r.banReason = r.uid && bans?.has(r.uid) ? bans.get(r.uid) : "";
      r.laterBan = !!(r.uid && bans?.has(r.uid)); // user is banned on the server right now
    }
    // 4) replay the current regex
    for (const r of rows) { const dbg = {}; r.now = r.text && r.conf !== "low" ? (minorCheck(r.text, dbg) || "") : null; r.nowKind = dbg.kind || ""; }
    const cnt = (f) => rows.filter(f).length;
    // the same user/text gets flagged again and again (and ignored each time): count each (user, text) ONCE, a ban wins over an ignore
    const seen = new Map();
    for (const r of rows) {
      const k = (r.uid || r.name || r.msgId) + "|" + String(r.text).toLowerCase().replace(/\W+/g, "").slice(0, 40);
      const o = seen.get(k);
      if (!o || (r.outcome === "banned" && o.outcome !== "banned")) seen.set(k, r);
    }
    const uniq = [...seen.values()], merged = rows.length - uniq.length;
    const cntU = (f) => uniq.filter(f).length;
    const banned = cntU((r) => r.outcome === "banned"), ignored = cntU((r) => r.outcome === "ignored");
    // a flagged-but-ignored case is only a FALSE flag if mods mostly ignore that kind of match. if other mods BAN the same kind
    // (>=60% of everything this regex branch caught), the regex is valid and it's just mods disagreeing -> "disputed", never "fix"
    const kindStat = {};
    for (const r of uniq) if (r.now && (r.outcome === "banned" || r.outcome === "ignored")) { const k = (kindStat[r.nowKind || "?"] ||= { b: 0, i: 0 }); r.outcome === "banned" ? k.b++ : k.i++; }
    for (const r of uniq) { const k = kindStat[r.nowKind || "?"]; r.disputed = !!(r.now && r.outcome === "ignored" && k && k.b / (k.b + k.i) >= 0.6); }
    const stillFlags = uniq.filter((r) => r.outcome === "ignored" && r.now && !r.laterBan && !r.disputed);
    const disputedList = uniq.filter((r) => r.outcome === "ignored" && r.now && !r.laterBan && r.disputed);
    const ignoredButBanned = uniq.filter((r) => r.outcome === "ignored" && r.now && r.laterBan).length;
    const missed = uniq.filter((r) => r.outcome === "banned" && r.now === "");
    const testedB = cntU((r) => r.outcome === "banned" && r.now !== null), testedI = cntU((r) => r.outcome === "ignored" && r.now !== null);
    const stats = studyStats(uniq);
    const flaggedIds = new Set(rows.map((r) => r.uid));
    const manual = bans ? [...bans].filter(([id, rs]) => !flaggedIds.has(id) && STUDY_MINORISH.test(rs)) : [];
    // 5) files
    const head = ["date", "log_message_id", "channel", "user_id", "username", "flagged_text", "text_confidence", "rule", "log_says", "outcome", "ban_reason", "banned_by", "regex_now", "regex_via", "user_banned_now", "ocr", "raw"];
    const csv = "\ufeff" + [head.join(","), ...rows.map((r) => [new Date(r.at).toISOString(), r.msgId, r.channel, r.uid, r.name, r.text, r.conf, r.rule, r.logAction, r.outcome, r.banReason || "", r.bannedBy || "", r.now === null ? "n/a" : r.now || "clean", r.nowKind || "", r.laterBan ? "yes" : "no", r.ocr ? "yes" : "no", clip(r.raw, 600)].map(csvCell).join(","))].join("\n");
    const sec = (t, arr, f) => `== ${t} (${arr.length}) ==\n` + (arr.slice(0, 25).map(f).join("\n") || "none") + "\n";
    const cov = ruleCoverage(uniq), mods = modBias(uniq);
    const findings = [
      sec("FALSE FLAGS (fix): mods ignore this kind of match, the regex flags it", stillFlags, (r) => `- [${r.now}${r.nowKind ? " via " + r.nowKind : ""}] ${clip(r.text, 120)} — ${r.logAction || "ignored"}${r.rule ? " • other bot: " + clip(r.rule, 40) : ""}`),
      sec("DISPUTED (regex is VALID, keep it): ignored by one mod, banned by others for the same kind of match", disputedList, (r) => `- [${r.now} via ${r.nowKind}] ${clip(r.text, 100)} — ${r.logAction || "ignored"}`),
      `(+${ignoredButBanned} more ignored cases the regex flags, but that user is banned now: not counted)\n`,
      sec("BANNED by mods but this bot's regex MISSES (add these)", missed, (r) => `- ${clip(r.text, 140)}${r.rule ? " • other bot: " + clip(r.rule, 40) : ""}`),
      sec("RULE COVERAGE (other bot's rule -> is it in this bot?)", cov.slice(0, 25), (c) => `- ${clip(c.rule, 50)} — banned ${c.banned} (we catch ${c.caught}) • ignored ${c.ignored} (we flag ${c.falseFlag + c.laterBan}) • precision ${Math.round(c.prec * 100)}% => ${c.label}`),
      sec("MODS (low ban rate = their 'ignored' is weak evidence)", mods.slice(0, 15), (m) => `- ${m.mod}: banned ${m.banned}, ignored ${m.ignored}, ban rate ${Math.round(m.rate * 100)}%${m.rate < 0.2 ? "  <- ignores almost everything" : m.rate > 0.8 ? "  <- bans almost everything" : ""}`),
      sec("BANS with an age-like reason and NO detection in the logs (missed by the bot)", manual, ([id, rs]) => `- ${id}: ${clip(rs, 140)}`),
    ].join("\n");
    const files = [new AttachmentBuilder(Buffer.from(csv, "utf8"), { name: "study.csv" }), new AttachmentBuilder(Buffer.from(findings, "utf8"), { name: "findings.txt" })];
    await wait?.delete().catch(() => {});
    const w = stats.find((s) => s.ignored > 0);
    await sendCard(m, { eyebrow: "Study • minor logs", badge: "DONE", tone: "good", glow: true, footL: p + "study", footR: `${rows.length} cases`, blocks: [
      { label: "Scanned", value: `${msgs.length} log messages in ${chans.map((c) => "#" + c.name).join(" ")}` },
      { label: "Outcome (from log messages)", value: `banned ${banned} • ignored ${ignored} • undecided ${cnt((r) => r.outcome === "pending")}${merged ? ` (${merged} repeat flags merged)` : ""}` },
      { label: "Current regex vs history", value: `still flags ${stillFlags.length}/${testedI} ignored • misses ${missed.length}/${testedB} banned` },
      { label: "Weakest rule", value: w ? `${clip(w.rule, 40)} (${w.ignored} ignored, ${Math.round(w.precision * 100)}% precise)` : "none" },
    ] });
    const notes = [];
    if (needOcr && !worker) notes.push(`image cards can't be read: ${ocrErr ? "OCR error: " + clip(ocrErr, 120) : "add `tesseract.js` to package.json"}`);
    else if (ocrErr) notes.push("OCR error on some cards: " + clip(ocrErr, 120));
    if (ocrEmpty) notes.push(`${ocrEmpty} cards gave empty OCR text`);
    if (ocrSkipped) notes.push(`${ocrSkipped} cards skipped (OCR limit 200 per run)`);
    if (cnt((r) => r.outcome === "pending")) notes.push(`${cnt((r) => r.outcome === "pending")} cases have no ban/ignore verdict in the log message (still pending, or the card text wasn't readable) — excluded from the stats`);
    if (cnt((r) => r.conf === "low")) notes.push(`${cnt((r) => r.conf === "low")} rows had no readable flagged text (see raw column)`);
    await m.channel.send({ content: notes.length ? "⚠ " + notes.join("\n⚠ ") : undefined, files, allowedMentions: { parse: [] } }).catch(() => err(m, "i need the **attach files** permission here"));
  } catch (e) {
    console.error("[study]", e);
    await wait?.delete().catch(() => {});
    err(m, `study failed: \`${e.message}\``);
  } finally {
    studying.delete(gid);
    worker?.terminate?.().catch?.(() => {});
  }
});

// Boost logs use a compact member card, as in the server's original boost log.
async function boostLogImage(member, boosting, detail, perks) {
  const canvas = createCanvas(1920, 520), ctx = canvas.getContext("2d");
  paintCard(ctx, 52, 52, 1816, 416, 64); paintBorder(ctx, 52, 52, 1816, 416, 64);
  const avatar = member.user?.displayAvatarURL?.({ extension: "png", size: 256 });
  const img = avatar ? await getImage(avatar).catch(() => null) : null;
  ctx.textBaseline = "middle";
  ctx.save(); ctx.beginPath(); ctx.arc(224, 154, 70, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = C.bottom; ctx.fillRect(154, 84, 140, 140);
  if (img) ctx.drawImage(img, 154, 84, 140, 140);
  ctx.restore();
  ctx.beginPath(); ctx.arc(224, 154, 72, 0, Math.PI * 2); ctx.strokeStyle = C.pink; ctx.lineWidth = 5; ctx.stroke();
  ctx.fillStyle = C.pink; ctx.beginPath(); ctx.arc(341, 110, 8, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.head; ctx.font = F("m", 27); ctx.fillText(boosting ? "SERVER BOOST" : "BOOST ENDED", 368, 111);
  ctx.fillStyle = C.white; ctx.font = F("b", 58);
  ctx.fillText(fit(ctx, safe(member.user?.username || member.displayName || "Member"), 1400), 333, 171);
  ctx.fillStyle = C.desc; ctx.font = F("r", 28); ctx.fillText(`ID ${member.id}`, 333, 227);
  ctx.fillStyle = C.line; ctx.fillRect(156, 260, 1608, 2); ctx.fillRect(156, 380, 1608, 2);
  ctx.fillStyle = boosting ? C.pink : C.desc; ctx.font = F("m", 38);
  ctx.fillText(fit(ctx, safe(detail), 1608), 156, 320);
  ctx.fillStyle = C.foot; ctx.font = F("m", 27); ctx.fillText("BOOSTER", 156, 426);
  ctx.textAlign = "right"; ctx.fillText(fit(ctx, safe(perks || member.guild.name).toUpperCase(), 1300), 1764, 426);
  return canvas.toBuffer("image/png");
}

const {approvedAccess,isExempt,withBoostMember,queueBoost,boosterJobs,boostUpdates,BOOSTER_INTERVAL_MS,runAutoBoosters}=require("./features/booster/booster")({G, client, getDb:()=>db, isDraining:()=>draining, isBotOwner, DEFAULTS, save, durable, boostLogImage, def, typing, ok, say, err, usage, info, getRole, idOf, getChannel, checkChannel, sendCard, stateOf, roleLabel, chLabel});

// ---- bot profile (per server)
async function setBotProfile(m, field, value) {
  try {
    await client.rest.patch(Routes.guildMember(m.guild.id, "@me"), { body: { [field]: value } });
    return true;
  } catch (e) { err(m, `couldn't update (${e.message || "discord refused"})`); return false; }
}
async function attachmentDataUri(m, a) {
  const url = m.attachments.first()?.url || (/^https?:\/\//.test(a[0] || "") ? a[0] : null);
  if (!url) return null;
  try {
    const data = await discordAttachment(url, 8 * 1024 * 1024);
    const ascii=(from,to)=>data.toString("ascii",from,to);
    const type = data.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")) ? "png"
      : data.subarray(0,3).equals(Buffer.from("ffd8ff","hex")) ? "jpeg"
      : ["GIF87a","GIF89a"].includes(ascii(0,6)) ? "gif"
      : ascii(0,4)==="RIFF" && ascii(8,12)==="WEBP" ? "webp" : null;
    return type ? `data:image/${type};base64,${data.toString("base64")}` : null;
  } catch { return null; }
}
for (const [cmd, field, label] of [["setbotpfp", "avatar", "avatar"], ["setbotbanner", "banner", "banner"]]) {
  def(cmd, P.ManageGuild, async (m, a, p) => {
    if ((a[0] || "").toLowerCase() === "remove") { if (await setBotProfile(m, field, null)) ok(m, `${label} removed for this server`); return; }
    const uri = await attachmentDataUri(m, a);
    if (!uri) return usage(m, p, `${cmd} [image | remove]`);
    if (await setBotProfile(m, field, uri)) ok(m, `${label} updated for this server`);
  });
}
def("setbotbio", P.ManageGuild, async (m, a, p) => {
  const text = a.join(" ");
  if (!text) return usage(m, p, "setbotbio [text | remove]");
  const remove = text.toLowerCase() === "remove";
  if (await setBotProfile(m, "bio", remove ? null : text.slice(0, 190))) ok(m, remove ? "bio removed for this server" : "bio updated for this server");
});

// ---- reload (config from disk)
def("reload", P.Administrator, async (m) => {
  if (postgres) return err(m, "PostgreSQL is active; reload from a local file is disabled.");
  if (dirty) return err(m, "there are unsaved changes. Wait for the automatic save and try again.");
  try {
    const fresh = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
    if (!fresh || typeof fresh !== "object" || Array.isArray(fresh) ||
        [fresh.guilds, fresh.afk].some((v) => v != null && (typeof v !== "object" || Array.isArray(v)))) {
      return err(m, "couldn't reload: invalid configuration");
    }
    fresh.guilds ??= {}; fresh.afk ??= {}; db = fresh;
    return ok(m, "reloaded config from disk");
  } catch (e) { console.error("[reload]", e.code || e.name); return err(m, "couldn't read the saved configuration"); }
});

def("prefix", null, async m => say(m, `this server's prefix is \`${COMMAND_PREFIX}\``));
def("stickymessage", P.ManageMessages, async (m, a, p) => {
  const g = G(m.guild.id);
  const selected = getChannel(m, a[0]), ch = selected || m.channel;
  if (!selected && (/^#|^<#/.test(a[0] || "") || /^\d{15,25}$/.test(a[0] || ""))) return err(m, "couldn't find that channel");
  const rest = (selected ? a.slice(1) : a).join(" ");
  if (!rest) return usage(m, p, "stickymessage [#channel] <text|off>");
  const previous = g.sticky[ch.id];
  if (rest.toLowerCase() === "off") {
    delete g.sticky[ch.id]; save();
    if (previous?.msgId) await ch.messages.delete(previous.msgId).catch(() => {});
    return ok(m, `sticky message removed from ${ch}`);
  }
  const sent = await ch.send({ content: rest, allowedMentions: { parse: [] } }).catch(() => null);
  if (!sent) return err(m, "couldn't send in that channel");
  const replaced = g.sticky[ch.id];
  g.sticky[ch.id] = { content: rest, msgId: sent.id }; save();
  if (replaced?.msgId) await ch.messages.delete(replaced.msgId).catch(() => {});
  ok(m, `📌 sticky set. it'll stay at the bottom of ${ch.id === m.channel.id ? "this channel" : ch}.`);
});
def("synccategory", P.ManageChannels, async (m) => {
  const cat = m.channel.isThread?.() ? m.channel.parent?.parent : m.channel.parent;
  if (cat?.type !== ChannelType.GuildCategory) return err(m, "this channel isn't in a category");
  let n = 0;
  for (const ch of cat.children.cache.values()) { if (await ch.lockPermissions().catch(() => null)) n++; }
  ok(m, `synced **${n}** channels with **${cat.name}**`);
});

// ---------------------------------------------------------------------
//  Events
// ---------------------------------------------------------------------
const {removeSlashCommands}=require("./discord/prefix-commands");
const rosterReady=new Set(), rosterVersion=new Map(), rosterRuns=new Set();
async function refreshRoster(guild){
  if(draining || !postgres || rosterRuns.has(guild.id))return;
  rosterRuns.add(guild.id);const version=rosterVersion.get(guild.id)||0;
  try{
    const roster=await listBoostMembers(guild,AbortSignal.timeout(180000));
    await withXpGuild(guild.id,async()=>{
      if(version!==(rosterVersion.get(guild.id)||0))return;
      const g=G(guild.id), now=Date.now(),purge=[];
      let changed=false;
      for(const [id,xp] of Object.entries(g.xp)){
        if(roster.has(id)){if(xp.leftAt){delete xp.leftAt;changed=true;}}
        else if(!xp.leftAt){xp.leftAt=now;changed=true;}
        else if(g.purgeDays>0 && now-xp.leftAt>=g.purgeDays*86400000){purge.push(id);}
      }
      if(changed)save();
      if(purge.length){const next={...g.xp};for(const id of purge)delete next[id];await commitXp(guild.id,g,next,{source:"purge",reason:"former member retention"});}
      if(changed || dirty) await durable();
      rosterReady.add(guild.id);
    });
  }catch(e){rosterReady.delete(guild.id);console.error("[roster]",e.code||e.name);}
  finally{rosterRuns.delete(guild.id);}
}
function membership(mem,present){
  rosterVersion.set(mem.guild.id,(rosterVersion.get(mem.guild.id)||0)+1);
  return withXpGuild(mem.guild.id,async()=>{
    const xp=G(mem.guild.id).xp[mem.id];if(!xp)return;
    if(present)delete xp.leftAt;else xp.leftAt=Date.now();save();await durable();
  });
}
const rewardRuns=new Map();
async function reconcileRewardMember(guild,id,member,rejoin=false) {
  return withRewardMember(guild.id,id,async()=>{
    const g=G(guild.id), xp=g.xp[id];
    if(g.pendingRewardCleanup[id]){
      try {
        // Fetch even uncached members. Only a verified departure clears a pending check.
        member ??= await freshBoostMember(guild,id);
        if(member && !member.user?.bot){
          const total=xpTotal(g.xp[id]?.total ?? 0);
          if(total===null || (await applyRewards(member,g,progression(g).levelOf(total).level,true)).failed) return;
        }
        await withXpGuild(guild.id,async()=>{delete g.pendingRewardCleanup[id];save();});
      }catch(e){console.error("[reset reward cleanup]",e.code||e.name);}
      return;
    }
    if(!xp || (!rejoin && (xp.leftAt || xp.retryAt>Date.now())) || !Object.keys(g.levelRewards).length) return;
    try {
      member ??= guild.members.cache.get(id) || await freshBoostMember(guild,id);
      if(!member || member.user?.bot || g.xp[id]!==xp)return;
      const total=xpTotal(xp.total); if(total===null)return;
      const {failed}=await applyRewards(member,g,progression(g).levelOf(total).level,true,rejoin||xp.rewardRetry==="reconcile"?0:xp.syncedRewardLevel||0);
      if(failed)throw new Error("reward unavailable");
      await withXpGuild(guild.id,async()=>{
        if(g.xp[id]===xp && xp.total===total && (xp.rewardRetry||xp.retryAt)){delete xp.rewardRetry;delete xp.retryAt;delete xp.retryCount;save();}
      });
    } catch(e){
      let first=false;
      await withXpGuild(guild.id,async()=>{
        const current=g.xp[id];
        if(!current)return;
        current.rewardRetry=current===xp ? (current.rewardRetry||true) : "reconcile";
        current.retryAt=nextRetry(current.retryCount||0,Date.now());current.retryCount=(current.retryCount||0)+1;save();
        first=current.retryCount===1;
      });
      if(first && g.modlog) await guild.channels.cache.get(g.modlog)?.send({content:"Level reward pending for "+id+". Check role hierarchy and Manage Roles.",allowedMentions:{parse:[]}}).catch(()=>{});
    }
  });
}
function reconcileRewards(guild){
  if(draining)return Promise.resolve();
  if(rewardRuns.has(guild.id))return rewardRuns.get(guild.id);
  const g=G(guild.id);if(!Object.keys(g.levelRewards).length && !Object.keys(g.pendingRewardCleanup).length)return Promise.resolve();
  const job=(async()=>{
    const ids=[...new Set([...Object.keys(g.pendingRewardCleanup),...Object.keys(g.xp)])];
    for(let i=0;i<ids.length && !draining;i++){
      await reconcileRewardMember(guild,ids[i]);
      if(i%25===24)await new Promise(r=>setTimeout(r,250));
    }
  })().finally(()=>rewardRuns.delete(guild.id));
  rewardRuns.set(guild.id,job);return job;
}
const rewardTick=()=>Promise.allSettled([...client.guilds.cache.values()].filter(g=>g.available!==false).map(reconcileRewards));
client.on("roleUpdate",(_,role)=>{if(role.guild)reconcileRewards(role.guild).catch(()=>{});});
client.on("roleDelete",role=>{if(role.guild)reconcileRewards(role.guild).catch(()=>{});});
client.once(Events.ClientReady, () => {
  void resolveOwnerApplication();
  void removeSlashCommands(client,e=>console.error("[slash cleanup]",e.code||e.name));
  console.log(`logged in as ${client.user.tag}`);
  const tick = () => runAutoBoosters().catch((e) => console.error("[booster autosweep]", e.code || e.name));
  const rosterTick=async()=>{for(const g of client.guilds.cache.values())await refreshRoster(g);};
  rosterTick();setInterval(rosterTick,600000).unref();
  const announce = () => { for (const guild of client.guilds.cache.values()) deliverLevelAnnouncements(guild); };
  announce();
  setInterval(announce,15000).unref();
  setInterval(() => {
    if (!draining && !voiceWork) voiceWork=activity.voiceTick(client.guilds.cache.values())
      .catch(e=>console.error("[voice XP]",e.code||e.name)).finally(()=>{voiceWork=null;});
  },15000).unref();
  tick(); rewardTick(); setInterval(rewardTick,300000).unref();
  setInterval(tick, BOOSTER_INTERVAL_MS).unref();
});

async function logMinor(m, am, why, kind, removal) {
  const log = am.logChannel && m.guild.channels.cache.get(am.logChannel);
  if (!log) return;
  const age = /^age (\d+)$/.exec(why);
  const reason = age ? `minor detected: ${age[1]} years old` : why === "minor keyword" ? "minor detected: self-reported minor" : `minor detected: ${why}`;
  const high = !["coded", "math", "reversed"].includes(kind);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`am:ban:${m.author.id}`).setLabel("ban").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`am:ignore:${m.author.id}`).setLabel("ignore").setStyle(ButtonStyle.Secondary),
  );
  const base = {
    content: [am.modRole ? `<@&${am.modRole}>` : "", removal].filter(Boolean).join("\n"),
    allowedMentions: { parse: [], roles: am.modRole ? [am.modRole] : [] }, components: [row],
  };
  let buf = null;
  try {
    buf = await renderCard({
      eyebrow: "Anti-minor • Detection", title: m.author.username, subtitle: `ID ${m.author.id}`,
      iconUrl: m.author.displayAvatarURL?.({ extension: "png", size: 256 }),
      badge: high ? "HIGH" : "MEDIUM", tone: high ? "bad" : "neutral",
      blocks: [{ label: "Flagged message", quote: m.content.slice(0, 300) }, { label: "Reason", value: reason, color: C.pink }],
      footL: `#${m.channel.name}`, footR: m.guild.name,
    });
  } catch (e) { console.error("[antiminor card]", e.message); }
  const fallback = { ...base, flags: 4, content: [base.content,
    `Detection: <@${m.author.id}> · ${reason} in <#${m.channel.id}>\n\`\`\`${m.content.slice(0, 300).replace(/`/g, "'")}\`\`\``,
  ].filter(Boolean).join("\n") };
  try { await log.send(buf ? { ...base, files: [new AttachmentBuilder(buf, { name: "minor.png" })] } : fallback); }
  catch (e) {
    if (buf && [50013, 40005].includes(e.code)) {
      await log.send(fallback).catch((error) => console.error("[antiminor log]", error.code || error.name));
    } else console.error("[antiminor log]", e.code || e.name);
  }
}

function safetyMode(channel, cfg) {
  if (!cfg.enabled || !channel) return null;
  const ids = [channel.id, ...(channel.isThread?.() ? [channel.parentId] : [])];
  if (ids.some((id) => cfg.mediaChannels.includes(id))) return "media";
  return ids.some((id) => cfg.channels.includes(id)) ? "watch" : null;
}

function canRunCommand(m, name) {
  const command = cmds.get(name);
  return command && (!HIDDEN_CMDS.has(command.name) || isBotOwner(m.author?.id)) &&
    (!command.perm || hasMemberPermission(m, command.perm));
}

const safetyRemovals = new Set();
async function enforceSafety(m, cfg, mode) {
  const detail = {};
  const why = m.content && minorCheck(m.content, detail);
  // Media-only channels retain their existing link, sticker, and moderator exceptions.
  if (!why && (mode !== "media" || m.attachments?.size || m.stickers?.size ||
      /https?:\/\//i.test(m.content) || m.member?.permissions.has(P.ManageMessages))) return false;
  if (m.id && safetyRemovals.has(m.id)) return true;
  if (m.id) safetyRemovals.add(m.id);
  try {
    let removal = "";
    try { await m.delete(); }
    catch (e) {
      if (e.code !== 10008) {
        removal = `⚠️ Couldn't remove the message in <#${m.channel.id}>. Check my Manage Messages permission.`;
        console.error("[antiminor delete]", e.code || e.name);
      }
    }
    if (why) await logMinor(m, cfg, why, detail.kind, removal);
    return true;
  } finally { if (m.id) safetyRemovals.delete(m.id); }
}

const levelAnnouncementJobs = new Map(), levelAnnouncementRetry = new Map();
function deliverLevelAnnouncements(guild) {
  if (draining || G(guild.id).levelAnnouncements === false || Date.now() < (levelAnnouncementRetry.get(guild.id)||0)) return;
  if (levelAnnouncementJobs.has(guild.id)) return levelAnnouncementJobs.get(guild.id);
  const work = (async () => {
    levelAnnouncementRetry.delete(guild.id);
    const g = G(guild.id);
    while (!draining) {
      const entries = postgres ? await postgres.pendingLevelAnnouncements(guild.id)
        : (g.pendingLevelAnnouncements || []).filter(entry=>(entry.retryAt||0)<=Date.now()).slice(0,100);
      if (!entries.length) return;
      for (const entry of entries) {
        if (draining || g.levelAnnouncements === false) return;
        const id = g.levelChannel || entry.channelId;
        const channel = guild.channels.cache.get(id) || await guild.channels.fetch?.(id);
        if (!channel?.isSendable?.()) throw new Error("Level announcement channel unavailable");
        try {
          // Older queued entries lack the member ID; do not guess it from a custom template.
          const allowedMentions = {parse:[]};
          if (typeof entry.userId === "string" && /^\d{1,20}$/.test(entry.userId)) allowedMentions.users = [entry.userId];
          await channel.send({content:entry.content,allowedMentions,nonce:entry.id,enforceNonce:true});
        } catch(e) {
          // These errors refer to this payload, not the availability of the channel.
          if (![50006,50035,200000].includes(Number(e.code))) throw e;
          const retryAt=Date.now()+300000;
          if(postgres) await postgres.deferLevelAnnouncement(guild.id,entry.id,retryAt);
          else {entry.retryAt=retryAt;save();if(!flushFile())throw new Error("Could not defer level announcement");}
          console.error("[level announcement deferred]",guild.id,entry.id,e.code);
          continue;
        }
        if (postgres) await postgres.acknowledgeLevelAnnouncement(guild.id,entry.id);
        else {
          const index=g.pendingLevelAnnouncements.findIndex(item=>item.id===entry.id);
          if(index<0)continue;
          g.pendingLevelAnnouncements.splice(index,1);save();
          if (!flushFile()) {
            g.pendingLevelAnnouncements.splice(index,0,entry);
            throw new Error("Could not acknowledge level announcement");
          }
        }
      }
    }
  })().catch(e=>{
    levelAnnouncementRetry.set(guild.id,Date.now()+15000);
    console.error("[level announcement pending]",guild.id,e.code||e.name);
  })
    .finally(()=>levelAnnouncementJobs.delete(guild.id));
  levelAnnouncementJobs.set(guild.id,work);
  return work;
}

const awardChat=require("./features/leveling/chat-xp")({withXpGuild,withRewardMember,xpWait,xpTotal,assess,assessActivity,policy,getPostgres:()=>postgres,queueDb,xpCooldown,save,getDb:()=>db,fileEntry,flushFile,applyRewards,levelAnnouncement,deliverLevelAnnouncements});
let voiceWork;
const activity=require("./features/leveling/level-activity").createActivity({getGuild:G,policy,award:awardChat,stopping:()=>draining});
client.on("messageReactionAdd", activity.reactionAdd);
client.on("voiceStateUpdate", activity.voiceUpdate);
client.on("messageCreate", async (m) => {
  if (m.author.bot) return;
  if (!m.guild) {
    if (/^,help\s+owner$/i.test(m.content.trim())) {
      await resolveOwnerApplication();
      return ownerHelp(m, COMMAND_PREFIX);
    }
    const args = /^,db(?:\s+([\s\S]*))?$/i.exec(m.content.trim());
    if (args) await cmds.get("db").fn(m, args[1]?.trim().split(/\s+/) ?? [], ",")
      .catch((e) => { console.error("[db command]", e.code || e.name); return say(m, "Couldn't complete that database operation."); });
    return;
  }
  const prefix = COMMAND_PREFIX;
  // if the command message was deleted before we answer, still post the answer in the channel
  const _reply = m.reply.bind(m);
  m.reply = (p) => _reply(p).catch((e) => (e.code === 10008 ? m.channel.send(p) : Promise.reject(e)));

  const isCmd = m.content.startsWith(prefix);
  const cmdName = isCmd ? m.content.slice(prefix.length).trim().split(/\s+/)[0]?.toLowerCase() : null;

  if (cmdName === "db") {
    const words = m.content.slice(prefix.length).trim().split(/\s+/).slice(1);
    try { await cmds.get("db").fn(m, words, prefix); }
    catch (e) { console.error("[db command]", e.code || e.name); await say(m, "Couldn't complete that database operation."); }
    return;
  }
  // Permission checks inside commands must not race the initial application fetch.
  if (cmds.has(cmdName)) await resolveOwnerApplication();
  const g = G(m.guild.id);
  const safety = safetyMode(m.channel, g.antiminor);
  if (safety && !canRunCommand(m, cmdName) && await enforceSafety(m, g.antiminor, safety)) return;

  // sticky (debounced so quick chatter doesn't create duplicates)
  if (g.sticky[m.channel.id]) {
    clearTimeout(stickyTimers.get(m.channel.id));
    stickyTimers.set(m.channel.id, setTimeout(async () => {
      const id = m.channel.id;
      stickyTimers.delete(id);
      const cur = G(m.guild.id).sticky[id];
      if (!cur || stickySending.has(id)) return;
      stickySending.add(id);
      try {
        const sent = await m.channel.send({ content: cur.content, allowedMentions: { parse: [] } }).catch(() => null);
        if (!sent) return;
        if (G(m.guild.id).sticky[id] !== cur) { await sent.delete().catch(() => {}); return; }
        const before = cur.msgId;
        cur.msgId = sent.id; save();
        if (before) await m.channel.messages.delete(before).catch(() => {});
      } finally { stickySending.delete(id); }
    }, 2000));
  }

  // afk (plain messages)
  const key = `${m.guild.id}-${m.author.id}`;
  const previousAfk = db.afk[key];
  if (previousAfk && cmdName !== "afk") {
    delete db.afk[key]; save();
    await say(m, `removed your afk (**afk for ${afkFor(Date.now() - previousAfk.at)}**).`);
  }
  for (const u of m.mentions?.users?.values() ?? []) {
    if (u.bot || u.id === m.author.id) continue;
    const afk = db.afk[`${m.guild.id}-${u.id}`];
    if (afk) say(m, `**${u.username}** is afk for ${afkFor(Date.now() - afk.at)}: ${afk.reason}`);
  }

  // commands
  if (isCmd && cmds.has(cmdName)) {
    const [, token, rest] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(m.content.slice(g.prefix.length).trim()) ?? [];
    const name = token?.toLowerCase();
    const args = rest ? rest.split(/[ \t]+/) : [];
    const c = cmds.get(name);
    if (!c) return;
    if (HIDDEN_CMDS.has(c.name) && !isBotOwner(m.author.id)) return;   // hidden commands: act as if they don't exist
    if (c.perm && !m.member?.permissions?.has(c.perm)) {
      if (!isBotOwner(m.author.id)) return err(m,"missing permissions");
      noteOwnerOverride(m,c.name);
    }
    try { await c.fn(m, args, g.prefix); } catch (e) { console.error(`[${name}]`, e.code||e.name); await err(m, "something went wrong running that command."); }
    return;
  }

  // Only ordinary user messages may earn XP (after Safety and command dispatch).
  if (g.leveling && !m.system && !m.webhookId && (m.content.trim() || m.attachments?.size || m.stickers?.size)) {
    return awardChat(m,g);
  }
});

// discord.js emits guildMemberAvailable instead of an update on a cache miss.
function recentlyStartedBoost(member) {
  const age = Date.now() - Number(member.premiumSince);
  return age >= 0 && age <= 120_000;
}
client.on("guildMemberUpdate", async (o, n) => {
  const is = !!n.premiumSince;
  if (o.partial) {
    // Only notify when the boost timestamp indicates a recent start.
    const cfg = G(n.guild.id).booster;
    if (is && cfg.enabled) await queueBoost(n, true, { notify: recentlyStartedBoost(n) });
    return;
  }
  if (!!o.premiumSince !== is) await queueBoost(n, is);
});
client.on("guildMemberAvailable", async (member) => {
  if (member.premiumSince) await queueBoost(member, true, { notify: recentlyStartedBoost(member) });
});
client.on("guildMemberRemove", async (member) => {
  await membership(member,false);
  if (member.premiumSince) await queueBoost(member, false, { left: true });
});
async function grantJoinedPerks(mem) {
  // joined a perks server: give the access role if they boost the main server
  try {
    for (const [gid, gd] of Object.entries(db.guilds)) {
      const b = gd.booster;
      if (!b?.enabled || b.perksGuildId !== mem.guild.id || !approvedAccess(gid,mem.guild,b)) continue;
      const main = client.guilds.cache.get(gid);
      if (!main) continue;
      await withBoostMember(gid, mem.id, async () => {
        const hm = await freshBoostMember(main, mem.id);
        if (G(gid).booster === b && b.enabled && b.perksGuildId === mem.guild.id && approvedAccess(gid,mem.guild,b) &&
            (hm?.premiumSince || (hm && isExempt(hm, b))) && !mem.roles.cache.has(b.perksRoleId)) {
          await mem.roles.add(b.perksRoleId);
        }
      }).catch((e) => console.error("[perks join]", e.code || e.name));
    }
  } catch (e) { console.error("[perks join]", e.message); }
}
client.on("guildMemberAdd", async (mem) => {
  const perks = grantJoinedPerks(mem);
  const welcome = (async () => {
    const cfg = pjCfg(mem.guild.id);
    if (cfg.enabled && cfg.channelIds.length) await runPingOnJoin(mem, cfg);
  })().catch((e) => console.error("[pingonjoin]", e.code || e.name));
  try {
    if(mem.premiumSince) await queueBoost(mem,true,{notify:false});
    await membership(mem,true);
    await reconcileRewardMember(mem.guild,mem.id,mem,true);
  } finally { await Promise.all([perks, welcome]); }
});

client.on("messageDelete", (m) => {
  if (!m.guild || m.author?.bot || !m.content || safetyRemovals.has(m.id) ||
      safetyMode(m.channel,G(m.guild.id).antiminor)) return;
  pushSnipe(snipes.del, m.channel.id, { content: m.content, author: m.author?.username ?? "unknown", avatar: m.author?.displayAvatarURL(), at: Date.now() });
});
client.on("messageUpdate", (o, n) => {
  if (!o.guild || o.author?.bot || !o.content || o.content === n.content ||
      safetyMode(o.channel,G(o.guild.id).antiminor)) return;
  pushSnipe(snipes.edit, o.channel.id, { before: o.content, author: o.author?.username ?? "unknown", avatar: o.author?.displayAvatarURL(), at: Date.now() });
});
client.on("messageUpdate", async (old, message) => {
  if (!message.guild || message.author?.bot || (old.editedTimestamp === message.editedTimestamp &&
      old.content === message.content && old.attachments?.size === message.attachments?.size && !old.partial)) return;
  const cfg = G(message.guild.id).antiminor;
  const mode = safetyMode(message.channel, cfg);
  if (!mode) return;
  try {
    const current = message.partial ? await message.fetch() : message;
    if (!current.author || current.author.bot) return;
    // Edits never execute commands, so a newly typed prefix does not exempt the edit.
    await enforceSafety(current, cfg, mode);
  } catch (e) { if (e.code !== 10008) console.error("[antiminor edit]", e.code || e.name); }
});
client.on("messageReactionRemove", (r, u) => {
  if (u.bot || !r.message.guild) return;
  pushSnipe(snipes.react, r.message.channel.id, { emoji: r.emoji.toString(), user: u.username, avatar: u.displayAvatarURL(), url: r.message.url, at: Date.now() });
});

const pendingSafety = new Set(), settledSafety = new Set();
client.on("interactionCreate", async (i) => {
  try {
    if (i.isChatInputCommand?.()) return;
    if ((i.isButton() && /^(ms|lb|help|am):/.test(i.customId)) ||
        (i.isStringSelectMenu() && i.customId.startsWith("help:"))) await resolveOwnerApplication();
    // an old menu (e.g. the bot restarted meanwhile) is switched off; a used one stays alive 5 more minutes
    if ((i.isButton() || i.isStringSelectMenu()) && /^(help|lb|ms):/.test(i.customId) && i.customId !== "help:noop") {
      const last = i.message.editedTimestamp || i.message.createdTimestamp;
      if (Date.now() - last > EXPIRE_MS) return i.update({ components: disabledRows(i.message.components) }).catch(() => {});
      armExpiry(i.message);
    }
    // mod stats buttons
    if (i.isButton() && i.customId.startsWith("ms:")) {
      if (!isBotOwner(i.user.id) && !i.memberPermissions?.has(P.ModerateMembers)) return i.reply({ content: "✖ missing permissions.", flags: 64 });
      const [, , ownerId, pageStr] = i.customId.split(":");
      if (i.user.id !== ownerId && !isBotOwner(i.user.id)) return i.reply({ content: "✖ this menu belongs to someone else.", flags: 64 });
      await i.deferUpdate();
      const payload = await msPayload(i.guild, i.client, Number(pageStr), ownerId, G(i.guild.id).prefix);
      return i.editReply({ ...payload, attachments: [] });
    }
    // leaderboard buttons
    if (i.isButton() && i.customId.startsWith("lb:")) {
      const [, , ownerId, pageStr] = i.customId.split(":");
      if (i.user.id !== ownerId && !isBotOwner(i.user.id)) return i.reply({ content: "✖ this menu belongs to someone else.", flags: 64 });
      await i.deferUpdate();
      const payload = await lbPayload(i.guild, i.client, Number(pageStr), ownerId);
      return i.editReply({ ...payload, attachments: [] });
    }
    // help card navigation
    if ((i.isButton() || i.isStringSelectMenu()) && i.customId.startsWith("help:")) {
      const [, act, ownerId, pageStr] = i.customId.split(":");
      if (act === "noop") return i.deferUpdate();
      if (i.user.id !== ownerId && !isBotOwner(i.user.id)) return i.reply({ content: "✖ this menu belongs to someone else.", flags: 64 });
      const page = act === "menu" ? Number(i.values[0]) : Number(pageStr);
      const prefix = i.guild ? G(i.guild.id).prefix : ",";
      await i.deferUpdate();
      return await i.editReply({ ...helpMessage(page, ownerId, prefix), content: null, attachments: [] });
    }
    // anti-minor buttons
    if (i.isButton() && /^am:(ban|ignore):\d{15,25}$/.test(i.customId)) {
      if (!i.guild || !client.user || i.message.author?.id !== client.user.id) return;
      const [, act, uid] = i.customId.split(":");
      const targetKey = `${i.guild.id}:${uid}`;
      const lock = act === "ban" ? [i.message.id, targetKey] : [i.message.id];
      if (!isBotOwner(i.user.id) && !i.memberPermissions?.has(P.BanMembers)) return i.reply({ content: "✖ missing permissions.", flags: 64 });
      if (settledSafety.has(i.message.id) || lock.some((key) => pendingSafety.has(key))) {
        return await i.reply({ content: "✖ this alert is already being handled or has been resolved.", flags: 64 });
      }
      for (const key of lock) pendingSafety.add(key);
      const settle = () => {
        settledSafety.add(i.message.id);
        if (settledSafety.size > 1000) settledSafety.delete(settledSafety.values().next().value);
      };
      try {
        await i.deferUpdate();
        const when = new Date().toLocaleString("en-US");
        const NOPING = { parse: [] };
        if (act === "ban") {
          try {
            const target = await i.guild.members.fetch(uid);
            const blocked = canAct({ guild: i.guild, author: i.user, member: i.member }, target);
            if (blocked) return await i.followUp({ content: `✖ ${blocked}`, flags: 64 });
          } catch (e) {
            if (e.code !== 10007) return await i.followUp({ content: "✖ couldn't check the member's roles.", flags: 64 });
          }
          const already = await i.guild.bans.fetch(uid).catch(() => null);
          const done = already ? null : await i.guild.members.ban(uid, { reason: `[anti-minor] banned by ${i.user.username}`, deleteMessageSeconds: BAN_MESSAGE_LOOKBACK_SECONDS }).catch(() => null);
          if (!already && !done) return await i.followUp({ content: "✖ ban failed — check my permissions and role order.", flags: 64 });
          const g = G(i.guild.id);
          if (done) { g.cases.push({ id: ++g.caseSeq, type: "ban", userId: uid, modId: i.user.id, reason: "[anti-minor] underage", at: Date.now() }); save(); }
          settle();
          // "🔨 @user banned by @mod • 8/17/2026, 12:01:26 PM"
          const content = done ? `🔨 <@${uid}> banned by <@${i.user.id}> • ${when}`
            : already ? `🔨 <@${uid}> was already banned • ${when}`
            : `⚠️ ban failed for <@${uid}> — check my role hierarchy • ${when}`;
          return await i.editReply({ content, allowedMentions: NOPING, components: [] });
        }
        settle();
        // "🟢 ignored by @mod • 8/18/2026, 12:55:25 AM"
        const content = `🟢 ignored by <@${i.user.id}> • ${when}`;
        return await i.editReply({ content, allowedMentions: NOPING, components: [] });
      } finally { for (const key of lock) pendingSafety.delete(key); }
    }
  } catch (e) {
    console.error("[interaction]", e);
  }
});

// ---------------------------------------------------------------------
//  Buttons / menus of command replies (help, leaderboard, modstats) turn grey and stop working after 5 minutes without use
// ---------------------------------------------------------------------
const EXPIRE_MS = 5 * 60 * 1000, expiryTimers = new Map();
const isCmdMenu = (msg) => (msg.components || []).some((r) => (r.components || []).some((c) => /^(help|lb|ms):/.test(c.customId || "")));
const disabledRows = (comps) => (comps || []).filter((r) => r.type === 1).map((r) => {
  const row = ActionRowBuilder.from(r);
  for (const c of row.components) { c.setDisabled(true); if (c.data?.style && c.data.style !== ButtonStyle.Link) c.setStyle?.(ButtonStyle.Secondary); }
  return row;
});
function armExpiry(msg) {
  if (!msg?.id) return;
  clearTimeout(expiryTimers.get(msg.id));
  const t = setTimeout(async () => {
    expiryTimers.delete(msg.id);
    try {
      const ch = msg.channel || await client.channels.fetch(msg.channelId);
      const fresh = await ch.messages.fetch(msg.id), rows = disabledRows(fresh.components);
      if (rows.length) await fresh.edit({ components: rows });
    } catch {}
  }, EXPIRE_MS);
  t.unref?.(); expiryTimers.set(msg.id, t);
}
client.on("messageCreate", (msg) => { try { if (msg.author?.id === client.user?.id && isCmdMenu(msg)) armExpiry(msg); } catch {} });

// ---------------------------------------------------------------------
//  Live mod stats: the audit log updates the leaderboard (ban / unban / kick / timeout / untimeout)
//  needs the "View Audit Log" permission + GuildModeration intent. Warns are not in Discord's audit log:
//  they are counted from this bot's own cases. Actions done through this bot's commands are already
//  stored as cases, so they are skipped here (no double count); other bots as executor are ignored too.
// ---------------------------------------------------------------------
const { AuditLogEvent: AL } = require("discord.js");
const liveSeen = new Set();
client.on("guildAuditLogEntryCreate", async (entry, guild) => {
  try {
    if (!guild || liveSeen.has(entry.id)) return;
    let type = null;
    if (entry.action === AL.MemberBanAdd) type = "ban";
    else if (entry.action === AL.MemberBanRemove) type = "unban";
    else if (entry.action === AL.MemberKick) type = "kick";
    else if (entry.action === AL.MemberUpdate) {
      const change = (entry.changes || []).find((c) => c.key === "communication_disabled_until");
      if (!change) return;
      if (change.new == null && change.old != null) type = "untimeout";
      else if (Date.parse(change.new) > entry.createdTimestamp) type = "timeout";
      else return;
    } else return;
    const modId = entry.executorId;
    if (!modId || modId === client.user?.id) return;
    liveSeen.add(entry.id);
    if (liveSeen.size > 500) liveSeen.delete(liveSeen.values().next().value);
    const executor = entry.executor || client.users.cache.get(modId) || await client.users.fetch(modId).catch(() => null);
    if (!executor || executor.bot) return;
    if (Object.keys(G(guild.id).modImport).some((k) => k.startsWith("n:"))) bindNamedKeys(guild);
    const e = (G(guild.id).modLive[modId] ||= { n: 0, types: {}, at: 0 });
    e.n++; e.types[type] = (e.types[type] || 0) + 1; e.at = Date.now();
    save();
  } catch (e) { console.error("[modstats live]", e.message); }
});

if (IS_ENTRYPOINT) {
  process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e?.code || e?.name));
  process.on("uncaughtException", (e) => {console.error("[uncaughtException]",e?.code||e?.name);process.exit(1);});
  async function start() {
    if (process.env.DATABASE_URL) {
      postgres = await openPostgres(process.env.DATABASE_URL, readFileDb,{onLost:()=>{client.destroy();process.exit(1)}});
      db = normalizeDb(postgres.data);
      console.log("[db] PostgreSQL storage active");
    }
    const timer = setInterval(flush, 5000);
    let stopping = false;
    for(const event of ["messageCreate","guildMemberAdd","guildMemberRemove","guildMemberUpdate","guildMemberAvailable","interactionCreate","messageReactionAdd","messageReactionRemove","voiceStateUpdate","messageDelete","messageUpdate","roleUpdate","roleDelete","guildAuditLogEntryCreate"]){
      for(const handler of client.listeners(event)){
        client.off(event,handler);
        client.on(event,(...args)=>{
          if(stopping || draining)return;
          const job=Promise.resolve().then(()=>handler(...args));
          inflight.set(job,args[0]);job.catch(e=>console.error("[event]",event,e.code||e.name)).finally(()=>inflight.delete(job));
        });
      }
    }
    for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => {
      if (stopping) return;
      stopping = draining = true;
      clearInterval(timer);
      await Promise.allSettled([voiceWork,...inflight.keys(),...xpJobs.values(),...rewardMemberJobs.values(),...levelAnnouncementJobs.values(),...boostUpdates.values()]);
      while(boosterJobs.size||rosterRuns.size||rewardRuns.size) await new Promise(r=>setTimeout(r,50));
      await client.destroy();
      await dbTail;
      await flush();
      const saved = await flush();
      await postgres?.close();
      process.exit(saved ? 0 : 1);
    });
    require("http").createServer((q, r) => { r.writeHead(200); r.end("ok"); }).listen(process.env.PORT || 3000);
    await client.login(process.env.TOKEN);
  }
  start().catch((e) => { console.error("[startup]", e.code || e.name); process.exit(1); });
}

module.exports = { client, cmds, G, reconcileRewards, runAutoBoosters, deliverLevelAnnouncements, PAGES, helpMessage, minorCheck, cumulative, levelOf, makeOcr, ocrUrl, runPingOnJoin, restoredXpMatches };
