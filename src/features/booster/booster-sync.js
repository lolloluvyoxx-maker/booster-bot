const { Routes } = require("discord.js");

// List through REST rather than making a large, all-or-nothing Gateway request.
async function listBoostMembers(guild, signal) {
  const found = new Map();
  let after = "0";
  for (;;) {
    const page = await guild.client.rest.get(Routes.guildMembers(guild.id), {
      query: new URLSearchParams({ limit: "1000", after }),
      signal,
    });
    if (!Array.isArray(page) || page.length > 1000)
      throw new Error("invalid member page");
    if (!page.length) {
      if (
        !Number.isSafeInteger(guild.memberCount) ||
        found.size !== guild.memberCount
      )
        throw new Error("incomplete member roster");
      return found;
    }
    const cursor = BigInt(after);
    let last = cursor;
    for (const member of page) {
      const id = member?.user?.id;
      if (
        typeof id !== "string" ||
        !/^\d{1,20}$/.test(id) ||
        BigInt(id) <= cursor ||
        found.has(id) ||
        !Array.isArray(member.roles)
      )
        throw new Error("invalid or repeated member");
      if (BigInt(id) > last) last = BigInt(id);
      found.set(id, member);
    }
    after = last.toString();
  }
}

async function freshBoostMember(guild, id) {
  try {
    const member = await guild.members.fetch({
      user: id,
      force: true,
      cache: false,
    });
    if (!member || member.partial) throw new Error("uncertain membership");
    return member;
  } catch (e) {
    if (Number(e.code) === 10007) return null;
    throw e;
  }
}

module.exports = { listBoostMembers, freshBoostMember };

// Finish planning every candidate before making a destructive request.
async function guardedSweep({
  ids,
  inspect,
  valid,
  state,
  persist,
  alert,
  notify,
  onKick,
  dry,
  now = Date.now(),
  graceMs,
  maxCount = 5,
  maxPercent = 10,
  population,
  source,
  target,
}) {
  const result = { kicked: 0, candidates: [], pending: 0, blocked: false };
  const started = [];
  const next = {},
    grants = [];
  for (const id of ids) {
    const row = await inspect(id);
    if (!row) continue;
    if (row.grant) grants.push(id);
    if (!row.candidate) continue;
    const recorded = state.pending?.[id];
    const known =
      state.target === target &&
      Number.isSafeInteger(recorded) &&
      recorded >= 0 &&
      recorded <= now;
    const since = known ? recorded : now;
    if (!known) started.push(id);
    next[id] = since;
    result.candidates.push(id);
    if (now - since < graceMs) result.pending++;
  }
  if (!valid()) throw new Error("configuration changed");
  if (!dry) {
    state.target = target;
    state.pending = next;
    await persist();
    for (const id of grants) {
      if (!valid()) throw new Error("configuration changed");
      const fresh = await inspect(id);
      if (fresh?.grant && valid()) await fresh.grant();
    }
  }
  if (
    result.candidates.length > maxCount ||
    result.candidates.length * 100 > population * maxPercent
  ) {
    result.blocked = true;
    if (!dry)
      await alert(
        "Sweep stopped: " +
          result.candidates.length +
          "/" +
          population +
          " candidates exceed the safety limit.",
      );
    return result;
  }
  if (dry) return result;
  if (notify)
    for (const id of started) {
      if (!valid()) throw new Error("configuration changed");
      await notify(id, now + graceMs);
    }
  for (const [id, since] of Object.entries(next)) {
    if (now - since < graceMs || state.pending[id] !== since) continue;
    const entry = {
      id,
      source,
      target,
      since,
      at: Date.now(),
      reason: "no current source boost; grace elapsed",
      status: "checking",
    };
    (state.audit ??= []).push(entry);
    await persist(); // An uncertain request after a crash remains visible in the audit.
    if (!valid()) throw new Error("configuration changed");
    const row = await inspect(id);
    if (!valid()) throw new Error("configuration changed");
    if (!row?.candidate || state.pending[id] !== since)
      entry.status = "cancelled";
    else {
      try {
        await row.kick();
        entry.status = "kicked";
        result.kicked++;
      } catch (e) {
        entry.status = "unconfirmed";
        await persist();
        throw e;
      }
    }
    delete state.pending[id];
    await persist();
    if (entry.status === "kicked") await onKick?.(id);
  }
  return result;
}
module.exports.guardedSweep = guardedSweep;
