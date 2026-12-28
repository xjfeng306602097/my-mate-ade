import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocket } from "ws";
import { createCore } from "../dist/core.js";
import { pullRequest } from "../dist/git-pr.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { automaticRoutes } from "../dist/dag/team-routing.js";
import { teamGraph } from "../dist/dag/team-graph.js";
import { selectWriteWave } from "../dist/dag/scheduler.js";

const sha = "a".repeat(40), mergeSha = "b".repeat(40);
const failed = (run, job, repo = "org/repo") => ({
  name:"test", conclusion:"FAILURE",
  detailsUrl:"https://github.com/"+repo+"/actions/runs/"+run+(job?"/job/"+job:"")
});

// No network or third-party credentials. Exercise production GH argument selection.
function github(rollup=[failed(123,56)], options={}) {
  const calls=[];
  let reads=0, logRead=false;
  const host={gh:async args=>{
    calls.push(args);
    if(args[0]==="pr") {
      const fresh=reads++>0;
      return JSON.stringify({number:7, headRefOid:fresh && options.moved ? mergeSha : sha,
        statusCheckRollup:fresh && options.replaced ? [failed(888,59)] : rollup});
    }
    if(args[0]==="api") {
      assert.equal(args.at(-1),"repos/org/repo/pulls/7");
      return JSON.stringify({state:"open",number:7,mergeable:true,head:{sha},merge_commit_sha:options.merge});
    }
    assert.equal(args.at(-1),"github.com/org/repo");
    if(args.includes("--json")) return JSON.stringify({
      databaseId:Number(args[2]),headSha:options.head||sha,status:"completed",attempt:logRead && options.rerun?3:2,
      conclusion:"failure",jobs:[{databaseId:56,conclusion:"failure"},{databaseId:57,conclusion:"failure"}],
    });
    assert.ok(args.includes("--log-failed"));
    logRead=true;
    return "FAIL src/a.ts";
  }};
  return {
    calls,
    log: extra=>pullRequest(host,{operation:"prCiLog",number:7,sha,...extra},"org/repo","feature",sha),
    view: ()=>pullRequest(host,{operation:"pr",number:7},"org/repo","feature",sha),
  };
}
test("CI log rejects stale ID, alien or malformed URLs, passed checks and ambiguous names before reading logs",async()=>{
  for(const [list,input] of [
    [[failed(123,56)],{run_id:"999"}],[[failed(123,56)],{run_id:"invalid"}],
    [[failed(123,56)],{check_name:"stale"}],[[failed(123,56)],{run_id:"123",job_id:"999"}],
    [[failed(123,56,"wrong/repo")],{run_id:"123"}],
    [[{...failed(123,56),detailsUrl:"https://example.com/?u=/actions/runs/123"}],{run_id:"123"}],
    [[{...failed(123,56),conclusion:"SUCCESS"}],{run_id:"123"}],
    [[failed(123,56),failed(456,57)],{check_name:"test"}],
    [[failed(123,56),failed(123,57)],{run_id:"123",check_name:"test"}],
  ]) {
    const gh=github(list);
    await assert.rejects(gh.log(input));
    assert.equal(gh.calls.length,1);
  }
});
test("CI selects the exact failed job, pins an attempt and rejects run or SHA replacement",async()=>{
  const gh=github([failed(123,56),failed(456,57)]);
  assert.equal((await gh.view()).pull.ci[1].job_id,"57");
  const result=await gh.log({check_name:"test",run_id:"456",job_id:"57"});
  assert.equal(result.run_id,"456");
  assert.equal(result.run_attempt,2);
  assert.ok(gh.calls.some(a=>a.includes("--job") && a.includes("57")));
  const noJob=github([failed(123)]);
  await noJob.log({check_name:"test"});
  assert.ok(noJob.calls.some(a=>a.includes("--attempt") && a.includes("2")));
  await assert.rejects(github().log({run_id:"123",run_attempt:1}),/重试/);
  await assert.rejects(github([failed(123)],{rerun:true}).log({run_id:"123"}),/重试/);
  await assert.rejects(github([failed(123,998)]).log({run_id:"123"}),/失败运行/);
  await assert.rejects(github(undefined,{moved:true}).log({run_id:"123"}),/PR 已更新/);
  await assert.rejects(github(undefined,{replaced:true}).log({run_id:"123"}),/刷新/);
  const invalid=github(undefined,{head:mergeSha,merge:"c".repeat(40)});
  await assert.rejects(invalid.log({run_id:"123"}),/提交或合并/);
  assert.equal(invalid.calls.some(a=>a.includes("--log-failed")),false);
  const valid=github(undefined,{head:mergeSha,merge:mergeSha});
  assert.equal((await valid.log({run_id:"123"})).run_id,"123");
});

