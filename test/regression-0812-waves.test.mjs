// Run from ADE root. Uses built ADE, temporary Git workspaces and a deterministic runner.
// Compares actual runner entry before releasing an independent first task, not just graph status.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
globalThis.window={mate:{}};
const {queueReason}=await import("../web/dag-tools.js");
for(const sample of ["disjoint-writes","mixed-read-write","overlap-writes","reads"])test(sample,{timeout:30000},async t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-811-waves-")));
  const root=join(dir,"project");mkdirSync(root);
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true});
  git("init","-q","-b","main");
  git("-c","user.name=ADE","-c","user.email=local@example.com","commit","--allow-empty","-qm","initial");
  const nodes=["left","right"].map((id,i)=>{
    const inspect=sample==="reads" || (sample==="mixed-read-write"&&!i);
    return {id,agent:"codex",name:id,instruction:inspect?"inspect README":"write owned file",kind:inspect?"inspect":"write",
      depends_on:[],...(!inspect?{write_scope:[(sample==="overlap-writes"?"common":id)+".txt"]}:{})};
  });
  const started=[],gate=Promise.withResolvers();let released=false;
  const runner=async turn=>{
    let text;
    if(turn.nodeId.endsWith("-plan")){
      text=JSON.stringify({criteria:[{id:"valid",title:"valid"}],nodes,reviewer:{provider:"codex"}});
    }else if(turn.nodeId.endsWith("-review")){
      text=JSON.stringify({checks:[{id:"valid",status:"passed",evidence:"verified"}]});
    }else{
      const task=nodes.find(n=>turn.nodeId.endsWith("-"+n.id));
      assert.ok(task,turn.nodeId);
      started.push({task:task.id,beforeRelease:!released,isolated:!!turn.isolated});
      if(task.id==="left")await gate.promise;
      if(task.kind==="write")writeFileSync(join(turn.workspacePath,task.write_scope[0]),task.id);
      text="done";
    }
    return {text,threadId:turn.threadId || randomUUID(),inputTokens:3,outputTokens:2};
  };
  const core=createCore(join(dir,"data"),runner,async()=>["codex","claude"].map(id=>({id,available:true,status:"signed_in"})),async()=>({source:"none",models:[]}),undefined,undefined,{triggerScheduler:false});
  t.after(async()=>{gate.resolve();core.stop();await rm(dir,{recursive:true,force:true,maxRetries:6})});
  await core.scan();
  const workspace_id=core.workspaces.add(root).id;
  const {session:{session_id:id}}=await core.dispatch("session.create",{
    workspace_id,request_id:randomUUID(),provider:"codex",prompt:"update project",
    team:{orchestration:"dag",routing:"auto",confirmPlan:true,parallelWrites:true,parallelism:3,reviewPolicy:"auto",independentReview:true},
  },{clientId:"desktop"});
  const get=async()=> (await core.dispatch("session.get",{id})).session;
  const wait=async cond=>{for(let i=0;i<400;i++){const s=await get();if(s.team.phase==="blocked")throw Error(s.team.error);if(cond(s))return s;await delay(25)}throw Error("timeout")};
  const planned=await wait(s=>s.team.phase==="planned");
  await core.dispatch("session.command",{id,action:"team",operation:"dispatch",revision:planned.revision,request_id:randomUUID()},{clientId:"desktop"});
  await wait(()=>started.length>0);if (sample==="mixed-read-write" || sample==="disjoint-writes" || sample==="reads")
    await wait(()=>started.length===2);
  await delay(400);
  if(sample==="mixed-read-write"){
    assert.ok(started.find(n=>n.task==="right")?.isolated);
    assert.throws(()=>readFileSync(join(root,"right.txt")),{code:"ENOENT"});
  }
  const current=(await get()).team;
  const tasks=current.steps.filter(n=>n.kind==="inspect"||n.kind==="write").map(n=>({kind:n.kind,status:n.status,depends:n.depends_on,scope:n.write_scope,reason:queueReason(current,n)}));
  released=true;gate.resolve();
  const end=await wait(s=>s.team.phase==="ready");
  if(sample!=="reads")assert.equal(readFileSync(join(root,sample==="overlap-writes"?"common.txt":"right.txt"),"utf8"),"right");
  console.log(JSON.stringify({sample,limit:current.parallelism,parallelWrites:current.parallelWrites,tasks,started,end:end.team.phase}));
  assert.equal(started.length,2);
  assert.equal(started.filter(a=>a.beforeRelease).length,["reads","disjoint-writes","mixed-read-write"].includes(sample)?2:1);
});
