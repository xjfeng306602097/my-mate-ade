import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setImmediate as settle,setTimeout as delay} from "node:timers/promises";
import {createCore} from "../dist/core.js";
import {projectRequest} from "../dist/project.js";
import {ProjectAccess} from "../dist/project-access.js";
import {nodeDelivery} from "../web/delivery.js";
import {saveResolution} from "../web/conflicts.js";
import {Workflows} from "../dist/dag/index.js";
import {runIsolatedWrites} from "../dist/dag/isolated-writes.js";
import {createTeam,executeTeam,updateTeam} from "../dist/dag/team.js";

const node=(id,...depends_on)=>({id, name:id, agent:"codex", instruction:"处理 "+id, depends_on});
const result=text=>({text,threadId:randomUUID(),inputTokens:5,outputTokens:3});
const temp=t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-runtime-")));
  t.after(()=>rmSync(base,{force:true,recursive:true,maxRetries:3}));
  return base;
};
async function until(check) {
  const deadline=Date.now()+30000;
  while (!await check()) {
    if (Date.now()>deadline) assert.fail("Timed out waiting for "+check);
    await delay(20);
  }
}

async function fixture(t,plan,git=false){
  const base=temp(t);
  const project=join(base,"项目");
  mkdirSync(project);
  if (git) {
    const command=(...args)=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.invalid",
      "-c","core.autocrlf=false","-c","core.hooksPath="+join(base,"no-hooks"),"-c","commit.gpgsign=false",...args],
      {cwd:project,windowsHide:true,env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:join(base,"absent"),GIT_TERMINAL_PROMPT:"0"}});
    command("init","-q","--template=");
    writeFileSync(join(project,"file.txt"),"original");
    command("add","--all");
    command("commit","-qm","initial");
  }
  const calls=[], packets=[];
  let core;
  const run=turn=>{
    if (!turn.nodeId) return Promise.resolve(result(JSON.stringify({nodes:plan})));
    const {promise,resolve}=Promise.withResolvers();
    calls.push({...turn,finish:(text="complete")=>resolve(result(text))});
    return promise;
  };
  const boot=async()=>{
    core?.stop();
    core=createCore(join(base,"data"),run,async()=>[{id:"codex",available:true}],async()=>({models:[],source:"none"}));
    core.subscribe(event=>packets.push(event));
    await core.scan();
  };
  await boot();
  t.after(()=>{ core.stop(); for(const call of calls) call.finish(); });
  const workspace_id=core.workspaces.add(project).id;
  const rpc=(...args)=>core.dispatch(...args);
  const {workflow:{id}}=await rpc("workflow.create",{workspace_id,provider:"codex",goal:"检查交付",request_id:randomUUID()});
  const get=async()=>(await rpc("workflow.get",{id})).workflow;
  const phase=status=>until(async()=>(await get()).status===status);
  const count=n=>until(()=>calls.length===n);
  const act=async(action,attrs={})=>rpc("workflow.command",{id,action,revision:(await get()).revision,request_id:randomUUID(),...attrs});
  const diff=(node_id,access)=>rpc("node.changes",{id,node_id},access);
  await phase("review_ready");
  return {get,act,phase,count,diff,boot,calls,packets,project,workspace_id,rpc,
    conflictGuard:(body)=>core.checkConflict(body.conflict,body.workspace_id,body.path)};
}

test("standalone limits survive restart and gate each independent wave",async t=>{
  const {calls,act,get,phase,count,boot}=await fixture(t,["a","b","c","d","e"].map(id=>node(id)));
  for(const parallelism of [0,9,1.5,"2"]) await assert.rejects(act("confirm",{parallelism}),{status:400});
  await act("confirm",{parallelism:4});
  await count(4);
  assert.equal(calls.length,4);
  assert.equal((await get()).parallelism,4);
  calls.slice(0,4).forEach(call=>call.finish());
  await count(5);
  calls[4].finish();
  await phase("completed");
  await boot();
  assert.equal((await get()).parallelism,4);
});

