const {test}=require("node:test");
const assert=require("node:assert/strict");
const awardChat=require("../../src/features/leveling/chat-xp");
const levels=require("../../src/features/leveling/levelling");

test("a known cooldown skips the guild XP queue", async () => {
  const g={xp:{member:{total:10,last:Date.now()}},levelCooldown:60};
  const award=awardChat({...levels,withXpGuild:()=>assert.fail("cooldown entered guild queue")});
  await award({guild:{id:"guild"},author:{id:"member"}},g);
});
