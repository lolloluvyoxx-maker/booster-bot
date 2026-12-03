const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ApplicationCommandType:Type } = require("discord.js");
const {removeSlashCommands}=require("../../src/discord/prefix-commands");
const {parseLevelFile}=require("../../src/features/leveling/level-import-file");
const {configure,policy,assess}=require("../../src/features/leveling/levelling");

test("cleanup removes old slash registrations in both scopes and leaves context menus",async()=>{
  const deleted=[],errors=[];
  const manager=(scope,...commands)=>({fetch:async()=>commands,delete:async id=>deleted.push([scope,id])});
  const slash=id=>({id,type:Type.ChatInput});
  const client={application:{commands:manager("global",slash("rank"),{id:"user",type:Type.User})},guilds:{cache:new Map([
    ["unavailable",{commands:{fetch:async()=>{throw Error("unavailable");}}}],
    ["test",{commands:manager("guild",slash("xp"),{id:"message",type:Type.Message})}],
  ])}};
  await removeSlashCommands(client,error=>errors.push(error.message));
  assert.deepEqual(deleted,[["global","rank"],["guild","xp"]]);
  assert.deepEqual(errors,["unavailable"]);
});

test("CSV and JSON exports accept supported formats and keep snowflake IDs exact",()=>{
  const id="100000000000000001", other="100000000000000002", floor=level=>level*500;
  assert.deepEqual(parseLevelFile(
    `\uFEFF"user_id";"nickname";"level";"xp"\r\n"${id}";"A; ""nick""";"2";"20"\r\n${id};B;1;1500\r\n`, "test.csv",floor
  ),{ rows:[{name:id,total:1500}],invalid:[] });
  const parsed=parseLevelFile(JSON.stringify({users:[{id,xp:1,level:2},{id:other,xp:-9,level:2},{id:Number(id),xp:999}]}),"test.json",floor);
  assert.deepEqual(parsed.rows,[{name:id,total:1000}]);
  assert.equal(parsed.invalid.length,2);
  assert.throws(()=>parseLevelFile('user_id,xp\n"unfinished',"test.csv",floor),/quoted/);
  assert.deepEqual(parseLevelFile(
    `user_id,total_xp,level,role_level\n${id},,,1001\n${other},20,,12`, "roster.csv", floor,
  ), {rows:[{name:id,total:floor(1001),roleLevel:1001},{name:other,total:20}],invalid:[]});
});

test("a time-limited bonus applies to the intended member and category restrictions include threads",()=>{
  const uid="100000000000000001", category="100000000000000021", now=1_000_000;
  const g={xpPolicy:{min:20,max:20,duplicate:0,boosters:"stack"}};
  const msg={author:{id:uid},guild:{id:"guild"},content:"a test message",channel:{id:"thread",parentId:"forum",parent:{parentId:category}}};
  g.xpPolicy=configure(policy(g),["bonus","user",uid,"1.5","1"],now);
  assert.equal(assess(msg,policy(g),now).amount,30);
  assert.equal(assess({...msg,author:{id:"another"}},policy(g),now).amount,20);
  assert.equal(assess(msg,policy(g),now+60000).amount,20);
  g.xpPolicy=configure(policy(g),["exclude","channel",category,"on"]);
  assert.equal(assess(msg,policy(g),now),null);
});