test("standalone DAG merges a Git wave before releasing dependants, protects per-node receipts and reruns only marked work",async t=>{
  const app=await fixture(t,[node("ui"),node("api"),node("review","ui","api")],true);
  const {calls,act,get,phase,count,diff,project}=app;
  await act("confirm");
  await count(2);
  for (const call of calls) {
    assert.ok(call.isolated);
    assert.notEqual(call.workspacePath,project);
    writeFileSync(join(call.workspacePath,call.nodeId+".txt"),"RECEIPT-"+call.nodeId);
  }
  calls[0].finish();
  await until(async()=>(await get()).nodes[0].awaitingMerge);
  assert.equal((await get()).nodes[0].attempts[0].checkpoint.stage,"merging");
  assert.equal(calls.length,2);
  calls[1].finish();
  await count(3);
  assert.ok(calls[2].isolated,"the active wave can consume its own safely published files");
  assert.equal(readFileSync(join(calls[2].workspacePath,"ui.txt"),"utf8"),"RECEIPT-ui");
  calls[2].finish();
  await phase("completed");
  const complete=await get();
  assert.ok(complete.nodes.every(n=>n.attempts[0].checkpoint.stage==="completed"));
  assert.ok(complete.actions.includes("followup"));
  assert.equal(complete.nodes[0].changes.source,"worktree");
  assert.equal(complete.nodes[0].changes.count,1);
  assert.equal(complete.nodes[0].changes.added,1);
  assert.notEqual(complete.nodes[0].changes.branch,complete.nodes[1].changes.branch);
  assert.doesNotMatch(JSON.stringify([complete,app.packets]),/RECEIPT-/);
  assert.ok(app.packets.some(p=>p.completedNodes?.join(",")==="ui,api"));
  assert.deepEqual(app.packets.filter(p=>p.done && p.revision===complete.revision),
    [{id:complete.id,revision:complete.revision,done:true,completedNodes:["review"]}]);
  await assert.rejects(diff("ui",{checkRead:()=>{throw Object.assign(Error(),{status:403});}}),{status:403});
  const {changes}=await diff("ui",{checkRead:key=>assert.equal(key,app.workspace_id)});
  assert.equal(changes.workspaceId,undefined);
  assert.match(changes.entries[0].diff,/RECEIPT-ui/);
  assert.doesNotMatch(JSON.stringify(changes),/RECEIPT-api/);
  await app.boot();
  assert.deepEqual((await diff("ui")).changes,changes);
  const fields={node_id:"ui",prompt:"ui.txt 第 1 行请替换",request_id:randomUUID(),revision:complete.revision};
  await act("followup",fields);
  await act("followup",fields);
  await assert.rejects(act("followup",{...fields,prompt:"篡改"}),{status:409});
  await count(4);
  assert.equal(calls[3].nodeId,"ui");
  assert.equal(calls[3].workspacePath,project,"a restart cannot restore authority over dirty files");
  assert.match(calls[3].prompt,/ui\.txt 第 1 行请替换/);
  assert.doesNotMatch(calls[3].prompt,/RECEIPT-api/);
  writeFileSync(join(calls[3].workspacePath,"ui.txt"),"replacement");
  calls[3].finish("changed");
  await count(5);
  assert.equal(calls[4].nodeId,"review");
  calls[4].finish();
  await phase("completed");
  assert.deepEqual((await get()).nodes.map(n=>n.attempts.length),[2,1,2]);
  assert.equal(readFileSync(join(project,"api.txt"),"utf8"),"RECEIPT-api");
  assert.match((await diff("ui")).changes.entries[0].diff,/\+replacement/);
});

test("an earlier Git baseline cannot become an unrelated clean checkout or a plain copy between waves",async t=>{
  const proof={files:new Map()};
  const {project}=await fixture(t,[node("placeholder")],true);
  const signal=new AbortController().signal;
  let runs=0;
  const dispatch=root=>runIsolatedWrites(root,[async()=>{runs++;}],signal,undefined,true,()=>{},proof);
  assert.equal(await dispatch(project),true);
  assert.ok(proof.baseline);
  assert.equal(proof.files.size,0);
  for (const git of [false,true]) {
    const next=await fixture(t,[node("placeholder")],git);
    assert.equal(await dispatch(next.project),false);
  }
  assert.equal(runs,1);
});

