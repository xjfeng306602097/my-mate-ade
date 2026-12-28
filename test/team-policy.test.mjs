import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { createTeam, executeTeam, recoverTeam, updateTeam } from "../dist/dag/team.js";

const lead = {provider:"codex",model:"gpt-5.4"};
const reviewer = {provider:"claude",model:"sonnet"};
const options = {orchestration:"dag",agents:[lead,reviewer],writer:lead,reviewer,auto:false,reviewPolicy:"auto",independentReview:true};
const task = (id,depends_on=[],kind="inspect") => ({
  ...lead,id,name:id,kind,depends_on,instruction:"实现 "+id,
});
const plan = nodes => ({criteria:[{id:"verify",title:"审核结果"}],nodes});
const pass = {checks:[{id:"verify",status:"passed",evidence:"测试成功"}]};
const answer = reply => ({text:typeof reply === "string" ? reply : JSON.stringify(reply),
  inputTokens:6,outputTokens:4,threadId:randomUUID()});
const fresh = settings => createTeam("协作",lead,{...options,...settings});
const command = (team,action,fields={}) => updateTeam(team,{action,...fields});
const run = async (team,results,extra={}) => {
  const calls=[],saves=[];
  await executeTeam(team,{ownerId:"test",workspaceId:"project",directory:"temp",context:"",
    preview:()=>{},signal:new AbortController().signal,save:s=>saves.push(s),run:async turn=>{
      calls.push(turn);
      const next=results[calls.length-1];
      return typeof next==="function"?next(turn):answer(next);
    },...extra});
  assert.equal(calls.length,results.length);
  return {calls,team:saves.at(-1),saves};
};

test("input manifest tracks only delivered handoffs and stores no duplicate context", async () => {
  const {team:draft}=await run(fresh(),[plan([task("a"),task("b",["a"])])]);
  const {team}=await run(command(draft,"dispatch"),["first","second",pass],{context:"x".repeat(16000)});
  const inputs=team.steps.find(s=>s.title==="b").attempts.at(-1).inputs;
  assert.deepEqual(inputs.upstream,["r1-task-a"]);
  assert.equal(inputs.shortenedContext,true);
  assert.ok(inputs.contextChars < 16000);
  assert.doesNotMatch(JSON.stringify(inputs),/first|xxxxxx/);
});

test("live editing pauses first, preserves interrupted and completed receipts and rewires the final reviewer", async () => {
  const original = [task("a"),task("b",["a"]),task("c",["b"]),task("remove",["b"])];
  const {team:draft} = await run(fresh(),[plan(original)]);
  assert.equal(draft.versions.length,1);
  assert.deepEqual(draft.versions[0].changes.added,draft.steps.slice(1,-1).map(n=>n.id));
  const working=command(draft,"dispatch");
  assert.throws(()=>command(working,"save_plan",{nodes:original}),/不支持/);
  const stop=new AbortController();
  const {team:active}=await run(working,["已分析",()=>{stop.abort();return answer("过期回复");}],{signal:stop.signal});
  const paused=command(active,"pause");
  const updated=[...original.slice(0,2),task("added",["a"]),{...task("c",["added","b"],"write"),mode:"default",effort:"xhigh"}];
  for (const id of ["a","b"]) {
    assert.throws(()=>command(paused,"save_plan",{nodes:updated.map(t=>t.id===id?{...t,name:"篡改"}:t)}),/执行记录/);
  }
  assert.throws(()=>command(paused,"save_plan",{nodes:[task("replacement")]}),/执行记录/);
  assert.throws(()=>command(paused,"save_plan",{nodes:[...original,task("cycle",["cycle"])]}));
  const saved=command(paused,"save_plan",{nodes:updated});
  assert.equal(saved.phase,"paused");
  assert.deepEqual(saved.steps.slice(1,3),paused.steps.slice(1,3));
  assert.deepEqual(saved.steps.at(-1).depends_on,["r1-task-c"]);
  assert.equal(saved.versions.length,2);
  assert.deepEqual(saved.versions[1].changes,{added:["r1-task-added"],removed:["r1-task-remove"],changed:["r1-task-c"]});
  assert.equal(JSON.stringify(saved.versions).includes("已分析"),false);
  const recovered=recoverTeam(JSON.parse(JSON.stringify(saved)));
  const finished=await run(command(recovered,"resume"),["b","added","c",pass]);
  assert.equal(finished.team.phase,"ready");
  assert.equal(finished.calls[2].effort,"xhigh");
  assert.equal(finished.team.versions.length,2);
  assert.equal(finished.team.steps[2].attempts.length,2);
  assert.equal(finished.team.spent.calls,7);
});

