const { ApplicationCommandType } = require("discord.js");

// Remove Discord registrations created by older deployments (both scopes).
// Context menu commands and component interactions are not slash commands.
async function removeSlashCommands(client, report) {
  const managers = [client.application.commands, ...[...client.guilds.cache.values()].map(g => g.commands)];
  for (const manager of managers) {
    if (!manager) continue;
    try {
      const commands = await manager.fetch();
      for (const command of commands.values()) {
        if (command.type !== ApplicationCommandType.ChatInput) continue;
        try { await manager.delete(command.id); }
        catch (error) { if (error.code !== 10063) report(error); }
      }
    } catch (error) { report(error); }
  }
}

module.exports = { removeSlashCommands };