test("a project below a Git root explains why it cannot use a plain directory copy",async t=>{
  const {project}=await fixture(t,[node("placeholder")],true);
  const child=join(project,"subproject");
  mkdirSync(child);
  const proof={files:new Map()};
  const job=async()=>assert.fail("no worker should start in the subtree");
  assert.equal(await runIsolatedWrites(child,[job,job],new AbortController().signal,undefined,true,undefined,proof),false);
  assert.match(proof.serialReason,/仓库根目录/);
});

for (const scenario of ["plain-profile","dirty-git","dirty-touch","unsafe-input"]) {
  test("three Antigravity writers with independent tasks — "+scenario,async t=>{
    const git=scenario.startsWith("dirty");
    const {project,workspace_id}=await fixture(t,[node("placeholder")],git);
    const profile=join("ade-hitl-demo","preview-browser-temp");
    if (git) {
      writeFileSync(join(project,"file.txt"),"local edits");
      writeFileSync(join(project,"pending.txt"),"untracked local");
    } else if(scenario==="plain-profile") {
      const dir=join(project,profile,"edge","Default");
      mkdirSync(dir,{recursive:true});
      for(const file of ["Cookies","Vpn Tokens","Vpn Tokens-journal"]) writeFileSync(join(dir,file),"private");
    } else writeFileSync(join(project,".env"),"private");
    const codex={provider:"codex"}, antigravity={provider:"antigravity"};
    const team=createTeam("并行交付",codex,{writer:antigravity,reviewer:codex,agents:[codex,antigravity],
      orchestration:"dag",parallelWrites:true,reviewPolicy:"auto",auto:false,independentReview:true});
    const nodes=["layout","api","theme"].map(id=>({...node(id),kind:"write",agent:"antigravity"}));
    const seen=[];
    let snapshot,writing=0,peak=0;
    const run=async turn=>{
      if(turn.nodeId.endsWith("-plan")) return result(JSON.stringify({nodes,criteria:[{id:"done",title:"三项完成"}]}));
      if(turn.nodeId.endsWith("-review"))
        return result(JSON.stringify({checks:[{id:"done",status:"passed",evidence:"核对完成"}]}));
      const folder=turn.workspacePath??project;
      const id=turn.nodeId.split("-").at(-1);
      seen.push({folder,id,provider:turn.provider,profile:existsSync(join(folder,profile))});
      peak=Math.max(peak,++writing);
      await delay(20);
      if(git) assert.equal(readFileSync(join(folder,"pending.txt"),"utf8"),"untracked local");
      if(scenario==="dirty-touch" && id==="api") writeFileSync(join(folder,"file.txt"),"overwrite");
      writeFileSync(join(folder,id+".md"),id);
      writing--;
      return result("完成");
    };
    const ctx={run,directory:project,workspaceId:workspace_id,resolveProject:()=>project,context:"",ownerId:"test",
      signal:new AbortController().signal,preview:()=>{},save:value=>{snapshot=value;}};
    await executeTeam(team,ctx);
    assert.equal(snapshot.phase,"planned",snapshot.error);
    await executeTeam(updateTeam(snapshot,{action:"dispatch"}),ctx);
    const writers=snapshot.steps.filter(s=>s.kind==="write");
    assert.equal(seen.length,3,snapshot.error);
    assert.ok(seen.every(s=>s.provider==="antigravity"&&!s.profile));
    if(scenario==="unsafe-input") {
      assert.equal(peak,1);
      assert.ok(writers.some(s=>s.serialFallback && s.serialReason.includes("私有文件")));
      return;
    }
    assert.equal(peak,3,snapshot.error);
    assert.equal(new Set(seen.map(s=>s.folder)).size,3);
    assert.ok(writers.every(s=>s.isolated && !s.serialFallback));
    if(!git) assert.ok(writers.every(s=>s.excludedFolders===1));
    if(git) assert.equal(readFileSync(join(project,"file.txt"),"utf8"),"local edits");
    if(scenario==="dirty-touch") {
      assert.equal(snapshot.phase,"blocked");
      assert.ok(writers.find(s=>s.title==="api").changes.conflicts[0].local);
      assert.ok(!existsSync(join(project,"layout.md")));
      return;
    }
    assert.equal(snapshot.phase,"ready",snapshot.error);
    for(const {id} of seen) assert.equal(readFileSync(join(project,id+".md"),"utf8"),id);
  });
}