test("editing a human gate does not approve or erase it and invalid authority is rejected",async()=>{
  const first={...task("a"),review_after:true};
  const second=task("b",["a"],"write");
  const {team:draft}=await run(fresh({reviewPolicy:"key"}),[plan([first,{...second,mode:"full"}])]);
  assert.equal(draft.steps[2].mode,undefined);
  const {team:held}=await run(command(draft,"dispatch"),["方案"]);
  assert.equal(held.phase,"awaiting_review");
  for (const forbidden of [
    [{...first,review_after:false},second],[{...first,mode:"default"},second],
    [first,{...second,mode:"full"}],[first,{...second,mode:"auto"}],[first,{...second,effort:"invalid"}],
  ]) assert.throws(()=>command(held,"save_plan",{nodes:forbidden}));
  const saved=command(held,"save_plan",{nodes:[first,{...second,mode:"read-only"}]});
  assert.equal(saved.phase,"awaiting_review");
  assert.equal(saved.reviewId,held.reviewId);
  assert.equal(saved.steps[1].attempts[0].decision,undefined);
  const finished=await run(command(saved,"approve_step",{node_id:saved.reviewId}),["核对",pass]);
  assert.equal(finished.calls[0].mode,"read-only");
  assert.equal(finished.team.phase,"ready");
});

test("only the host catalog can grant new model-specific effort levels",async()=>{
  const lookup=(provider,model)=>provider==="codex" && model==="private-model"?["ultra"]:undefined;
  const {team:draft}=await run(fresh(),[plan([task("a")])]);
  const node={...task("a"),model:"private-model",effort:"ultra",supportedEfforts:["ultra","high"]};
  assert.throws(()=>command(draft,"save_plan",{nodes:[node]}),/思考强度/);
  assert.throws(()=>updateTeam(draft,{action:"save_plan",nodes:[{...node,effort:"high"}]},lookup),/思考强度/);
  const saved=updateTeam(draft,{action:"dispatch",nodes:[node]},lookup);
  const result=await run(saved,["a",pass],{modelEfforts:lookup});
  assert.equal(result.calls[0].effort,"ultra");
  assert.deepEqual(result.calls[0].supportedEfforts,["ultra"]);
  assert.equal(result.team.phase,"ready");
});

test("parallel calls cannot exceed the global cap; raising it resumes without replaying completed work",async()=>{
  const {team:draft}=await run(fresh({budget:{calls:3}}),[plan([task("a"),task("b"),task("c")])]);
  const {team:paused}=await run(command(draft,"dispatch"),[async()=>{await wait(35);return answer("a");},"b"]);
  assert.equal(paused.phase,"paused");
  assert.equal(paused.budgetStop,"calls");
  assert.equal(paused.spent.calls,3);
  assert.equal(paused.spent.tokens,30);
  assert.equal(paused.spent.unknown,0);
  assert.equal(paused.steps[3].attempts.length,0);
  assert.equal(paused.steps[1].status,"completed");
  assert.equal(paused.steps[2].status,"completed");
  const reset=command(paused,"budget",{budget:{calls:5}});
  assert.equal(reset.budgetStop,undefined);
  const finished=await run(command(reset,"resume"),["c",pass]);
  assert.equal(finished.team.phase,"ready");
  assert.equal(finished.team.spent.calls,5);
  assert.equal(finished.team.spent.tokens,50);
  assert.ok(finished.team.spent.ms>=30);
});

test("token budgets stop on known receipts, missing usage is disclosed and failed calls still count",async()=>{
  const {team:draft}=await run(fresh({budget:{tokens:11}}),[plan([task("a"),task("b",["a"]),task("c",["b"])])]);
  const {team:paused}=await run(command(draft,"dispatch"),[()=>({text:"a"}),"b"]);
  assert.equal(paused.budgetStop,"tokens");
  assert.equal(paused.spent.tokens,20);
  assert.equal(paused.spent.unknown,1);
  const {team:failed}=await run(command(command(paused,"budget",{budget:{calls:4}}),"resume"),[()=>{throw Error("failed");}]);
  assert.equal(failed.phase,"blocked");
  const held=await run(command(failed,"retry"),[]);
  assert.equal(held.team.budgetStop,"calls");
  assert.equal(held.team.spent.calls,4);
  assert.equal(held.team.spent.unknown,2);
  const finished=await run(command(command(held.team,"budget",{budget:{}}),"resume"),["c",pass]);
  assert.equal(finished.team.phase,"ready");
  assert.equal(finished.team.spent.calls,6);
});

