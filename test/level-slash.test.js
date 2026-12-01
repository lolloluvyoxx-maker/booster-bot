const { test } = require("node:test"),
  assert = require("node:assert/strict");
const { dispatch, commands } = require("../level-slash");
test("slash levelling defers once and uses the same config handler and permission gate", async () => {
  assert.deepEqual(
    commands.map((c) => c.toJSON().name),
    ["rank", "level", "leaderboard", "levelling"],
  );
  const args = [],
    events = [];
  const i = {
    isChatInputCommand: () => true,
    inGuild: () => true,
    commandName: "levelling",
    user: { id: "1" },
    memberPermissions: { has: () => false },
    options: {
      getSubcommand: () => "config",
      getUser: () => null,
      getString: () => "range 10 30",
    },
    deferReply: async () => events.push("defer"),
    reply: async () => events.push("denied"),
    editReply: async () => events.push("ok"),
  };
  const handlers = new Map([
    [
      "levelling",
      {
        fn: async (m, a, p) => {
          args.push(...a, p);
          await m.reply({ content: "ok" });
        },
      },
    ],
  ]);
  await dispatch(i, handlers, () => false, "!");
  await dispatch(i, handlers, () => true, "!");
  assert.deepEqual(events, ["denied", "defer", "ok"]);
  assert.deepEqual(args, ["config", "range", "10", "30", "!"]);
});