for (const edit of ["none","same-path","unrelated"]) {
  test("team writers on subsequent Git waves preserve prior receipts and reject dirty baselines — "+edit,async t=>{
    const {project,workspace_id}=await fixture(t,[node("placeholder")],true);
    const codex={provider:"codex"}, claude={provider:"claude"};
    const team=createTeam("验证并行变更",codex,{writer:codex,reviewer:claude,agents:[codex,claude],
      orchestration:"dag",parallelWrites:true,reviewPolicy:"auto",auto:false,independentReview:true});
    const nodes=[node("first"),node("second","first"),node("third","first")].map(n=>({...n,kind:"write"}));
    const calls=[];
    let snapshot, injected=false, simultaneous=0, writing=0;
    const read=(path,name="file.txt")=>readFileSync(join(path,name),"utf8");
    const run=async turn=>{
      if (turn.nodeId.endsWith("-plan")) return result(JSON.stringify({nodes,criteria:[{id:"done",title:"完成"}]}));
      if (turn.nodeId.endsWith("-review"))
        return result(JSON.stringify({checks:[{id:"done",status:"passed",evidence:"核对完成"}]}));
      const folder=turn.workspacePath ?? project;
      const name=turn.nodeId.split("-").at(-1);
      calls.push({name,folder,old:read(folder),added:name==="first"?null:read(folder,"added.md")});
      simultaneous=Math.max(simultaneous,++writing);
      await delay(10);
      if (name==="first") {
        writeFileSync(join(folder,"file.txt"),"updated");
        writeFileSync(join(folder,"added.md"),"first");
      } else if(name==="second") writeFileSync(join(folder,"added.md"),"second");
      else writeFileSync(join(folder,"third.md"),"third");
      writing--;
      return result("已完成 "+name);
    };
    const ctx={run,directory:project,workspaceId:workspace_id,resolveProject:()=>project,context:"",ownerId:"test",
      signal:new AbortController().signal,preview:()=>{},save:value=>{
        snapshot=value;
        if (injected || !value.steps.some(s=>s.title==="first" && s.status==="completed")) return;
        injected=true;
        if (edit==="same-path") writeFileSync(join(project,"file.txt"),"manual!");
        if (edit==="unrelated") writeFileSync(join(project,"manual.md"),"manual!");
      }};
    await executeTeam(team,ctx);
    assert.equal(snapshot.phase,"planned");
    await executeTeam(updateTeam(snapshot,{action:"dispatch"}),ctx);
    assert.equal(snapshot.phase,"ready",snapshot.error);
    const writers=snapshot.steps.filter(s=>s.kind==="write");
    assert.equal(writers[0].changes.source,"worktree");
    assert.equal(writers[0].changes.entries.length,2);
    assert.equal(calls.length,3);
    assert.equal(calls[1].added,"first");
    assert.equal(read(project,"added.md"),"second");
    assert.equal(read(project,"third.md"),"third");
    if(edit==="none"){
      assert.equal(simultaneous,2);
      assert.equal(new Set(calls.map(c=>c.folder)).size,3);
      assert.equal(calls[2].added,"first");
      assert.ok(writers.every(s=>s.isolated && s.changes.source==="worktree"));
      assert.deepEqual(writers[1].changes.entries.map(e=>e.path),["added.md"]);
    }else{
      assert.equal(simultaneous,1);
      assert.equal(calls[1].folder,project);
      assert.equal(calls[2].folder,project);
      assert.ok(writers.slice(1).every(s=>s.serialFallback && s.changes.source==="workspace"));
      assert.equal(read(project,edit==="same-path"?"file.txt":"manual.md"),"manual!");
      assert.ok(writers.slice(1).every(s=>!JSON.stringify(s.changes).includes("manual!")));
    }
  });
}

