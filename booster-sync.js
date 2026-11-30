const { Routes } = require("discord.js");

// List through REST rather than making a large, all-or-nothing Gateway request.
async function listBoostMembers(guild, signal) {
  const found = new Map();
  let after = "0";
  for (;;) {
    const page = await guild.client.rest.get(Routes.guildMembers(guild.id), {
      query: new URLSearchParams({ limit: "1000", after }), signal,
    });
    if (!Array.isArray(page) || page.length > 1000) throw new Error("invalid member page");
    if (!page.length) {
      if (!found.size && guild.memberCount > 0) throw new Error("member list unexpectedly empty");
      return found;
    }
    const cursor = BigInt(after);
    let last = cursor;
    for (const member of page) {
      const id = member?.user?.id;
      if (typeof id !== "string" || !/^\d{1,20}$/.test(id) || BigInt(id) <= cursor ||
          found.has(id) || !Array.isArray(member.roles)) throw new Error("invalid or repeated member");
      if (BigInt(id) > last) last = BigInt(id);
      found.set(id, member);
    }
    after = last.toString();
  }
}

async function freshBoostMember(guild, id) {
  try { return await guild.members.fetch({ user: id, force: true, cache: false }); }
  catch (e) {
    if (Number(e.code) === 10007) return null;
    throw e;
  }
}

module.exports = { listBoostMembers, freshBoostMember };
