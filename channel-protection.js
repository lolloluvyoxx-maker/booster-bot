const {ChannelType,PermissionFlagsBits:P}=require("discord.js");
const textTypes=new Set([ChannelType.GuildText,ChannelType.GuildAnnouncement,ChannelType.GuildForum,ChannelType.GuildMedia]);
const voiceTypes=new Set([ChannelType.GuildVoice,ChannelType.GuildStageVoice]);

function lockPermissions(channel) {
  if (textTypes.has(channel.type)) return ["SendMessages","SendMessagesInThreads","CreatePublicThreads","CreatePrivateThreads"];
  if (voiceTypes.has(channel.type)) return ["Speak","SendMessages"];
  return [];
}
function overwriteValue(channel,id,flag) {
  const overwrite=channel.permissionOverwrites.cache.get(id);
  return overwrite?.allow.has(P[flag]) ? true : overwrite?.deny.has(P[flag]) ? false : null;
}

// Snapshot before the API call, so a failed reply or restart remains recoverable.
async function protect(channel,role,records,key,flags,scope,persist,reason) {
  if (!channel.permissionOverwrites?.cache || !flags.length) return "failed";
  const prior=records[key];
  const current=Object.fromEntries(flags.map(flag=>[flag,overwriteValue(channel,role.id,flag)]));
  if (prior) {
    if (prior.scope !== scope) return "busy";
    if (flags.every(flag=>current[flag]===false)) return "already";
    // A lost reply may have applied the edit. Retry only if the freshly fetched
    // overwrite still matches the saved original in every affected field.
    if (!flags.every(flag=>Object.hasOwn(prior.before,flag) && current[flag]===prior.before[flag])) return "busy";
  } else {
    records[key]={before:current,scope};
    try { await persist(); } catch(e) { delete records[key]; throw e; }
  }
  try {
    if (flags.some(flag=>current[flag]!==false))
      await channel.permissionOverwrites.edit(role,Object.fromEntries(flags.map(flag=>[flag,false])),{reason});
    return "applied";
  } catch(e) {
    if ([50001,50013].includes(Number(e.code))) {
      const saved=records[key];
      delete records[key];
      try { await persist(); } catch(error) { records[key]=saved; throw error; }
    }
    return "failed";
  }
}
async function restore(channel,role,records,key,scope,persist) {
  const record=records[key];
  if (!record || record.scope !== scope) return "missing";
  if (channel?.gone) {
    delete records[key];
    try { await persist(); } catch(e) { records[key]=record;throw e; }
    return "gone";
  }
  if (!channel?.permissionOverwrites?.cache) return "failed";
  const permissions={};
  let skipped=false;
  for (const [flag,before] of Object.entries(record.before)) {
    const current=overwriteValue(channel,role.id,flag);
    if (current === before) continue;
    if (current === false) permissions[flag]=before;
    else skipped=true; // A moderator changed this overwrite; preserve it.
  }
  try {
    if (Object.keys(permissions).length) await channel.permissionOverwrites.edit(role,permissions);
  } catch { return "failed"; }
  delete records[key];
  try { await persist(); } catch(e) { records[key]=record;throw e; }
  return skipped ? "skipped" : "restored";
}
module.exports={lockPermissions,protect,restore};