test("a followup during pause leaves undispatched siblings paused, and a restart never replays the active child",async t=>{
  const {act,count,calls,get,boot,phase}=await fixture(t,[node("draft"),node("review","draft")]);
  await act("confirm");
  await count(1);
  await act("pause");
  calls[0].finish();
  await until(async()=>(await get()).completed_steps===1);
  await act("followup",{node_id:"draft",prompt:"补充证据"});
  await count(2);
  calls[1].finish("revised");
  await phase("paused");
  assert.equal(calls.length,2);
  await act("resume");
  await count(3);
  assert.match(calls[2].prompt,/revised/);
  await boot();
  await phase("failed");
  assert.equal((await get()).nodes[1].attempts[0].checkpoint.reason,"shutdown");
  calls[2].finish("stale");
  await settle();
  assert.equal(calls.length,3);
  await act("retry");
  await count(4);
  calls[3].finish("checked");
  await phase("completed");
  assert.equal((await get()).nodes[1].summary,"checked");
});

test("standalone conflict receipts survive restart, require current version and edit grant, and never trigger execution",async t=>{
  const {act,count,calls,get,phase,project,workspace_id,rpc,conflictGuard,boot,packets}=await fixture(t,[node("one"),node("two")]);
  const path="shared.md", full=join(project,path);
  writeFileSync(full,"initial");
  await act("confirm");
  await count(2);
  for(const call of calls){
    writeFileSync(join(call.workspacePath,path),"candidate-content-"+call.nodeId);
    call.finish();
  }
  await phase("failed");
  await boot();
  const failed=await get();
  const {id,revision}=failed;
  assert.equal(readFileSync(full,"utf8"),"initial");
  assert.doesNotMatch(JSON.stringify([failed,packets]),/candidate-content-|shared\.md/);
  const nodeA=failed.nodes[0];
  assert.match(nodeDelivery(nodeA),/查看冲突/);
  const conflict={id,node_id:nodeA.id,revision};
  const grants=new ProjectAccess(), device="paired";
  const access={checkRead:key=>grants.check(device,key,"project.read")};
  await assert.rejects(rpc("node.changes",conflict,access),{status:403});
  grants.set(device,workspace_id,"read");
  await assert.rejects(rpc("node.changes",{...conflict,revision:revision-1},access),{status:409});
  const {changes}=await rpc("node.changes",conflict,access);
  const [item]=changes.conflicts;
  assert.equal(item.base,"initial");
  assert.equal(item.candidate,"candidate-content-one");
  assert.equal(item.peers[0].candidate,"candidate-content-two");
  assert.equal(item.peers[0].title,"two");
  const call=(method,body)=>projectRequest(method,body,()=>{
    grants.check(device,body.workspace_id,method);
    if(method==="project.save") conflictGuard(body);
    return project;
  });
  const read=()=>call("project.read",{workspace_id,path});
  const stale=await read();
  const save=(file,ctx=conflict)=>saveResolution(call,workspace_id,path,file,item.candidate,ctx);
  await assert.rejects(save(stale),{status:403});
  grants.set(device,workspace_id,"edit");
  await assert.rejects(save(stale,{...conflict,revision:revision-1}),{status:409});
  assert.throws(()=>conflictGuard({conflict,workspace_id,path:"other.md"}),{status:409});
  assert.throws(()=>conflictGuard({conflict,workspace_id:"other",path}),{status:403});
  writeFileSync(full,"manual");
  await assert.rejects(save(stale),{status:409});
  assert.equal(readFileSync(full,"utf8"),"manual");
  await save(await read());
  assert.equal(readFileSync(full,"utf8"),item.candidate);
  assert.equal((await get()).status,"failed");
  assert.equal(calls.length,2);
  await act("archive");
  await assert.rejects(save(await read()),{status:409});
});

