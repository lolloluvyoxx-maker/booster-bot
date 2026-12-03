const { MAX_LEVEL } = require("../features/leveling/levelling");
const MOD_KINDS = "ban|unban|kick|timeout|untimeout|mute|unmute|warn|softban|purge|note|jail";
const COUNT = String.raw`(?:\d{1,3}(?:[,. ]\d{3})+|\d+)`;
const MAX_TOTAL_XP = Number.MAX_SAFE_INTEGER;
const MOD_MAX = 1_000_000_000;

function count(value, max = MAX_TOTAL_XP) {
  if (!new RegExp(`^${COUNT}$`).test(value ?? "")) return null;
  const n = Number(value.replace(/[,. ]/g, ""));
  return Number.isSafeInteger(n) && n <= max ? n : null;
}

function clean(value) {
  return String(value).replace(/<a?:\w+:\d+>/g, " ").replace(/\p{Extended_Pictographic}|\uFE0F/gu, "")
    .replace(/\*\*|__([^_]+)__/g, (_, text) => text ?? "").replace(/[`~]/g, "").replace(/^\s*>\s*/, "").trim();
}

function rankedName(value) {
  return value.trim().replace(/^(?:#\d+\s*[.)-]?|\d+[.)]|\d{1,3}(?=\s+\D))\s+/, "").trim();
}

function modName(value) {
  const name = rankedName(value).replace(/^[-–—|•·:\s]+|[-–—|•·:\s]+$/g, "");
  const id = /^(?:<@!?(\d{15,25})>|(\d{15,25}))$/.exec(name);
  if (id) return "@id_" + (id[1] || id[2]);
  if (!name || name.length > 60 || !/\p{L}/u.test(name) ||
      /^(?:actions?|cases?|totals?|mods?|moderators?|mod(?:eration|erator)?\s*stats|leaderboard|(?:ranked by|page)\b.*)$/i.test(name)) return null;
  return name.replace(/^@/, "");
}

// Rows can be inline (mention/name followed by a labelled total) or embed
// fields with the name on one line and total/breakdown on the following lines.
function parseModStats(texts) {
  const rows = [];
  const kind = new RegExp(`^\\s*(?:(${MOD_KINDS})s?\\s*[:=x×]?\\s*(${COUNT})|(${COUNT})\\s*[x×]?\\s*(${MOD_KINDS})s?)\\s*$`, "i");
  const spacedAfter = new RegExp(`\\b(${MOD_KINDS})s?\\b\\s*[:=x×]?\\s*(${COUNT})\\b`, "gi");
  const spacedBefore = new RegExp(`\\b(${COUNT})\\s*[x×]?\\s*(${MOD_KINDS})s?\\b`, "gi");
  const total = new RegExp(`^(?:total(?: cases?| actions?)?\\s*[:=]?\\s*)?(${COUNT})(?:\\s+(?:total\\s+)?(?:mod\\s+)?(?:actions?|cases?))?$`, "i");
  const row = new RegExp(`^(.+?)(?:\\s*[:–—|]\\s*|\\s+-\\s+|\\s+)(${COUNT})\\s*(?:\\s+(?:total\\s+)?(?:mod\\s+)?(?:actions?|cases?))?$`, "i");
  let current;
  const push = () => {
    if (!current) return;
    const sum = Object.values(current.types).reduce((a, b) => a + b, 0);
    const n = Math.max(sum, current.n ?? 0);
    // A labelled zero is a valid snapshot and must overwrite an older import.
    if (current.n !== null || sum) {
      if (sum && n > sum) current.types.imported = n - sum;
      rows.push({ ...current, n });
    }
    current = null;
  };
  for (const raw of texts.flatMap((t) => String(t).split(/\r?\n/))) {
    const line = clean(raw);
    if (!line || /^\[button|^\d+\s*\/\s*\d+$|^(?:grand totals?|totals?|total (?:cases?|actions?))\s*[:=]/i.test(line)) continue;
    const parts = line.split(/[|•·;]|,(?!\d)/).map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const type = kind.exec(part);
      if (type && current) {
        const n = count(type[2] ?? type[3], MOD_MAX);
        const key = (type[1] || type[4]).toLowerCase();
        if (n !== null) current.types[key] = n;
        continue;
      }
      const forward = [...part.matchAll(spacedAfter)];
      const backward = [...part.matchAll(spacedBefore)];
      const types = forward.length >= backward.length ? forward : backward;
      if (current && types.length >= 2 && !part.replace(types === forward ? spacedAfter : spacedBefore, "").trim()) {
        for (const match of types) {
          const [key, value] = types === forward ? [match[1], match[2]] : [match[2], match[1]];
          const n = count(value, MOD_MAX);
          if (n !== null) current.types[key.toLowerCase()] = n;
        }
        continue;
      }
      const sum = total.exec(part);
      if (sum) {
        if (current) current.n = count(sum[1], MOD_MAX);
        continue;
      }
      const inline = row.exec(part);
      const name = modName(inline ? inline[1] : part);
      if (!name) continue;
      push();
      current = { name, n: inline ? count(inline[2], MOD_MAX) : null, types: {} };
    }
  }
  push();
  return rows;
}

const xpField = new RegExp(`^(?:(total\\s+xp|xp\\s+total|xp|progress|level)\\s*[:=]?\\s*(${COUNT})|(${COUNT})\\s+(total\\s+xp|xp\\s+total|xp|progress|level))$`, "i");

function parseXpRows(texts) {
  const rows = [];
  const invalid = [];
  const lines = texts.flatMap((t) => String(t).split(/\r?\n/));
  for (const raw of lines) {
    const line = clean(raw);
    if (!line || /^\[button/i.test(line)) continue;
    const parts = line.split(/\s*(?:[|;•·]|\s[–—-]\s)\s*/);
    // msgTexts() combines embed field names and values with a colon.
    if (/^.+?:\s*(?:total\s+xp|xp|level|progress)\b/i.test(parts[0])) {
      const match = /^(.+?):\s*(.+)$/.exec(parts[0]);
      parts.splice(0, 1, match[1], match[2]);
    }
    const name = rankedName(parts.shift());
    if (!parts.some((p) => /\b(?:xp|progress|level)\b/i.test(p))) continue;
    const fields = {};
    let bad = !name || name.length > 100;
    for (const part of parts) {
      const match = xpField.exec(part);
      if (!match) { bad = true; continue; }
      const label = (match[1] || match[4]).toLowerCase();
      const key = /xp/.test(label) ? "total" : label;
      const n = count(match[2] || match[3], key === "level" ? MAX_LEVEL : MAX_TOTAL_XP);
      if (n === null || Object.hasOwn(fields, key)) bad = true;
      fields[key] = n;
    }
    if ((fields.total === undefined && fields.level === undefined) ||
        (fields.progress !== undefined && (fields.level === undefined || fields.total !== undefined))) bad = true;
    if (bad) invalid.push(line);
    else rows.push({ name, ...fields });
  }
  return { rows, invalid };
}

module.exports = { count, MOD_KINDS, parseModStats, parseXpRows };
