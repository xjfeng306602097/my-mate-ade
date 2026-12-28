import test from "node:test";
import assert from "node:assert/strict";
globalThis.window={mate:{}};
const {modelChoices,modelTarget}=await import("../web/views.js");
const {roleTarget,routeField}=await import("../web/team.js");

const initial={provider:"codex",model:"gpt-first",effort:"high"};
test("role picker does not pass another model's effort or unrelated task fields",()=>{
  assert.deepEqual(roleTarget({...initial,id:"task"},"codex","gpt-first"),initial);
  assert.deepEqual(roleTarget(initial,"claude","sonnet"),{provider:"claude",model:"sonnet"});
  assert.deepEqual(roleTarget(initial,"codex",""),{provider:"codex"});
  assert.deepEqual(roleTarget(initial,"codex","gpt-other"),{provider:"codex",model:"gpt-other"});
});
test("session and workflow models have separate selections, search combines name and provider",()=>{
  const s={models:{new:initial},plan:{nodes:[{id:"node",agent:"claude",model:"sonnet"}]}};
  assert.deepEqual(modelTarget(s),initial);
  assert.deepEqual(modelTarget(s,"node"),{provider:"claude",model:"sonnet"});
  const rows=[{provider:"codex",models:[{id:"gpt-other",name:"Other"},{id:"gpt-first",name:"Chosen <name>"}],source:"cli"},
    {provider:"claude",models:[{id:"other",name:"Other"}],source:"cache"}];
  const all=modelChoices(rows,initial);
  assert.ok(all.indexOf('data-value="gpt-first"') < all.indexOf('data-value="gpt-other"'));
  assert.match(all,/Chosen &lt;name&gt;/);
  assert.match(all,/跟随本机 Claude Code 配置/);
  const filtered=modelChoices(rows,initial,"OTHER  codex");
  assert.match(filtered,/gpt-other/);
  assert.doesNotMatch(filtered,/data-provider="claude"/);
  assert.match(modelChoices(rows,initial,"unlisted"),/没有匹配/);
});
test("node routing keeps the actual step id, searchable full model label and escaped titles",()=>{
  const steps=Array.from({length:5},(_,i)=>({kind:"write",title:"Plan <"+i+">",id:"node-"+i,round:1,...initial}));
  const html=routeField({round:1,steps},steps,"handler","处理节点","手动选择","node-3");
  assert.match(html,/name="handler" value="node-3"/);
  assert.match(html,/data-route-id="node-3" aria-pressed="true"/);
  assert.match(html,/搜索节点或模型/);
  assert.match(html,/Plan &lt;3&gt;/);
  assert.match(html,/gpt-first/);
  assert.doesNotMatch(html,/<select/);
});
