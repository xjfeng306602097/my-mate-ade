import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { gitRequest } from "../dist/git-operations.js";
import { createCore } from "../dist/core.js";
import { AgentFailure } from "../dist/agents/failure.js";
import { TurnPool } from "../dist/agents/turn-pool.js";
import { QuotaBudget } from "../dist/usage/quota-budget.js";
import { AccountProfiles } from "../dist/usage/profiles.js";
import { isolateEnvironment } from "../dist/agents/temporary-profile.js";

const phone = {clientId:"mobile:test",projectLevel:()=>({level:"edit"})};
const response = (threadId=randomUUID())=>({text:"ok",threadId,inputTokens:2,outputTokens:3});
const create = (core,fields={},client)=>core.dispatch("session.create",
  {request_id:randomUUID(),provider:"codex",prompt:"start",...fields},client);
const send = (core,s,fields={},client)=>core.dispatch("session.command",
  {id:s.session_id,revision:s.revision,action:"send",request_id:randomUUID(),prompt:"follow",...fields},client);
async function done(core,id) {
  for (let i=0;i<500;i++) {
    const {session} = await core.dispatch("session.get",{id});
    if (!["running","reviewing"].includes(session.status)) {
      if (session.workspace_id) await core.waitForSnapshots(session.workspace_id);
      return session;
    }
    await delay(20);
  }
  assert.fail("timeout");
}
function temp(t) {
  const root=mkdtempSync(join(tmpdir(),"ade-accounts-"));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}
