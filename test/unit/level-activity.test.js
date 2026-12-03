const {test}=require("node:test");
const assert=require("node:assert/strict");
const {createActivity}=require("../../src/features/leveling/level-activity");
const {policy,assess,assessActivity}=require("../../src/features/leveling/levelling");
const {parseCurve,progression}=require("../../src/features/leveling/level-progression");

test("all three curves round each target level before summing, with stable boundaries",()=>{
  for(const [name,raw] of Object.entries({
    linear:l=>100*l+75, exponential:l=>5*l*l+50*l+75, constant:()=>1000,
  })){
    const {need,cumulative,levelOf}=progression({xpCurve:parseCurve(name,"0.53")});
    let total=0;
    for(let target=1;target<=50;target++){
      const cost=Math.round(raw(target)*53/100);
      assert.equal(need(target-1),cost);
      total+=cost;
      assert.equal(cumulative(target),total);
      assert.deepEqual(levelOf(total-1),{level:target-1,into:cost-1});
      assert.deepEqual(levelOf(total),{level:target,into:0});
    }
  }
  assert.equal(progression({}).cumulative(1),100);
  assert.equal(progression({xpCurve:parseCurve("linear","0.5")}).need(9),538);
  for (const xpCurve of [undefined, parseCurve("linear")]) {
    const { cumulative, levelOf } = progression({ xpCurve });
    assert.deepEqual(levelOf(String(cumulative(1001) + 2)), { level: 1001, into: 2 });
  }
});

test("flat is an alias for constant, including its multiplier and XP thresholds",()=>{
  const xpCurve=parseCurve("flat","0.75");
  assert.deepEqual(xpCurve,parseCurve("constant","0.75"));
  assert.deepEqual(xpCurve,{name:"constant",percent:75});
  const levels=progression({xpCurve});
  assert.equal(levels.cumulative(3),2250);
  assert.deepEqual(levels.levelOf(2249),{level:2,into:749});
  assert.deepEqual(levels.levelOf(2250),{level:3,into:0});
  assert.equal(parseCurve("flat","0"),null);
});

test("message word mode honors restrictions and additive boosters",()=>{
  const g={xpPolicy:{max:10,duplicate:0,mode:"perword",boosters:"stack",allowChannels:["parent"],
    role:{role:1.25},channel:{parent:1.1},boost:1}};
  const msg={author:{id:"user"},guild:{id:"guild"},content:"ciao tutti bb",channel:{id:"child",parentId:"parent"},
    member:{roles:{cache:new Map([["role",true]])}}};
  assert.equal(assess(msg,policy(g)).amount,27);
  assert.equal(assess({...msg,content:"... ...... ciao!"},policy(g)),null);
  assert.equal(assess({...msg,channel:{id:"elsewhere"}},policy(g)),null);
  g.xpPolicy.threads=false;
  assert.equal(assess({...msg,channel:{...msg.channel,isThread:()=>true}},policy(g)),null);
});

test("reaction rewards use actual eligible members, ignoring bots and self reactions",async()=>{
  const guild={id:"guild",members:{cache:new Map()}};
  for (const id of ["giver","receiver"]) guild.members.cache.set(id,{user:{id}});
  const g={leveling:true,xpPolicy:{reaction:{mode:"both"}}}, awards=[];
  const activity=createActivity({getGuild:()=>g,policy,award:async (m,_,source)=>awards.push([m.author.id,source])});
  const r={message:{guild,channel:{id:"channel"},author:{id:"receiver"}}};
  await activity.reactionAdd(r,{id:"giver"});
  await activity.reactionAdd(r,{id:"receiver"});
  await activity.reactionAdd(r,{id:"other",bot:true});
  assert.deepEqual(awards,[["giver","reaction"],["receiver","reaction"]]);
});

test("voice anti-afk and channel multipliers round together", () => {
  const settings = policy({xpPolicy:{voice:{mode:"on",min:3,max:3},channel:{voice:1.5}}});
  const voice = {author:{id:"member"},channel:{id:"voice"},xpFactor:0.5};
  assert.equal(assessActivity(voice, settings, "voice").amount, 2);
});

test("voice XP waits for the configured quorum, excludes muted members, and resets on movement",async()=>{
  const g={leveling:true,xpPolicy:{voice:{mode:"on",seconds:5,members:2}}}, awards=[];
  const guild={id:"guild",voiceStates:{cache:new Map()}};
  const activity=createActivity({getGuild:()=>g,policy,award:async m=>awards.push([m.author.id,m.channel.id])});
  const state=(id,mute)=>({guild,id,channelId:"one",channel:{id:"one"},mute,member:{user:{id}}});
  const a=state("a",false), b=state("b",true);
  guild.voiceStates.cache.set(a.id,a).set(b.id,b);
  await activity.voiceTick([guild],10000);
  b.mute=false;
  await activity.voiceTick([guild],15000);
  assert.equal(awards.length,0);
  await activity.voiceTick([guild],20000);
  assert.deepEqual(awards,[["a","one"],["b","one"]]);
  activity.voiceUpdate(b,{...b,channelId:"two"});
  b.channelId="two"; b.channel={id:"two"};
  await activity.voiceTick([guild],25000);
  assert.equal(awards.length,2);
});

test("highest mode combines the largest bonus and strongest penalty",()=>{
  const msg={author:{id:"u"},guild:{id:"g"},channel:{id:"c"},content:"valid message",
    member:{roles:{cache:new Map([["r",true]])}}};
  const cfg=fields=>policy({xpPolicy:{min:100,max:100,boosters:"highest",...fields}});
  assert.equal(assess(msg,cfg({channel:{c:0.5}})).amount,50);
  assert.equal(assess(msg,cfg({channel:{c:0.5},role:{r:3}})).amount,150);
  assert.equal(assess(msg,cfg({channel:{c:2},role:{r:3}})).amount,300);
  assert.equal(assess(msg,cfg({channel:{c:0.5},role:{r:3},boosters:"legacy"})).amount,150);
});