const codex={provider:"codex"};
function node(id,scope) {
  return {id,agent:"codex",name:id,instruction:"handle "+id,kind:"write",depends_on:[],write_scope:scope};
}
test("automatic routing preserves explicit scopes, normalizes aliases, and never grants planner-supplied tools",()=>{
  const team={round:1,routing:"auto",lead:codex,agents:[codex],writer:codex,steps:[]};
  const project=nodes=>{
    const routed=automaticRoutes(team,{nodes,reviewer:codex});
    return teamGraph(team,routed.rows,"plan",true,r=>r);
  };
  const tasks=project([{...node("first",["./Src\\api/"]),skills:["run"],mcp_servers:["live"]},
    node("second",["src//api/./data.ts"]),node("other",["src/api-v2"]),node("unspecified")]);
  assert.equal(tasks[0].skills,undefined);
  assert.equal(tasks[0].mcp_servers,undefined);
  const wave=selectWriteWave(tasks,4,4);
  assert.deepEqual(wave.selected.map(s=>s.title),["first","other","unspecified"]);
  assert.deepEqual(wave.deferred.map(s=>s.path),["src/api"]);
  assert.equal(selectWriteWave(project([node("first",["src/**/*"]),node("next",["src/data.ts"])]),2,2).selected.length,1);
  for(const scope of [["../other"],["C:\\foo"],["/tmp"],Array(17).fill("item")])
    assert.throws(()=>project([node("bad",scope)]),/路径|范围/);
});

test("handoff preserves relative binary paths, reports truncation and omits raw or unpublished changes",async()=>{
  const {summarized}=await import("../dist/dag/runtime.js");
  const {buildPortableHandoff}=await import("../dist/context-handoff.js");
  const node=(paths,props={})=>summarized({status:"completed",changes:{source:"git",
    entries:paths.map(path=>({path,status:"A",binary:true,added:0,removed:0,diff:"private body"})),...props}});
  const build=(...steps)=>buildPortableHandoff({team:{steps}});
  const pair=node(["a/logo.png","b/logo.png","../bad","/outside"]);
  const paths=build(pair,node(["conflict.bin"],{unmerged:true}));
  assert.deepEqual(paths.files,["a/logo.png","b/logo.png"]);
  assert.match(paths.markdown,/A .a\/logo.png/);
  assert.doesNotMatch(JSON.stringify(paths),/private body|conflict.bin|outside/);
  assert.equal(build(node(["one.png"],{truncated:true})).compressed,true);
  const many=build(node(Array.from({length:31},(_,i)=>i+".png")));
  assert.equal(many.files.length,30);
  assert.equal(many.compressed,true);
});