async function setup(t,run,readers={},maxParallelTurns=1) {
  const root=mkdtempSync(join(tmpdir(),"ade-profile-host-"));
  const store=join(root,"state"),project=join(root,"demo");
  mkdirSync(project);
  writeFileSync(join(project,"todo"),"old");
  const init=()=>createCore(store,run,async()=>["codex","claude","gemini"].map(id=>({id,status:"signed_in",available:true})),
    async()=>({source:"none",models:[]}),readers,undefined,{triggerScheduler:false,maxParallelTurns});
  let core=init();
  t.after(async()=>{
    for (const ws of core.workspaces.list()) await core.waitForSnapshots(ws.id);
    core.stop();
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  await core.scan();
  const ws=core.workspaces.add(project);
  const add=async (name,extra={})=>(await core.dispatch("account.save",{name,provider:"codex",workspace_ids:[ws.id],...extra})).account;
  return {core,ws,store,add,async restart(){core.stop();core=init();await core.scan();return core;}};
}

test("forecast requires two comparable readings, window and retry gates survive restart without labels",t=>{
  let now=Date.now();
  const root=temp(t), a={provider:"codex",accountId:randomUUID()}, b={provider:"codex",accountId:randomUUID()};
  const instantiate=()=>new QuotaBudget(()=>now,5000,root);
  let budget=instantiate();
  const reset=now+24*3600_000;
  const w=usedPercent=>[{label:"private-window",usedPercent,resetsAt:new Date(reset).toISOString()}];
  budget.observe(a,w(70)); now+=3000;
  budget.observe(a,w(72));
  assert.equal(budget.report(a,w(72)).forecasts[0].percent_per_hour,undefined);
  now+=597_000;
  budget.observe(a,w(80));
  const report=budget.report(a,w(80));
  assert.equal(report.paused_until,undefined);
  assert.deepEqual(report.forecasts,[{label:"private-window",remaining_percent:20,percent_per_hour:60,warning:true,
    exhausts_at:new Date(now+1_200_000).toISOString()}]);
  budget.observe(a,w(65),now-3000);
  assert.deepEqual(budget.report(a,w(80)),report);
  budget.observe(a,w(100));
  assert.equal(budget.deadline(budget.key(a)),reset);
  budget.reject(b);
  const raw=readFileSync(join(root,"agent-cooldowns.json"),"utf8");
  for (const secret of [a.accountId,b.accountId,"private-window","codex"]) assert.equal(raw.includes(secret),false);
  budget=instantiate();
  assert.equal(budget.deadline(budget.key(a)),reset);
  assert.equal(budget.deadline(budget.key(b)),now+5000);
  assert.equal(budget.deadline(budget.key({provider:"codex"})),0);
  now+=1;
  budget.observe(a,w(10));
  assert.equal(budget.deadline(budget.key(a)),0);
  assert.equal(budget.report(a,w(10)).forecasts[0].exhausts_at,undefined);
  now+=5000;
  assert.equal(budget.deadline(budget.key(b)),0);
  budget.observe(a,w(100).map(v=>({...v,resetsAt:undefined})));
  assert.equal(budget.deadline(budget.key(a)),0);
});

test("rate-limited writer is never replayed, runnable accounts keep FIFO, timers wake and cancellation frees tickets",async()=>{
  const pool=new TurnPool(1,1), log=[], notices=[], controller=new AbortController();
  const run=(name,fields={},invoke=async()=>name)=>pool.run(
    {provider:"codex",accountId:"a",signal:new AbortController().signal,onEvent(){},onScheduling:v=>notices.push([name,v]),...fields},
    async turn=>{log.push(name);return invoke(turn);});
  const failing=run("started",{workspaceId:"w"},async turn=>{
    turn.onEvent({kind:"text",text:"write"});
    throw new AgentFailure("rate limit","quota",undefined,true,160);
  });
  const waiting=run("waiting"), cancelled=run("cancelled",{signal:controller.signal});
  const other=run("other",{accountId:"b"}), claude=run("claude",{provider:"claude"});
  await assert.rejects(failing,{category:"quota"});
  await Promise.all([other,claude]);
  assert.deepEqual(log,["started","other","claude"]);
  assert.equal(pool.status().running,0);
  assert.equal(pool.status().waiting,2);
  const interrupted=assert.rejects(cancelled,{name:"AbortError"});
  controller.abort();
  await interrupted;
  assert.equal(pool.status().waiting,1);
  await Promise.all([waiting,delay(190)]);
  assert.deepEqual(log,["started","other","claude","waiting"]);
  assert.ok(notices.some(([n,v])=>n==="waiting" && v.quota_wait_until));
  assert.equal(notices.at(-1)[1].slot_wait,false);
  assert.equal(pool.status().waiting,0);
});

test("host pins project + provider + account across restart and CLI listing never exposes native credentials",async t=>{
  const seen=[], thread=randomUUID();
  const f=await setup(t,async turn=>{seen.push(turn);return response(thread);});
  let core=f.core;
  const a=await f.add("个人"), b=await f.add("工作");
  const body={account_id:a.id,workspace_id:f.ws.id};
  for(const [method,input] of [["account.list",{}],["account.save",{id:a.id,enabled:false}],["account.probe",{id:a.id}],
      ["usage.quota",{provider:"codex",account_id:a.id}]])
    await assert.rejects(core.dispatch(method,input,phone),{status:403});
  await assert.rejects(create(core,body,phone),{status:403});
  for(const fields of [{workspace_id:undefined},{workspace_id:randomUUID()},{provider:"claude"},{temporary_profile:true},
      {team:{}},{mode:"full"},{branch_task:{name:"unsafe"}}])
    await assert.rejects(create(core,{...body,...fields}),{status:403});
  await assert.rejects(f.add("bad",{directory:f.store}),{status:400});
  await assert.rejects(f.add("bad",{token:"fake"}),{status:400});
  const request={...body,request_id:randomUUID()};
  const s=await done(core,(await create(core,request)).session.session_id);
  assert.equal(s.status,"idle");
  assert.equal(s.account_id,a.id);
  assert.equal(seen[0].accountDirectory,join(f.store,"agent-profiles",a.id));
  assert.equal(seen[0].accountId,a.id);
  writeFileSync(join(seen[0].accountDirectory,"credentials.json"),"never-return-this-test-secret");
  assert.equal(JSON.stringify(s).includes(seen[0].accountDirectory),false);
  const inventory=execFileSync(process.execPath,["scripts/ade-cli.mjs","account","list","--store",f.store,"--json"],
    {encoding:"utf8",windowsHide:true});
  assert.equal(JSON.parse(inventory).length,2);
  assert.doesNotMatch(inventory,/agent-profiles|never-return|credentials/);
  core=await f.restart();
  await assert.rejects(create(core,{...request,account_id:b.id}),{status:409});
  await assert.rejects(send(core,s,{},phone),{status:403});
  for(const fields of [{account_id:b.id},{mode:"full"},{provider:"claude"},{action:"team"},{action:"workspace"}])
    await assert.rejects(send(core,s,fields));
  await send(core,s);
  assert.equal((await done(core,s.session_id)).status,"idle");
  assert.equal(seen.length,2);
  assert.equal(seen[1].accountDirectory,seen[0].accountDirectory);
  assert.equal(seen[1].threadId,thread);
  await done(core,(await create(core,{...body,account_id:b.id})).session.session_id);
  assert.notEqual(seen[2].accountDirectory,seen[1].accountDirectory);
});

test("per-account quota lookup pauses only its owner and revoking grants removes queued requests before reset",async t=>{
  const calls=[], queries=[];
  let limited;
  const f=await setup(t,async turn=>{calls.push(turn.accountId);return response();},{
    codex:async (signal,directory)=>{
      queries.push(directory);
      return [{label:"5h",usedPercent:directory?.endsWith(limited)?100:7,resetsAt:new Date(Date.now()+3_600_000).toISOString()}];
    }
  });
  const a=await f.add("A",{allow_chat:true}), b=await f.add("B",{allow_chat:true});
  limited=a.id;
  const quota=id=>f.core.dispatch("usage.quota",{provider:"codex",...(id&&{account_id:id})});
  const [first,second,ambient]=await Promise.all([quota(a.id),quota(b.id),quota()]);
  assert.ok(first.paused_until);
  assert.equal(second.paused_until,undefined);
  assert.equal(ambient.paused_until,undefined);
  assert.equal(new Set(queries).size,3);
  const core=await f.restart();
  const held=[];
  for(let i=0;i<8;i++) held.push((await create(core,{account_id:a.id})).session.session_id);
  const ready=await create(core,{account_id:b.id});
  assert.equal((await done(core,ready.session.session_id)).status,"idle");
  assert.deepEqual(calls,[b.id]);
  await core.dispatch("account.save",{id:a.id,allow_chat:false});
  for(const id of held) assert.notEqual((await done(core,id)).status,"idle");
  assert.deepEqual(calls,[b.id]);
  assert.ok((await core.dispatch("account.list")).accounts.find(row=>row.id===a.id).paused_until);
});

test("rejected credentials block later native calls even after restart; missing directories can be disabled",async t=>{
  const calls=[];
  const f=await setup(t,async turn=>{calls.push(turn.accountId);throw new AgentFailure("rejected","auth");});
  const a=await f.add("Dev",{allow_chat:true});
  await done(f.core,(await create(f.core,{account_id:a.id})).session.session_id);
  const core=await f.restart();
  assert.equal((await core.dispatch("account.list")).accounts[0].status,"needs_sign_in");
  await assert.rejects(create(core,{account_id:a.id}),{status:403});
  assert.deepEqual(calls,[a.id]);
  const registry=new AccountProfiles(f.store);
  renameSync(registry.directory(a.id),join(f.store,"moved"));
  await assert.rejects(create(core,{account_id:a.id}));
  await core.dispatch("account.save",{id:a.id,enabled:false});
  assert.equal(registry.get(a.id).enabled,false);
  assert.throws(()=>registry.resolve(a.id,"codex"),{status:403});
});

test("profile isolation removes ambient identities and refuses directory aliases",t=>{
  const root=temp(t), profiles=new AccountProfiles(root);
  const a=profiles.save({name:"one",provider:"codex",allow_chat:true},()=>{});
  const b=profiles.save({name:"two",provider:"codex",allow_chat:true},()=>{});
  const directory=profiles.directory(a.id), other=profiles.directory(b.id);
  const env={PATH:process.env.PATH,OPENAI_API_KEY:"ambient",CLAUDE_CODE_OAUTH_TOKEN:"ambient",
    CODEX_HOME:"ambient",GOOGLE_APPLICATION_CREDENTIALS:"ambient",HTTP_PROXY:"ambient"};
  isolateEnvironment(env,directory);
  assert.ok(!JSON.stringify(env).includes("ambient"));
  for(const key of ["HOME","CLAUDE_CONFIG_DIR","CODEX_HOME","GEMINI_CLI_HOME","TMPDIR"])
    assert.ok(env[key].startsWith(directory));
  renameSync(directory,join(root,"old"));
  symlinkSync(other,directory,process.platform==="win32"?"junction":"dir");
  assert.throws(()=>profiles.resolve(a.id,"codex"),{status:409});
});

function commitFixture(core,ws,extension="") {
  const cwd=core.workspaces.resolve(ws.id);
  const git=(...args)=>execFileSync("git",args,{cwd,windowsHide:true});
  if(extension) renameSync(join(cwd,"todo"),join(cwd,"todo"+extension));
  git("init","-qb","main"); git("add","todo"+extension);
  git("-c","user.name=ADE","-c","user.email=ade@example.invalid","commit","-qm","base");
  writeFileSync(join(cwd,"todo"+extension),"local changes");
  return cwd;
}

test("only a confirmed new worktree inherits the selected identity, without extending the registry or surviving revocation",async t=>{
  const calls=[];
  const f=await setup(t,async turn=>{
    calls.push([turn.accountId,turn.accountWorkspace,turn.workspacePath,turn.accountDirectory]);
    writeFileSync(join(turn.workspacePath,"todo"),"account result");
    return response(turn.threadId||randomUUID());
  });
  const base=commitFixture(f.core,f.ws);
  const a=await f.add("Work");
  const {revision}=await gitRequest({workspace_id:f.ws.id,operation:"status"},()=>base,f.core.workspaces,f.store);
  const branch_task={name:"feat/account",confirmed:true,revision};
  const body={request_id:randomUUID(),account_id:a.id,workspace_id:f.ws.id,branch_task};
  await assert.rejects(create(f.core,body),{status:403});
  branch_task.authorize_account=true;
  await assert.rejects(create(f.core,body,phone),{status:403});
  const {session}=await create(f.core,body);
  const first=await done(f.core,session.session_id);
  assert.equal(first.status,"idle",first.observation);
  assert.notEqual(first.workspace_id,f.ws.id);
  assert.equal((await create(f.core,body)).session.session_id,session.session_id);
  assert.equal(calls.length,1);
  assert.equal(readFileSync(join(base,"todo"),"utf8"),"local changes");
  const tree=f.core.workspaces.resolve(first.workspace_id);
  assert.equal(readFileSync(join(tree,"todo"),"utf8"),"account result");
  assert.deepEqual(calls[0],[a.id,f.ws.id,tree,join(f.store,"agent-profiles",a.id)]);
  assert.deepEqual((await f.core.dispatch("account.list")).accounts[0].workspace_ids,[f.ws.id]);
  await assert.rejects(create(f.core,{account_id:a.id,workspace_id:first.workspace_id,accountSource:f.ws.id}),{status:403});
  const core=await f.restart();
  await send(core,first);
  const second=await done(core,session.session_id);
  assert.equal(second.status,"idle",second.observation);
  assert.deepEqual(calls[1],calls[0]);
  await core.dispatch("account.save",{id:a.id,workspace_ids:[]});
  await assert.rejects(send(core,second),{status:403});
  assert.equal(calls.length,2);
});

const assignments=(s,rows,extra={})=>({
  id:s.session_id,revision:s.revision,request_id:randomUUID(),action:"team",operation:"assign_accounts",confirmed:true,
  assignments:rows.map(([node_id,account_id])=>({node_id,account_id})),...extra
});
const dispatchDag=(core,s,operation="dispatch",access)=>core.dispatch("session.command",{
  id:s.session_id,action:"team",operation,request_id:randomUUID(),revision:s.revision
},access);

async function plannedPair(f,kind="inspect",extra={}) {
  const {session}=await create(f.core,{workspace_id:f.ws.id,team:{
    orchestration:"dag",routing:"auto",confirmPlan:true,parallelWrites:true,parallelism:2,reviewPolicy:"auto",
    independentReview:false,blueprintMode:"strict",blueprint:{nodes:["one","two"].map(id=>({
      id,name:id,agent:"codex",instruction:"Verify "+id,kind,depends_on:[],...(kind==="write" && {write_scope:[id+".txt"]})
    }))},...extra
  }});
  const plan=await done(f.core,session.session_id);
  assert.equal(plan.team.phase,"planned",plan.team.error);
  return plan;
}

test("DAG identity receipts are atomic, independently budgeted, durable and enforced through isolated writes and review",async t=>{
  let limited;
  const calls=[];
  const f=await setup(t,async turn=>{
    calls.push({node:turn.nodeId,id:turn.accountId,dir:turn.accountDirectory,workspace:turn.accountWorkspace,isolated:turn.isolated});
    const review=turn.nodeId.endsWith("-review");
    if (!review) writeFileSync(join(turn.workspacePath,turn.nodeId.split("-").at(-1)+".txt"),turn.accountId);
    return {...response(),text:review?JSON.stringify({checks:["c1","c2"].map(id=>({id,status:"passed",evidence:"file read"}))}):"done"};
  },{codex:async (_signal,dir)=>[{label:"5h",usedPercent:dir?.endsWith(limited)?100:3,resetsAt:new Date(Date.now()+3600000).toISOString()}]});
  const root=commitFixture(f.core,f.ws,".txt");
  const a=await f.add("Primary"), b=await f.add("Secondary"), c=await f.add("QA");
  limited=a.id;
  const denied=await f.add("Other",{workspace_ids:[]});
  const plan=await plannedPair(f,"write",{independentReview:true});
  const [one,two,review]=plan.team.steps.filter(n=>n.kind!=="plan").map(n=>n.id);
  const assign=assignments(plan,[[one,a.id],[two,b.id],[review,c.id]]);
  const cmd=(body,access)=>f.core.dispatch("session.command",body,access);
  await assert.rejects(cmd(assign,phone),{status:403});
  await assert.rejects(cmd({...assign,confirmed:false}),{status:403});
  await assert.rejects(cmd(assignments(plan,[[one,a.id],[two,denied.id]])),{status:403});
  await assert.rejects(cmd(assignments(plan,[[one,a.id],[one,b.id]])),{status:409});
  assert.equal((await done(f.core,plan.session_id)).node_accounts,undefined);
  const {session:bound}=await cmd(assign);
  assert.equal(bound.node_accounts.length,3);
  assert.deepEqual((await cmd(assign)).session.node_accounts,bound.node_accounts);
  await assert.rejects(cmd({...assign,assignments:[{node_id:one,account_id:b.id}]}),{status:409});
  await assert.rejects(dispatchDag(f.core,bound,"dispatch",phone),{status:403});
  assert.ok((await f.core.dispatch("usage.quota",{provider:"codex",account_id:a.id})).paused_until);
  const core=await f.restart();
  await dispatchDag(core,bound);
  const held=await done(core,plan.session_id);
  assert.equal(held.team.phase,"paused",held.team.error);
  assert.match(held.team.error,/限流/);
  assert.equal(held.team.steps.find(n=>n.id===one).attempts.length,0);
  assert.deepEqual(calls.map(c=>c.id),[b.id]);
  assert.equal(readFileSync(join(root,"two.txt"),"utf8"),b.id);
  const {session:chosen}=await core.dispatch("session.command",assignments(held,[[one,c.id]]));
  await dispatchDag(core,chosen,"resume");
  const ready=await done(core,plan.session_id);
  assert.ok(["ready","accepted"].includes(ready.team.phase),ready.team.phase+" "+ready.team.error);
  assert.deepEqual(calls.map(c=>[c.node,c.id]),[[two,b.id],[one,c.id],[review,c.id]]);
  assert.ok(calls.slice(0,2).every(c=>c.isolated),JSON.stringify(ready.team.steps.map(n=>[n.id,n.serialReason,n.isolated])));
  for (const c of calls) {
    assert.equal(c.workspace,f.ws.id);
    assert.equal(c.dir,join(f.store,"agent-profiles",c.id));
  }
  assert.equal(readFileSync(join(root,"one.txt"),"utf8"),c.id);
  assert.equal(readFileSync(join(root,"todo.txt"),"utf8"),"local changes");
});

test("revoked node waits without ambient fallback, other nodes complete and can be resumed independently",async t=>{
  const calls=[];
  const f=await setup(t,async turn=>{calls.push(turn.accountId);return response()});
  const a=await f.add("A"),b=await f.add("B");
  const plan=await plannedPair(f);
  const [one,two]=plan.team.steps.filter(n=>n.kind==="inspect").map(n=>n.id);
  const {session}=await f.core.dispatch("session.command",assignments(plan,[[one,a.id],[two,b.id]]));
  await f.core.dispatch("account.save",{id:a.id,enabled:false});
  await dispatchDag(f.core,session);
  const held=await done(f.core,session.session_id);
  assert.equal(held.team.phase,"paused",held.team.error);
  assert.match(held.team.error,/授权/);
  assert.deepEqual(calls,[b.id]);
  await f.core.dispatch("account.save",{id:a.id,enabled:true});
  await dispatchDag(f.core,held,"resume");
  const result=await done(f.core,session.session_id);
  assert.equal(result.team.phase,"accepted",result.team.error);
  assert.deepEqual(calls,[b.id,a.id]);
});

test("revoking a live account cancels its provider call and cannot produce a success receipt",async t=>{
  const start=Promise.withResolvers();
  const f=await setup(t,async turn=>{
    start.resolve(turn);
    await new Promise(resolve=>turn.signal.addEventListener("abort",resolve,{once:true}));
    return response();
  });
  const a=await f.add("A");
  const {session}=await create(f.core,{workspace_id:f.ws.id,account_id:a.id});
  const turn=await start.promise;
  await f.core.dispatch("account.save",{id:a.id,workspace_ids:[]});
  assert.ok(turn.signal.aborted);
  assert.notEqual((await done(f.core,session.session_id)).status,"idle");
});

test("an account approved for an isolated writer never falls back to the real checkout",async t=>{
  const calls=[];
  const f=await setup(t,async turn=>{calls.push(turn.accountId);return response()});
  const root=commitFixture(f.core,f.ws);
  const a=await f.add("A");
  const plan=await plannedPair(f,"write");
  const {session}=await f.core.dispatch("session.command",assignments(plan,
    plan.team.steps.filter(n=>n.kind==="write").map(n=>[n.id,a.id])));
  await dispatchDag(f.core,session);
  const stopped=await done(f.core,session.session_id);
  assert.equal(stopped.team.phase,"blocked",stopped.team.error);
  assert.deepEqual(calls,[]);
  assert.equal(readFileSync(join(root,"todo"),"utf8"),"local changes");
});

test("a mid-wave quota denial discards its partial patch only and the other account publishes once",async t=>{
  const calls=[];
  let limited;
  const f=await setup(t,async turn=>{
    const file=turn.nodeId.split("-").at(-1)+".txt";
    calls.push([file,turn.accountId]);
    assert.equal(turn.isolated,true);
    writeFileSync(join(turn.workspacePath,file),turn.accountId);
    if (turn.accountId===limited) throw new AgentFailure("Rate limit","quota",undefined,false,3600000);
    return response();
  });
  const root=commitFixture(f.core,f.ws,".txt");
  const a=await f.add("A"), b=await f.add("B");
  limited=a.id;
  const plan=await plannedPair(f,"write");
  const [one,two]=plan.team.steps.filter(n=>n.kind==="write").map(n=>n.id);
  const {session}=await f.core.dispatch("session.command",assignments(plan,[[one,a.id],[two,b.id]]));
  await dispatchDag(f.core,session);
  const held=await done(f.core,session.session_id);
  assert.equal(held.team.phase,"paused",JSON.stringify(held.team.steps.map(n=>[n.status,n.summary,n.accountWait])));
  assert.equal(held.team.steps.find(n=>n.id===one).status,"pending");
  assert.equal(held.team.steps.find(n=>n.id===one).attempts.length,1);
  assert.equal(held.team.steps.find(n=>n.id===two).status,"completed");
  assert.throws(()=>readFileSync(join(root,"one.txt")),{code:"ENOENT"});
  assert.equal(readFileSync(join(root,"two.txt"),"utf8"),b.id);
  const {session:changed}=await f.core.dispatch("session.command",assignments(held,[[one,b.id]]));
  await dispatchDag(f.core,changed,"resume");
  const result=await done(f.core,session.session_id);
  assert.equal(result.team.phase,"accepted",result.team.error);
  assert.equal(readFileSync(join(root,"one.txt"),"utf8"),b.id);
  assert.equal(calls.filter(([file])=>file==="two.txt").length,1);
  assert.equal(calls.length,3);
});

test("queued reads on the same exhausted account leave the DAG wave without waiting for its reset",async t=>{
  let count=0;
  const f=await setup(t,async turn=>{
    count++;
    if (count===1) {await delay(50); throw new AgentFailure("429","quota",undefined,false,3600000);}
    return response();
  });
  const account=await f.add("shared");
  const plan=await plannedPair(f);
  const both=plan.team.steps.filter(n=>n.kind==="inspect").map(n=>[n.id,account.id]);
  const {session}=await f.core.dispatch("session.command",assignments(plan,both));
  await dispatchDag(f.core,session);
  const held=await done(f.core,session.session_id);
  assert.equal(count,1);
  assert.equal(held.team.phase,"paused",held.team.error);
  assert.ok(held.team.steps.filter(n=>n.kind==="inspect").every(s=>s.status==="pending" && s.accountWait));
});

for (const late of [false,true]) test("parallel DAG revocation "+(late?"after the caller finishes and before merge":"while a native call is pending")+" preserves its sibling", {timeout:30000}, async t=>{
  const entered=[Promise.withResolvers(),Promise.withResolvers()], release=Promise.withResolvers();
  const calls=[];
  const f=await setup(t,async turn=>{
    const first=turn.nodeId.endsWith("-one");
    calls.push(turn.accountId);
    writeFileSync(join(turn.workspacePath,first?"one.txt":"two.txt"),turn.accountId);
    entered[first?0:1].resolve(turn.signal);
    if (!first) await release.promise;
    if (first && !late) {
      await new Promise(resolve=>turn.signal.addEventListener("abort",resolve,{once:true}));
      throw Error("subprocess closed");
    }
    return response();
  },{},2);
  t.after(()=>release.resolve());
  const root=commitFixture(f.core,f.ws,".txt");
  const a=await f.add("A"),b=await f.add("B");
  const plan=await plannedPair(f,"write");
  const [one,two]=plan.team.steps.filter(n=>n.kind==="write").map(n=>n.id);
  const {session}=await f.core.dispatch("session.command",assignments(plan,[[one,a.id],[two,b.id]]));
  await dispatchDag(f.core,session);
  const [first,second]=await Promise.all(entered.map(e=>e.promise));
  if (late) {
    let seen=false;
    for(let i=0;i<100;i++){
      const s=await f.core.dispatch("session.get",{id:session.session_id});
      if (s.session.team.steps.find(n=>n.id===one).awaitingMerge) {seen=true;break;}
      await delay(20);
    }
    assert.ok(seen,"worker one must already be awaiting merge");
  }
  await f.core.dispatch("account.save",{id:a.id,workspace_ids:[]});
  if (!late) assert.equal(first.aborted,true);
  assert.equal(second.aborted,false);
  release.resolve();
  const held=await done(f.core,session.session_id);
  assert.equal(held.team.phase,"paused",held.team.error);
  assert.equal(held.team.steps.find(n=>n.id===one).status,"pending");
  assert.match(held.team.steps.find(n=>n.id===one).accountWait,/授权/);
  assert.equal(held.team.steps.find(n=>n.id===two).status,"completed");
  assert.equal(readFileSync(join(root,"two.txt"),"utf8"),b.id);
  assert.throws(()=>readFileSync(join(root,"one.txt")),{code:"ENOENT"});
  assert.deepEqual(calls.sort(),[a.id,b.id].sort());
});

test("ade run requires explicit worktree account consent and the paired CLI receives only a scoped grant",async t=>{
  const {promisify}=await import("node:util");
  const {PhoneHost,phoneMethods}=await import("../dist/phone/index.js");
  const {projectMethods}=await import("../dist/project-access.js");
  const {taskClient}=await import("../dist/task-client.js");
  const calls=[];
  const f=await setup(t,async turn=>{
    calls.push([turn.accountId,turn.accountWorkspace]);
    writeFileSync(join(turn.workspacePath,"todo"),"via cli");
    return response();
  });
  const root=commitFixture(f.core,f.ws);
  const a=await f.add("A");
  const profile=temp(t);
  const host=new PhoneHost({port:0,host:"127.0.0.1",assets:"web",
    methods:new Set([...phoneMethods,...projectMethods]),dispatch:(method,body,id)=>
    method==="git.request"?gitRequest(body,()=>f.core.workspaces.resolve(body.workspace_id),f.core.workspaces,f.store):
    f.core.dispatch(method,body,{clientId:"mobile:"+id,maxAccessLevel:"shell",projectLevel:()=>({level:"shell"}),canElevate:()=>true})});
  t.after(()=>host.stop());
  const {origin}=await host.start("");
  await taskClient(profile,origin).pair(host.issue().code);
  const cli=(...flags)=>promisify(execFile)(process.execPath,["scripts/ade-cli.mjs","run","test","--json","--url",origin,
    "--store",profile,"--wait","--project",f.ws.id,...flags],{windowsHide:true,timeout:25000});
  const options=["--account",a.id,"--branch","feat/explicit"];
  await assert.rejects(cli(...options),e=>e.code===1 && e.stderr.includes("--authorize-account"));
  await assert.rejects(cli("--authorize-account"),e=>e.code===1);
  assert.deepEqual(calls,[]);
  assert.equal(f.core.workspaces.list().length,1);
  const request=randomUUID();
  const invoke=()=>cli(...options,"--authorize-account","--request-id",request);
  const task=JSON.parse((await invoke()).stdout).session;
  assert.equal(task.account_id,a.id);
  assert.notEqual(task.workspace_id,f.ws.id);
  assert.equal(JSON.parse((await invoke()).stdout).session.session_id,task.session_id);
  assert.deepEqual(calls,[[a.id,f.ws.id]]);
  assert.equal(readFileSync(join(root,"todo"),"utf8"),"local changes");
  assert.equal(readFileSync(join(f.core.workspaces.resolve(task.workspace_id),"todo"),"utf8"),"via cli");
});