test("a queued steering continuation cannot be lost at a call boundary",async()=>{
  const steering=new Map();
  const {team:draft}=await run(fresh({budget:{calls:2}}),[plan([task("a"),task("b",["a"])])]);
  const {team:paused}=await run(command(draft,"dispatch"),[turn=>{
    steering.get(turn.nodeId)("重新检查数据源",1,"queue",()=>{});
    return answer("未经修订的分析");
  }],{steering});
  assert.equal(paused.phase,"paused");
  assert.equal(paused.steps[1].status,"pending");
  assert.equal(paused.steps[2].attempts.length,0);
  const resumed=command(command(paused,"budget",{budget:{calls:5}}),"resume");
  const completed=await run(resumed,["修订版","下游",pass]);
  assert.match(completed.calls[0].prompt,/重新检查数据源/);
  assert.equal(completed.calls[0].nodeId,paused.steps[1].id);
  assert.equal(completed.team.spent.calls,5);
  assert.equal(completed.team.phase,"ready");
});

test("wall time aborts an in-flight provider and excludes time spent awaiting the user",async()=>{
  for (const budget of [{calls:0},{seconds:1.5},{seconds:2147484},{tokens:-1},{fake:1},null,"1"])
    assert.throws(()=>fresh({budget}));
  const {team:draft}=await run(fresh({budget:{seconds:1}}),[plan([task("a")])]);
  assert.equal(draft.spent.asOf,undefined);
  await wait(1050);
  const paused=await run(command(draft,"dispatch"),[turn=>new Promise((_,reject)=>{
    turn.signal.addEventListener("abort",()=>reject(Error("interrupted")),{once:true});
  })]);
  assert.equal(paused.team.budgetStop,"seconds");
  assert.equal(paused.team.phase,"paused");
  assert.equal(paused.team.steps[1].status,"interrupted");
  assert.ok(paused.team.spent.ms>=980);
  assert.equal(paused.team.spent.asOf,undefined);
  const continued=command(command(paused.team,"budget",{budget:{seconds:5}}),"resume");
  assert.equal((await run(continued,["a",pass])).team.phase,"ready");
});

test("session dispatcher keeps a node-level downgrade under an elevated supervisor, with retry-safe budget commands",async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-team-policy-")));
  const project=join(root,"project");
  mkdirSync(project);
  const calls=[];
  const nodes=[task("a",[],"write"),task("b",["a"],"write")];
  const core=createCore(join(root,"store"), async turn=>{
    calls.push(turn);
    return answer([plan(nodes),"a","b",pass][calls.length-1]);
  },async()=>options.agents.map(a=>({id:a.provider,available:true,status:"signed_in"})),
  async()=>({source:"none",models:[]}));
  t.after(()=>{core.stop();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  await core.scan();
  const access={clientId:"desktop",canElevate:()=>true,confirmFull:async()=>true};
  const workspace_id=core.workspaces.add(project).id;
  const {session:{session_id:id}}=await core.dispatch("session.create",{...lead,workspace_id,mode:"full",
    team:options,prompt:"协作",request_id:randomUUID()},access);
  const get=async()=> (await core.dispatch("session.get",{id},access)).session;
  const until=async phase=>{
    for(let i=0;i<200;i++){const row=await get();if(row.team.phase===phase)return row;await wait(15);}
    assert.fail("phase "+(await get()).team.phase);
  };
  const send=async(operation,fields={})=> (await core.dispatch("session.command",{
    id,action:"team",operation,revision:(await get()).revision,request_id:randomUUID(),...fields},access)).session;
  const draft=await until("planned");
  const request={request_id:randomUUID(),revision:draft.revision,budget:{calls:4}};
  const budget=await send("budget",request);
  assert.equal((await send("budget",request)).revision,budget.revision);
  await assert.rejects(()=>send("budget",{...request,budget:{calls:8}}));
  await send("save_plan",{nodes:[{...nodes[0],mode:"default",effort:"high"},nodes[1]]});
  await send("dispatch");
  const finished=await until("ready");
  assert.equal(finished.team.spent.calls,4);
  assert.equal(calls[1].mode,"default");
  assert.equal(calls[1].effort,"high");
  assert.equal(calls[1].allowElevated,undefined);
  assert.equal(calls[2].mode,"full");
  assert.equal(calls[2].allowElevated,true);
  assert.equal(calls[3].mode,"plan");
});
