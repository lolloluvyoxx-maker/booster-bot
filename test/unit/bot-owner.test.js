const {test}=require("node:test"), assert=require("node:assert/strict");
const {ownerAccess}=require("../../src/discord/bot-owner");

test("ownership fails closed, checks the application and respects explicit overrides",async t=>{
  const appOwner="100000000000000001", configured="100000000000000002";
  const prior=process.env.BOT_OWNER_ID;
  t.after(()=>{if(prior===undefined)delete process.env.BOT_OWNER_ID;else process.env.BOT_OWNER_ID=prior;});
  delete process.env.BOT_OWNER_ID;
  let calls=0;
  const app={fetch:async()=>{calls++;return {owner:{id:appOwner}};}};
  const access=ownerAccess(()=>app);
  assert.equal(access.isOwner("270644995390832651"),false);
  await Promise.all([access.resolve(),access.resolve()]);
  assert.equal(calls,1);
  assert.equal(access.isOwner(appOwner),true);
  process.env.BOT_OWNER_ID=configured+", 100000000000000003";
  assert.equal(access.isOwner(appOwner),false);
  assert.equal(access.isOwner(configured),true);
  assert.equal(access.isOwner("100000000000000003"),true);
});