test("a conflict with no reviewable text preserves the old serial-only path",async t=>{
  const {act,count,calls,get,phase,project,diff}=await fixture(t,[node("one"),node("two")]);
  await act("confirm");
  await count(2);
  for(const call of calls){
    writeFileSync(join(call.workspacePath,"binary.png"),Buffer.from([0,call.nodeId==="one"?1:2]));
    call.finish();
  }
  await phase("failed");
  assert.ok((await get()).nodes.every(n=>n.attempts[0].checkpoint.reason==="conflict" && !n.changes));
  assert.ok(!existsSync(join(project,"binary.png")));
  await assert.rejects(diff("one"),{status:404});
});

test("a conflict publishes no partial result and requires explicit serial retry",async t=>{
  const {act,count,calls,get,phase,project}=await fixture(t,[node("one"),node("two")]);
  await act("confirm");
  await count(2);
  for (const call of calls) {
    writeFileSync(join(call.workspacePath,"same.md"),call.nodeId);
    call.finish();
  }
  await phase("failed");
  assert.ok((await get()).nodes.every(n=>n.attempts[0].checkpoint.reason==="conflict" &&
    n.changes.unmerged && n.changes.conflicts===1 && !n.changes.entries));
  assert.equal(calls.length,2);
  await act("retry");
  await count(3);
  assert.equal(calls[2].workspacePath,project);
  calls[2].finish();
  await count(4);
  calls[3].finish();
  await phase("completed");
  assert.ok((await get()).nodes.every(n=>n.serialFallback));
});

test("standalone planning, execution and team runs honor progress, retry notices and the same 15/60 idle clock",async t=>{
  const dir=temp(t), calls=[], snapshots=[];
  const run=turn=>new Promise((resolve,reject)=>{
    calls.push({...turn,resolve});
    turn.signal.addEventListener("abort",()=>reject(turn.signal.reason),{once:true});
  });
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.now()});
  const tick=minutes=>t.mock.timers.tick(minutes*60_000);
  const service=new Workflows(dir,run);
  const {workflow:{id}}=service.create({goal:"test",provider:"codex",request_id:randomUUID()});
  const get=()=>service.get(id).workflow;
  tick(14);
  calls[0].onProgress();
  tick(14);
  assert.equal(calls[0].signal.aborted,false);
  calls[0].resolve(result(JSON.stringify({nodes:[node("a")]})));
  await settle();
  service.command(id,{revision:get().revision,action:"confirm",request_id:randomUUID()});
  calls[1].onEvent({kind:"activity",text:"",toolCall:1,tool:{kind:"execute",status:"running"}});
  tick(59);
  assert.equal(calls[1].signal.aborted,false);
  calls[1].onEvent({kind:"activity",retry:true,text:"reconnecting"});
  tick(1);
  await settle();
  assert.equal(get().nodes[0].attempts[0].checkpoint.reason,"timeout");
  assert.match(get().nodes[0].summary,/60 分钟/);
  service.stop();
  for (const dag of [true,false]) {
    const role={provider:"codex"};
    const team=createTeam("plan",role,{writer:role,reviewer:role,auto:false,...(dag && {orchestration:"dag",agents:[role]})});
    const task=executeTeam(team,{run,context:"",ownerId:"team",signal:new AbortController().signal,
      directory:dir,save:snapshot=>snapshots.push(snapshot),preview:()=>{}});
    const plan=calls.at(-1);
    tick(14);
    plan.onEvent({kind:"text",text:"partial"});
    tick(14);
    assert.equal(plan.signal.aborted,false);
    tick(1);
    await task;
    assert.equal(snapshots.at(-1).steps[0].attempts[0].checkpoint.reason,"timeout");
    assert.match(snapshots.at(-1).error,/15 分钟/);
  }
});
