// Discord only exposes mute/deafen and channel membership, not who is speaking.
const eligibleVoice = state => state?.member?.user && !state.member.user.bot &&
  !state.mute && !state.deaf && !state.suppress;
const key = state => state.guild.id + ":" + state.id;

function createActivity({ getGuild, policy, award, stopping = () => false }) {
  const voiceSince = new Map();
  let ticking = false;
  function voiceUpdate(before, after) {
    if (before.channelId !== after.channelId || eligibleVoice(before) !== eligibleVoice(after))
      voiceSince.delete(key(after));
  }
  async function voiceTick(guilds, now = Date.now()) {
    if (ticking) return;
    ticking = true;
    const observed = new Set(), ready = [];
    try {
      for (const guild of guilds) {
        if (guild.available === false) continue;
        const g = getGuild(guild.id), options = policy(g).voice;
        if (!g.leveling || options.mode !== "on") continue;
        const groups = new Map();
        for (const state of guild.voiceStates.cache.values()) {
          if (!state.channel || state.channelId === guild.afkChannelId || !eligibleVoice(state)) continue;
          if (!groups.has(state.channelId)) groups.set(state.channelId, []);
          groups.get(state.channelId).push(state);
        }
        for (const states of groups.values()) {
          if (states.length < options.members) continue;
          for (const state of states) {
            const id = key(state);
            observed.add(id);
            if (!voiceSince.has(id)) voiceSince.set(id, now);
            if (now - voiceSince.get(id) < options.seconds * 1000 || !eligibleVoice(state) || !state.channel) continue;
            if ((g.xp?.[state.id]?.activityLast?.voice ?? 0) + options.seconds*1000 > now) continue;
            ready.push({guild,state,g,channelId:state.channelId,since:voiceSince.get(id),antiAfk:options.antiAfk});
          }
        }
      }
      let cursor=0;
      await Promise.all(Array.from({length:Math.min(8,ready.length)},async()=>{
        while (!stopping() && cursor<ready.length) {
          const {guild,state,g,channelId,since,antiAfk}=ready[cursor++];
          const channel=state.channel;
          if (!eligibleVoice(state) || state.channelId !== channelId || !channel || voiceSince.get(key(state)) !== since) continue;
          const hours=Math.floor((now-since)/3600000);
          const xpFactor=antiAfk && hours>=3 ? Math.max(0.1,1/(hours-1)) : 1;
          await award({guild,channel,member:state.member,author:state.member.user,xpFactor},g,"voice")
            .catch(e => console.error("[voice XP]", e.code || e.name));
        }
      }));
    } finally {
      for (const id of voiceSince.keys()) if (!observed.has(id)) voiceSince.delete(id);
      ticking = false;
    }
  }

  async function reactionAdd(reaction, user) {
    const {guild,channel} = reaction.message;
    if (!guild || !channel || user.bot) return;
    const g = getGuild(guild.id), mode = policy(g).reaction.mode;
    if (stopping() || !g.leveling || mode === "off") return;
    const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
    if (!message?.author || message.author.bot || message.webhookId || message.system || message.author.id === user.id) return;
    const memberOf = id => guild.members.cache.get(id) || guild.members.fetch(id).catch(() => null);
    if (user.partial) {
      const reactor = (await memberOf(user.id))?.user;
      if (!reactor || reactor.bot) return;
    }
    const targets = [];
    if (mode === "add" || mode === "both") targets.push(user.id);
    if (mode === "receive" || mode === "both") targets.push(message.author.id);
    await Promise.all(targets.map(async id => {
      const member = await memberOf(id);
      if (member?.user && !member.user.bot) await award({guild,channel,member,author:member.user},g,"reaction");
    }));
  }
  return { voiceUpdate, voiceTick, reactionAdd };
}
module.exports = { createActivity };