test("desktop auto-plan → paired WebSocket mobile edit and dispatch → isolated Git waves merge in order", {timeout:35000},async t=>{
  globalThis.window={mate:{}};
  const {teamNodes}=await import("../web/team.js");
  const {MobileClient}=await import("../web/remote.js");
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-088-scope-")));
  const root=join(base,"project");
  mkdirSync(root);
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true});
  git("init","-q","-b","main");
  git("-c","user.name=ADE","-c","user.email=local@example.com","commit","--allow-empty","-qm","initial");
  const nodes=[node("first",["a.ts"]),node("second",["a.ts"]),node("third",["b.ts"])];
  const starts=[],gate=Promise.withResolvers(),forwarded=Promise.withResolvers();
  const runner=async turn=>{
    const id=turn.nodeId;
    let text;
    if(!id) {
      forwarded.resolve(turn.prompt);
      text="received";
    } else if(id.endsWith("-plan")) {
      assert.match(turn.prompt,/write_scope/);
      text=JSON.stringify({criteria:[{id:"valid",title:"valid"}],nodes,reviewer:codex});
    } else if(id.endsWith("-review")) {
      text=JSON.stringify({checks:[{id:"valid",status:"passed",evidence:"verified"}]});
    } else {
      const task=id.split("-").at(-1);
      starts.push({task,folder:turn.workspacePath});
      if(task!=="second") {
        await gate.promise;
      } else {
        assert.equal(readFileSync(join(turn.workspacePath,"a.ts"),"utf8"),"first");
      }
      writeFileSync(join(turn.workspacePath,task==="third"?"b.ts":"a.ts"),task);
      text="done";
    }
    return {text,threadId:turn.threadId || randomUUID(),inputTokens:3,outputTokens:2};
  };
  const core=createCore(join(base,"store"),runner,async()=>["codex","claude"].map(id=>({id,available:true,status:"signed_in"})),
    async()=>({source:"none",models:[]}));
  let authorized = true;
  const host=new MobileHost({addresses:()=>[],port:0,store:{load:()=>({devices:[]}),save(){}},
    dispatch:(method,body,device)=>core.dispatch(method,body,{clientId:"mobile:"+device,canElevate:()=>false,checkRead:()=>{if(!authorized) throw Error("revoked");}})});
  let client;
  t.after(async()=>{
    gate.resolve();
    client?.stop();
    await host.close();
    core.stop();
    rmSync(base,{recursive:true,force:true,maxRetries:3});
  });
  await core.scan();
  const workspace_id=core.workspaces.add(root).id;
  await host.start("lan");
  const invite=host.issue().link;
  client=new MobileClient({opening:()=>JSON.stringify({invite}),save:()=>true,forget(){}},()=>{},
    url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
  await client.start();
  const {session:{session_id:id}}=await core.dispatch("session.create",{
    workspace_id,request_id:randomUUID(),provider:"codex",prompt:"update two files",
    team:{orchestration:"dag",routing:"auto",confirmPlan:true,parallelWrites:true,parallelism:3,reviewPolicy:"auto",independentReview:true},
  },{clientId:"desktop"});
  async function until(phase,condition=()=>true){
    for(let i=0;i<350;i++) {
      const {session}=await client.rpc("session.get",{id});
      if(session.team.phase==="blocked") assert.fail(session.team.error);
      if(session.team.phase===phase && condition(session)) return session;
      await wait(30);
    }
    assert.fail("Did not reach "+phase);
  }
  const send=async (operation,revision,nodes)=>(await client.rpc("session.command",{
    id,action:"team",operation,revision,nodes,request_id:randomUUID(),
  })).session;
  const draft=await until("planned");
  const edits=teamNodes(draft.team);
  assert.deepEqual(edits.map(n=>n.write_scope),[["a.ts"],["a.ts"],["b.ts"]]);
  edits[2].name="updated";
  const saved=await send("save_plan",draft.revision,edits);
  // A legacy mobile client may omit scope on dispatch. The host still knows it.
  await send("dispatch",saved.revision,teamNodes(saved.team).map(({write_scope,...rest})=>rest));
  // An in-flight RPC may have captured the pre-dispatch team even though both
  // local workers have started by the time its encrypted response arrives.
  // Inspect the wave and its queue reason in the same mobile snapshot.
  const running=await until("implementing",s=>starts.length>=2 &&
    s.team.steps.filter(n=>n.kind==="write" && n.status==="running").length>=2);
  assert.deepEqual(running.team.steps.filter(n=>n.status==="running").map(n=>n.id).sort(),["r1-task-first","r1-task-third"]);
  assert.deepEqual(starts.map(s=>s.task).sort(),["first","third"]);
  assert.notEqual(starts[0].folder,starts[1].folder);
  assert.match(running.team.steps.find(n=>n.title==="second").waitReason,/a\.ts/);
  gate.resolve();
  const ready=await until("ready");
  assert.doesNotMatch(JSON.stringify(ready.team.steps.map(s=>s.changes)),/a\.ts|b\.ts|diff/);
  const desktop=(await core.dispatch("session.handoff_summary",{id})).handoff;
  const phone=(await client.rpc("session.handoff_summary",{id})).handoff;
  assert.deepEqual(phone.files.slice().sort(),["a.ts","b.ts"]);
  assert.deepEqual(phone.files,desktop.files);
  assert.doesNotMatch(JSON.stringify(phone),/@@ |\+second/);
  authorized=false;
  assert.deepEqual((await client.rpc("session.handoff_summary",{id})).handoff.files,[]);
  assert.equal(starts.at(-1).task,"second");
  assert.equal(readFileSync(join(root,"a.ts"),"utf8"),"second");
  assert.equal(readFileSync(join(root,"b.ts"),"utf8"),"third");
  assert.equal(git("status","--porcelain").toString().trim().split(/\r?\n/).length,2);
  authorized=true;
  const accepted=await send("accept",ready.revision);
  const completed=Promise.withResolvers();
  core.subscribe(event=>{if(event.replyCompleted)completed.resolve();});
  await client.rpc("session.command",{id,action:"send",provider:"claude",prompt:"continue",
    revision:accepted.revision,request_id:randomUUID()});
  const prompt=await forwarded.promise;
  const structured=JSON.parse(prompt.split("Handoff summary:\n")[1].split("\n")[0]);
  assert.deepEqual(structured.changed_files.sort(),["a.ts","b.ts"]);
  assert.doesNotMatch(prompt,/@@ |\+second/);
  await completed.promise;
  await core.waitForSnapshots(workspace_id);
  const publicReply=(await client.rpc("session.get",{id})).session;
  assert.doesNotMatch(JSON.stringify(publicReply.events),/changed_files/);
});
