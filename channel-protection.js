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
  if (records[key]) return records[key].scope === scope &&
    flags.every(flag=>overwriteValue(channel,role.id,flag)===false) ? "already" : "busy";
  const before=Object.fromEntries(flags.map(flag=>[flag,overwriteValue(channel,role.id,flag)]));
  records[key]={before,scope};
  try { await persist(); } catch(e) { delete records[key]; throw e; }
  try {
    if (flags.some(flag=>before[flag]!==false))
      await channel.permissionOverwrites.edit(role,Object.fromEntries(flags.map(flag=>[flag,false])),{reason});
    return "applied";
  } catch { return "failed"; }
}
async function restore(channel,role,records,key,scope,persist) {
  const record=records[key];
  if (!record || record.scope !== scope) return "missing";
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
