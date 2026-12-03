const { LevelSyncError } = require("./level-sync");
const {MAX_LEVEL}=require("./levelling");

const PAGE_SIZE = 100;
const ID = /^\d{15,20}$/;
const MARKER = /\breached[ \t]+(?:lvl|level)\b/gi;
const ANNOUNCEMENT = /^(?:\*\*)?<@!?(\d{15,20})>(?:\*\*)?[ \t]*(?:has[ \t]+)?reached[ \t]+(?:lvl|level)[ \t]+(?:\*\*([1-9]\d*)\*\*|([1-9]\d*)(?!\*))(?![\w]|[.,]\d)/i;

function* componentTexts(components, depth = 0) {
  if (depth > 5 || !Array.isArray(components)) return;
  for (const component of components) {
    if (component?.type === 10) yield component.content;
    else if (component?.type === 17) yield* componentTexts(component.components, depth + 1);
  }
}

function messageTexts(message) {
  const texts = [message.content];
  for (const embed of message.embeds || []) {
    texts.push(embed.title, embed.description);
    for (const field of embed.fields || []) texts.push(field.name, field.value);
  }
  return [...texts, ...componentTexts(message.components)].filter((value) => typeof value === "string" && value.trim());
}

async function readLevelHistory({ publisher, listPage, signal, progress }) {
  const stats = { scanned: 0, authored: 0, announcements: 0, invalid: 0, unreadable: 0, levels: new Map(), invalidMessages: [] };
  let before;
  for (;;) {
    signal?.throwIfAborted();
    const page = await listPage({ limit: PAGE_SIZE, ...(before ? { before } : {}) });
    if (!Array.isArray(page) || page.length > PAGE_SIZE) throw new LevelSyncError("Discord returned an invalid channel history page.");
    if (!page.length) break;
    const seen = new Set();
    let oldest;
    for (const message of page) {
      const id = message?.id;
      if (typeof id !== "string" || !ID.test(id) || seen.has(id) || (before && BigInt(id) >= BigInt(before))) {
        throw new LevelSyncError("Discord returned a repeated or invalid history page. No sync changes were saved.");
      }
      seen.add(id);
      if (!oldest || BigInt(id) < BigInt(oldest)) oldest = id;
      if (message.author?.id !== publisher || message.author.bot !== true || message.webhook_id) continue;
      stats.authored++;
      const texts = messageTexts(message);
      if (!texts.length) {
        stats.unreadable++;
        if (stats.invalidMessages.length < 5) stats.invalidMessages.push(id);
        continue;
      }
      for (const body of texts) {
        const text = body.replace(/```[\s\S]*?(?:```|$)/g, "");
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.replace(/[\u00a0\u202f]/g, " ").trim();
          if (line.startsWith(">")) continue;
          const markers = [...line.matchAll(MARKER)];
          if (!markers.length) continue;
          const match = markers.length === 1 ? ANNOUNCEMENT.exec(line) : null;
          const level = Number(match?.[2] ?? match?.[3]);
          if (!match || !Number.isSafeInteger(level) || level < 1 || level > MAX_LEVEL) {
            stats.invalid++;
            if (stats.invalidMessages.length < 5 && !stats.invalidMessages.includes(id)) stats.invalidMessages.push(id);
            continue;
          }
          stats.announcements++;
          const member = match[1];
          stats.levels.set(member, Math.max(stats.levels.get(member) ?? 0, level));
        }
      }
    }
    stats.scanned += page.length;
    before = oldest;
    await progress?.(stats.scanned);
  }
  signal?.throwIfAborted();
  return stats;
}

module.exports = { readLevelHistory };
