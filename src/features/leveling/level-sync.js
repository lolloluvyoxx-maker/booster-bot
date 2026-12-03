const {MAX_LEVEL}=require("./levelling");
const PAGE_SIZE = 1_000;
const SNOWFLAKE = /^\d{1,20}$/;

class LevelSyncError extends Error {}

function rewardMapping(guild, rewards, cumulative, allowEmpty = false) {
  if (!rewards || typeof rewards !== "object" || Array.isArray(rewards)) {
    throw new LevelSyncError("The level reward configuration is invalid.");
  }
  const entries = Object.entries(rewards);
  if (!entries.length && !allowEmpty) throw new LevelSyncError("Configure the existing level roles with levelreward map before syncing.");
  const byRole = new Map();
  for (const [key, id] of entries) {
    const level = Number(key);
    if (!/^[1-9]\d*$/.test(key) || level > MAX_LEVEL || typeof id !== "string" || id === guild.id || !guild.roles.cache.has(id)) {
      throw new LevelSyncError(`The reward configured for level ${key} is invalid or its role was deleted. Fix it before syncing.`);
    }
    if (byRole.has(id)) throw new LevelSyncError(`One role is configured for both level ${byRole.get(id).level} and level ${level}. Give each level role one mapping before syncing.`);
    byRole.set(id, { level, total: cumulative(level) });
  }
  return { byRole, signature: JSON.stringify(entries.sort(([a], [b]) => Number(a) - Number(b))) };
}

async function syncLevelRoles({ guild, getState, listPage, cumulative, commit, preview = false, history, signal }) {
  const { byRole, signature } = rewardMapping(guild, getState().levelRewards, cumulative, Boolean(history));
  let matchedLogs = 0, rolesOnly = 0;
  const minimums = new Map();
  let after = "0", scanned = 0;
  for (;;) {
    signal?.throwIfAborted();
    const page = await listPage({ limit: PAGE_SIZE, after });
    if (!Array.isArray(page) || page.length > PAGE_SIZE) throw new LevelSyncError("Discord returned an invalid member page.");
    const ids = new Set();
    const cursor = BigInt(after);
    let last = cursor;
    for (const member of page) {
      const id = member?.user?.id;
      if (typeof id !== "string" || !SNOWFLAKE.test(id) || BigInt(id) <= cursor || ids.has(id) || !Array.isArray(member.roles)) {
        throw new LevelSyncError("Discord returned an incomplete or repeated member page. Try the sync again.");
      }
      ids.add(id);
      const n = BigInt(id);
      if (n > last) last = n;
      if (member.user.bot) continue;
      let highest;
      for (const role of member.roles) {
        const reward = byRole.get(role);
        if (reward && (!highest || reward.level > highest.level)) highest = reward;
      }
      const loggedLevel = history?.levels.get(id);
      if (loggedLevel !== undefined) {
        matchedLogs++;
        if (!highest || loggedLevel > highest.level) highest = { level: loggedLevel, total: cumulative(loggedLevel) };
      } else if (highest) rolesOnly++;
      if (highest) minimums.set(id, highest);
    }
    scanned += page.length;
    if (page.length < PAGE_SIZE) break;
    after = last.toString();
  }

  // Re-read state after the last request to preserve XP gained during the scan.
  if (Number.isInteger(guild.memberCount) && scanned!==guild.memberCount) throw new LevelSyncError("Incomplete member scan. No changes were saved.");
  if (!scanned && guild.memberCount > 0) throw new LevelSyncError("Discord returned no members for this server. Try the sync again.");
  signal?.throwIfAborted();
  if (history && !preview && !matchedLogs) throw new LevelSyncError("No recognized announcements belong to current members. No sync changes were saved.");
  const state = getState();
  if (rewardMapping(guild, state.levelRewards, cumulative, Boolean(history)).signature !== signature) {
    throw new LevelSyncError("The level reward configuration changed during the scan. Run sync again.");
  }
  if (!state.xp || typeof state.xp !== "object" || Array.isArray(state.xp)) {
    throw new LevelSyncError("The stored XP data is invalid.");
  }
  let next = null, raised = 0, rewardHistory = 0;
  for (const [id, { level, total }] of minimums) {
    const previous = state.xp[id];
    const totalValue=typeof previous?.total==="string" && /^\d+$/.test(previous.total)?Number(previous.total):previous?.total;
    if (Object.hasOwn(state.xp, id) && (!previous || !Number.isSafeInteger(totalValue) || totalValue < 0)) {
      throw new LevelSyncError(`The stored XP for member ${id} is invalid. No sync changes were saved.`);
    }
    const oldTotal = totalValue ?? 0;
    const oldFloor = previous?.syncedRewardLevel ?? 0;
    if (oldTotal >= total && oldFloor >= level) continue;
    if (oldTotal < total) raised++;
    if (oldFloor < level) rewardHistory++;
    if (!preview) {
      next ??= { ...state.xp };
      next[id] = { last: 0, ...previous, total: Math.max(oldTotal, total), syncedRewardLevel: Math.max(oldFloor, level) };
    }
  }
  if (next) await commit(state, next);
  return { scanned, matched: minimums.size, raised, rewardHistory,
    ...(history ? { matchedLogs, rolesOnly, unmatchedLogs: history.levels.size - matchedLogs } : {}) };
}

module.exports = { LevelSyncError, syncLevelRoles };
