const { SlashCommandBuilder, PermissionFlagsBits: P } = require("discord.js");
const commands = [
  new SlashCommandBuilder()
    .setName("rank")
    .setDescription("Show a member’s level and XP")
    .addUserOption((o) => o.setName("member").setDescription("Server member")),
  new SlashCommandBuilder()
    .setName("level")
    .setDescription("Show a member’s level and XP")
    .addUserOption((o) => o.setName("member").setDescription("Server member")),
  new SlashCommandBuilder()
    .setName("leaderboard")
    .setDescription("Show the XP leaderboard"),
  new SlashCommandBuilder()
    .setName("levelling")
    .setDescription("Manage XP")
    .addSubcommand((s) =>
      s
        .setName("status")
        .setDescription("Show XP status")
        .addUserOption((o) =>
          o.setName("member").setDescription("Server member"),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("config")
        .setDescription("View or edit XP settings")
        .addStringOption((o) =>
          o.setName("setting").setDescription("For example: range 15 25"),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("doctor")
        .setDescription("Check XP storage and role permissions"),
    ),
];
async function register(manager) {
  const existing = await manager.fetch();
  for (const builder of commands) {
    const data = builder.toJSON(),
      old = existing.find((x) => x.name === data.name && x.type === 1);
    if (!old) await manager.create(data);
    else if (!old.equals(data)) await manager.edit(old.id, data);
  }
}
async function dispatch(i, handlers, isOwner, prefix) {
  if (
    !i.isChatInputCommand?.() ||
    !commands.some((c) => c.name === i.commandName)
  )
    return false;
  if (
    !i.inGuild() ||
    (i.commandName === "levelling" &&
      !isOwner(i.user.id) &&
      !i.memberPermissions?.has(P.ManageGuild))
  ) {
    await i.reply({
      content: "This command requires the appropriate server permissions.",
      flags: 64,
    });
    return true;
  }
  await i.deferReply();
  const a = i.commandName === "levelling" ? [i.options.getSubcommand()] : [];
  const id = i.options.getUser("member")?.id;
  if (id) a.push(id);
  const setting = i.options.getString("setting");
  if (setting) a.push(...setting.trim().split(/\s+/));
  const m = {
    guild: i.guild,
    member: i.member,
    author: i.user,
    client: i.client,
    channel: i.channel,
    mentions: {},
    reply: (payload) => i.editReply(payload),
  };
  try {
    await handlers.get(i.commandName).fn(m, a, prefix);
  } catch (e) {
    console.error("[level slash]", e.code || e.name);
    await i.editReply({ content: "Command failed. Please retry." });
  }
  return true;
}
module.exports = { commands, register, dispatch };
